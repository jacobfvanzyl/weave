import { test, type TestContext } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, stat, rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import example from "../examples/review.manifest.json" with { type: "json" };
import { reviewTools } from "../examples/review-tools.ts";
import { ownerControl, ownerRequest } from "../platform/owner.ts";
import { manifests, exportManifest, proposalSchema } from "../platform/manifests.ts";
import { applications } from "../platform/applications.ts";
import { platformStore } from "../platform/store.ts";
import { platform, live } from "./platform.ts";

function request() {
  const proposed = proposalSchema.parse({
    kind: "review",
    manifest: structuredClone(example),
    choices: {
      bindings: [
        { name: "review", template: { kind: "accept" }, tree: "a", compute: null, environment: null },
      ],
    },
  });
  assert.equal(proposed.kind, "review");
  return proposed;
}
async function isolated(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "app-"));
  let allowed = true;
  const store = platformStore(
    root,
    (d) => d.provider === "openai-codex" && d.tools.every((n) => n === "weave_read"),
  );
  const apps = applications(store, (b) => allowed && ["a", "b"].includes(b.tree ?? ""));
  const m = manifests(store, apps);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    apps,
    store,
    m,
    revoke: () => {
      allowed = false;
    },
  };
}
test("the author document has no Binding choices or executable extension points", async (t) => {
  const { m, store } = await isolated(t);
  const req = request();
  assert.deepEqual(JSON.parse(exportManifest(example)), example);
  assert.deepEqual(example.bindings[0].clients, reviewTools);
  const b = example.bindings[0];
  for (const input of [
    { ...example, format: "weave.application.v2" },
    { ...example, release: 0 },
    { ...example, token: "guard" },
    { ...example, bindings: [b, b] },
    ...[
      { tree: "local" },
      { grant: "credentials" },
      { clients: [] },
      { template: { ...b.template, compute: "secret" } },
      { clients: [{ ...reviewTools[0], script: "window.open()" }, reviewTools[1]] },
    ].map((bad) => ({ ...example, bindings: [{ ...b, ...bad }] })),
  ]) {
    assert.throws(() => exportManifest(input));
  }
  assert.throws(() => m.preview({ ...req, choices: { bindings: [] } }));
  assert.throws(() =>
    m.preview({ ...req, choices: { bindings: [{ ...req.choices.bindings[0], tree: null }] } }),
  );
  req.choices.bindings[0].tree = "b";
  const preview = m.preview(req);
  assert.throws(() => exportManifest(preview));
  assert.throws(() => exportManifest(preview.effective));
  assert.deepEqual(store.directory.versions.list(), []);
  assert.equal(m.inspect(example.id), undefined);
  assert.equal(preview.effective.bindings.review.tree, "b");
});
test("only the reviewed selection can commit, even when permission changes or a write fails", async (t) => {
  const { store, m, revoke } = await isolated(t);
  const req = request();
  const { approval } = m.preview(req);
  req.choices.bindings[0].tree = "b";
  assert.throws(() => m.install(req, approval), /Review/);
  req.choices.bindings[0].tree = "a";
  store.sql(
    "CREATE TRIGGER conflict BEFORE INSERT ON application_versions BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  assert.throws(() => m.install(req, approval), /test/);
  assert.deepEqual(store.directory.versions.list(), []);
  assert.equal(store.sql("SELECT * FROM application_sources").length, 0);
  assert.equal(m.inspect(example.id), undefined);
  store.sql("DROP TRIGGER conflict");
  revoke();
  assert.throws(() => m.install(req, approval));
  assert.deepEqual(store.directory.versions.list(), []);
});
test("upgrades require separate approval, retain history, and rollback cannot grant old Threads new rights", async (t) => {
  const { m, apps, store } = await isolated(t);
  const p = request();
  const a = m.preview(p);
  const { id, token } = m.install(p, a.approval);
  const v1 = apps.create(token, "review", "first").threadId;
  const v1signal = apps.authorize(token, v1)?.revoked;
  assert.ok(v1signal);
  assert.throws(() => m.install(p, a.approval));
  p.manifest.bindings[0].clients[1].approval = "installation";
  assert.throws(() => m.preview(p), /release/);
  p.manifest.release++;
  p.manifest.budget.threads++;
  p.manifest.bindings[0].actions.push("steer");
  p.choices.bindings[0].tree = "b";
  const b = m.preview(p);
  assert.deepEqual(b.changes.map((c) => c.path).sort(), [
    "/bindings/review/actions",
    "/bindings/review/clients",
    "/bindings/review/tree",
    "/budget/threads",
  ]);
  assert.equal(b.effective.bindings.review.clients?.[1].approval, "installation");
  assert.equal(v1signal.aborted, false);
  assert.equal(apps.authorize(token, v1)?.rights.steer, false);
  assert.throws(() => m.install(p, a.approval));
  assert.equal(m.inspect(id)?.version, 1);
  const next = m.install(p, b.approval);
  assert.equal(v1signal.aborted, true);
  assert.equal(apps.authorize(next.token, v1), undefined);
  assert.equal(apps.scope(v1)?.selection.tree, "a");
  assert.throws(() => m.preview(request()), /release/);
  const v2 = apps.create(next.token, "review", "second").threadId;
  const roll = { kind: "rollback", id, version: 1 };
  const old = m.preview(roll);
  m.disable(id, 2);
  assert.throws(() => m.install(roll, old.approval));
  assert.equal(apps.authorize(next.token, v2), undefined);
  const rolled = m.install(roll, m.preview(roll).approval);
  assert.equal(rolled.version, 3);
  assert.equal(apps.authorize(rolled.token, v1), undefined);
  const v3 = apps.create(rolled.token, "review", "third").threadId;
  assert.equal(apps.scope(v3)?.selection.tree, "a");
  assert.equal(apps.authorize(rolled.token, v3)?.rights.steer, false);
  assert.equal(m.inspect(id)?.used.threads, 3);
  assert.throws(() => m.uninstall(id, 3, "erase" as "retainHistory"));
  assert.equal(apps.scope(v3)?.active(), true);
  m.uninstall(id, 3, "retainHistory");
  assert.equal(apps.scope(v3)?.active(), false);
  assert.equal(m.inspect(id)?.uninstalled, true);
  assert.deepEqual(store.directory.list(), [v1, v2, v3]);
  assert.doesNotMatch(
    JSON.stringify(m.inspect(id)),
    new RegExp(token + "|" + next.token + "|" + rolled.token),
  );
});
test("operator CLI takes a private receipt without writing it to stdout, refusing overwrite and unreviewed changes", async (t) => {
  const { root, m, apps } = await isolated(t);
  const close = await ownerControl(root, m);
  try {
    assert.equal((await stat(join(root, "apps.sock"))).mode & 0o777, 0o600);
    const proposal = join(root, "proposal.json");
    const key = join(root, "access");
    await writeFile(proposal, JSON.stringify(request()));
    const run = (...args: string[]) =>
      promisify(execFile)(process.execPath, [
        "--no-warnings",
        new URL("../platform/application.ts", import.meta.url).pathname,
        root,
        ...args,
      ]);
    const approval = JSON.parse((await run("preview", proposal)).stdout).approval;
    const completed = await run("install", proposal, approval, key);
    const token = (await readFile(key, "utf8")).trim();
    assert.equal((await stat(key)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(completed.stdout), { id: "reviewer", version: 1 });
    assert.equal(completed.stderr, "");
    const id = apps.create(token, "review", "cli").threadId;
    await assert.rejects(run("install", proposal, approval, key));
    assert.equal((await readFile(key, "utf8")).trim(), token);
    assert.equal(JSON.parse((await run("inspect", "reviewer")).stdout).enabled, true);
    await assert.rejects(ownerRequest(root, { kind: "uninstall", id: example.id, version: 1 }));
    assert.ok(apps.authorize(token, id));
    await run("uninstall", "reviewer", "1", "retainHistory");
    assert.equal(apps.authorize(token, id), undefined);
  } finally {
    close();
  }
});
test(
  "an accepted, customized or replaced suggestion goes through the actual Dispatcher and scoped Pi",
  live,
  async (t) => {
    const w = await platform(t);
    const p = request();
    p.choices.budget = { threads: 4, requests: 12, tokens: 5000 };
    const b = p.choices.bindings[0];
    b.template = {
      kind: "customize",
      definition: {
        ...p.manifest.bindings[0].template,
        provider: "faux",
        modelId: "faux-1",
        requests: 4,
        tokens: 1024,
      },
    };
    const m = manifests(w.state.store, w.state.apps);
    const a = m.preview(p);
    assert.equal(a.effective.budget.threads, 4);
    const { token } = m.install(p, a.approval);
    const { threadId: id } = await w.sdk(token).create("review", "reference");
    await w.cli("thread", "prompt", id, "read notes");
    assert.equal((await w.wait(id)).lastAssistant, "Received a");
    const old = a.effective.bindings.review.template;
    await w.restart();
    const manager = manifests(w.state.store, w.state.apps);
    b.template = { kind: "replace", id: old };
    b.tree = "b";
    const reviewed = manager.preview(p);
    const next = manager.install(p, reviewed.approval);
    await assert.rejects(w.sdk(token).create("review", "forbidden"));
    const { threadId: fresh } = await w.sdk(next.token).create("review", "new");
    await w.cli("thread", "prompt", fresh, "read notes");
    assert.equal((await w.wait(fresh)).lastAssistant, "Received b");
    manager.uninstall(example.id, 2, "retainHistory");
    await w.restart();
    assert.equal((await w.inspect(id)).lastAssistant, "Received a");
    assert.equal((await w.inspect(fresh)).lastAssistant, "Received b");
    assert.equal(w.state.apps.inspect(example.id)?.uninstalled, true);
    assert.equal(w.state.apps.scope(id)?.ref.version, 1);
  },
);
