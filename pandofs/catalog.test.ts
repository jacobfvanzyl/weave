import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Operation, Receipt } from "../durable/native/types.ts";
import { nativeFiles, TreeCatalog } from "./index.ts";
import { git } from "./git.ts";
import { assertNotStored, fixture, mode, project } from "./catalog-fixture.ts";

test("a Project shares its default and explicitly selects independent alternatives", async (t) => {
  const f = fixture(t);
  const first = await f.catalog.preview(f.folder);
  assert.deepEqual(f.catalog.list(project), []);
  await assert.rejects(f.catalog.publish(project, first.tree), /approval/);
  await assert.rejects(f.catalog.approve("other", first.tree, first.approval), /Unknown/);
  await assert.rejects(f.catalog.approve(project, first.tree, "wrong"), /approval/);
  await f.catalog.approve(project, first.tree, first.approval);
  const result = await f.catalog.publish(project, first.tree);
  await assert.rejects(f.catalog.preview(f.folder), /already/);
  const second = await f.catalog.preview({ ...f.folder, role: "alternative" });
  await f.catalog.approve(project, second.tree, second.approval);
  const alt = await f.catalog.publish(project, second.tree);
  f.restart();
  assert.deepEqual(f.catalog.select(project), result);
  assert.deepEqual(f.catalog.select(project, second.tree), alt);
  assert.throws(() => f.catalog.select("other", second.tree));
  assert.equal(f.catalog.list(project).length, 2);
  const { files, grant } = await f.access(first.tree);
  assert.equal(await files.head(), 1);
  assert.equal(files.id(1), result.initialRevision);
  Object.assign(grant.client, { tree: second.tree });
  await assert.rejects(grant.client.request({ kind: "head" }), { code: "forbidden", status: 403 });
  Object.assign(grant.client, { tree: first.tree });
  assert.equal(await files.edit(1, "source", Buffer.from("direct"), "edit"), 2);
  assert.equal((await files.read(2, "source")).toString(), "direct");
  const other = await f.access(second.tree);
  assert.equal((await other.files.read(await other.files.head(), "source")).toString(), "initial");
  assert.equal(readFileSync(f.directory + "/source", "utf8"), "initial");
});

test("approval binds identity and bytes, and only one preview gets the default slot", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.catalog.preview({ ...f.folder, role: "alternative" }), /default/);
  const older = await f.catalog.preview(f.folder);
  f.write("source", "changed");
  await assert.rejects(f.catalog.approve(project, older.tree, older.approval), /changed/);
  f.catalog.discard(project, older.tree);
  const a = await f.catalog.preview(f.folder),
    b = await f.catalog.preview(f.folder);
  await assert.rejects(f.catalog.approve(project, b.tree, a.approval), /approval/);
  const race = await Promise.allSettled([a, b].map((v) => f.catalog.approve(project, v.tree, v.approval)));
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  const pending = f.catalog.pending(project);
  assert.equal(pending.length, 1);
  assert.throws(() => f.catalog.select(project));
  await f.catalog.publish(project, pending[0]!);
  assert.equal(f.catalog.list(project).length, 1);
});

test("an approved folder survives lost prepare and publish replies and removal of its source", async (t) => {
  const f = fixture(t);
  f.write("run", "script");
  chmodSync(f.directory + "/run", 0o755);
  symlinkSync("source", f.directory + "/link");
  f.write("omit", "private");
  f.write(".env", "synthetic");
  mkdirSync(f.directory + "/node_modules");
  const v = await f.catalog.preview({ ...f.folder, exclude: ["omit"] });
  assert.deepEqual(
    v.excluded.map((e) => e.path),
    [".env", "node_modules", "omit"],
  );
  f.db.exec(
    "CREATE TEMP TRIGGER lost BEFORE UPDATE OF proposal ON tree_catalog BEGIN SELECT RAISE(ABORT,'lost prepare'); END",
  );
  await assert.rejects(f.catalog.approve(project, v.tree, v.approval), /lost prepare/);
  rmSync(f.directory, { recursive: true });
  f.restart();
  assert.deepEqual(f.catalog.pending(project), [v.tree]);
  f.db.exec(
    "CREATE TEMP TRIGGER lost BEFORE UPDATE OF revision ON tree_catalog BEGIN SELECT RAISE(ABORT,'lost publication'); END",
  );
  await assert.rejects(f.catalog.publish(project, v.tree), /lost publication/);
  f.restart();
  assert.deepEqual(f.catalog.pending(project), [v.tree]);
  const accepted = await f.catalog.publish(project, v.tree);
  assert.deepEqual(await f.catalog.publish(project, v.tree), accepted);
  assert.deepEqual(f.catalog.pending(project), []);
  const { files } = await f.access(v.tree);
  assert.equal(await files.head(), 1);
  const stat = async (path: string) =>
    (await files.client.request({ kind: "stat", revision: files.id(1), path })).node;
  assert.deepEqual(await stat("link"), { kind: "link", target: "source" });
  const script = await stat("run");
  assert.ok(script.kind === "file" && script.executable);
  for (const path of ["omit", ".env", "node_modules"]) await assert.rejects(stat(path));
});

test("Git refs import the selected commit and reject a moving branch, even with identical files", async (t) => {
  const f = fixture(t);
  const commit = f.init();
  f.git("tag", "initial");
  const source = { kind: "git", repository: f.directory, ref: "refs/heads/main" } as const;
  const v = await f.catalog.preview({ ...f.folder, source });
  f.git("commit", "--allow-empty", "-qm", "next");
  f.write("source", "local only");
  await assert.rejects(f.catalog.approve(project, v.tree, v.approval), /changed/);
  const tag = await f.catalog.preview({ ...f.folder, source: { ...source, ref: "refs/tags/initial" } });
  assert.equal(tag.provenance.kind === "git" && tag.provenance.commit, commit);
  await f.catalog.approve(project, tag.tree, tag.approval);
  await f.catalog.publish(project, tag.tree);
  const { files } = await f.access(tag.tree);
  assert.equal((await files.read(await files.head(), "source")).toString(), "initial");
  assert.equal(readFileSync(f.directory + "/source", "utf8"), "local only");
  assert.equal(f.git("branch", "--show-current"), "main");
  await assert.rejects(
    f.catalog.preview({
      ...f.folder,
      project: "B",
      source: { ...source, repository: "https://user:secret@example.invalid/repo" },
    }),
    /credential-free/,
  );
});

test("dirty checkout imports final tracked bytes and only selected untracked files, without modifying the index", async (t) => {
  const f = fixture(t);
  const commit = f.init();
  f.git(
    "remote",
    "add",
    "origin",
    "https://fixture:synthetic-secret@example.invalid/owner/repo.git?credential=foo",
  );
  f.write("source", "staged");
  f.git("add", "source");
  f.write("source", "dirty");
  rmSync(f.directory + "/to-delete");
  f.write("keep", "untracked");
  f.write("skip", "unselected");
  f.write("ignored", "ignored");
  f.write(".env", "private");
  const index = f.directory + "/.git/index";
  const before = readFileSync(index),
    mtime = statSync(index).mtimeMs;
  const source = { kind: "checkout", directory: f.directory, include: ["keep"] } as const;
  await assert.rejects(f.catalog.preview(f.folder), /checkout/);
  await assert.rejects(
    f.catalog.preview({ ...f.folder, source: { ...source, include: [".env"] } }),
    /protected/,
  );
  const v = await f.catalog.preview({ ...f.folder, source: { ...source, include: ["keep"] } });
  assert.deepEqual(v.provenance, {
    kind: "checkout",
    commit,
    ref: "refs/heads/main",
    origin: "https://example.invalid/owner/repo.git",
  });
  assert.deepEqual(v.deleted, ["to-delete"]);
  assert.deepEqual(
    v.excluded.map((e) => e.path),
    [".env", ".git", "ignored", "skip"],
  );
  await f.catalog.approve(project, v.tree, v.approval);
  await f.catalog.publish(project, v.tree);
  assert.ok(!JSON.stringify(f.db.prepare("SELECT * FROM tree_catalog").all()).includes("synthetic-secret"));
  const { files } = await f.access(v.tree);
  const head = await files.head();
  assert.equal((await files.read(head, "source")).toString(), "dirty");
  assert.equal((await files.read(head, "keep")).toString(), "untracked");
  for (const path of [".git", "skip", "ignored", "to-delete", ".env"])
    await assert.rejects(files.read(head, path));
  assert.deepEqual(readFileSync(index), before);
  assert.equal(statSync(index).mtimeMs, mtime);
});

test("source and authority state stay separate and an unsafe symlink cannot be imported", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.catalog.preview({ ...f.folder, source: { kind: "folder", directory: f.root } }),
    /separate/,
  );
  await assert.rejects(
    f.catalog.preview({ ...f.folder, source: { kind: "folder", directory: f.repository } }),
    /separate/,
  );
  const other = f.root + "/other";
  f.cli("init", other);
  assert.throws(
    () => new TreeCatalog(f.db, { mode, repository: other, binary: resolve("target/debug/weave-import") }),
    /another/,
  );
  symlinkSync("../catalog.db", f.directory + "/unsafe");
  await assert.rejects(f.catalog.preview(f.folder), /incomplete/);
  assert.deepEqual(f.catalog.pending(project), []);
  const review = await f.catalog.preview({ ...f.folder, exclude: ["unsafe"] });
  assert.deepEqual(
    review.snapshot.items.map((i) => i.path),
    ["source"],
  );
});

test("a tracked build script and a selected ignored file survive checkout import", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("build", "script");
  mkdirSync(f.directory + "/dist");
  f.write("dist/checked-in", "intentional");
  f.git("add", "build", "dist/checked-in");
  f.write("ignored", "important");
  mkdirSync(f.directory + "/unselected");
  f.write("unselected/other", "unselected");
  mkdirSync(f.directory + "/extra");
  f.write("extra/choice", "nested");
  f.write("extra/other", "unselected");
  const v = await f.catalog.preview({
    ...f.folder,
    source: { kind: "checkout", directory: f.directory, include: ["ignored", "extra/choice"] },
  });
  await f.catalog.approve(project, v.tree, v.approval);
  await f.catalog.publish(project, v.tree);
  const { files } = await f.access(v.tree);
  const head = await files.head();
  await assert.rejects(files.read(head, "extra/other"), { code: "missing" });
  await assert.rejects(files.client.request({ kind: "stat", revision: files.id(head), path: "unselected" }), {
    code: "missing",
  });
  for (const [path, text] of [
    ["build", "script"],
    ["dist/checked-in", "intentional"],
    ["ignored", "important"],
    ["extra/choice", "nested"],
  ] as const)
    assert.equal((await files.read(head, path)).toString(), text);
});

async function fileFixture(t: TestContext) {
  const f = fixture(t);
  mkdirSync(f.directory + "/src");
  f.write("src/notes", "hello π\n");
  f.write("src/duplicate", "aaa");
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  await f.catalog.publish(project, tree);
  const { files } = await f.access(tree, "src");
  const grant = { id: "scoped-v1", files, writable: true };
  const service = nativeFiles((id) => (id === tree ? grant : undefined));
  let counter = 0;
  async function prepare(tool: string, args: Operation["args"] = {}): Promise<Operation> {
    const name = "weave_" + tool;
    const target = service.resolve({ name, tree, home: "session", directory: "src", args });
    assert.ok(target);
    const key = "op/" + ++counter;
    return {
      name,
      args,
      service: "files",
      target: { ...target, ...(await service.pin!(target)) },
      key,
      task: 1 as Operation["task"],
      callId: key,
      requestId: key,
      answer: { kind: "decision", allow: true },
    };
  }
  const run = async (tool: string, args: Operation["args"] = {}, state: Receipt["state"] = "succeeded") => {
    const result = await service.start(await prepare(tool, args));
    assert.equal(result?.state, state, tool + ": " + result?.text);
    return result!;
  };
  return { f, tree, files, grant, service, prepare, run };
}

test("Pi file tools use exact snapshots, scoped names, byte ranges and reversible writes", async (t) => {
  const { run, files, prepare, service, f } = await fileFixture(t);
  const path = "notes";
  assert.equal((await run("checkpoint")).revision, 1);
  assert.match((await run("list", { path: "." })).text!, /"path":"notes"/);
  assert.match((await run("glob", { path: ".", pattern: "n*" })).text!, /"notes"/);
  assert.match((await run("search", { query: "π" })).text!, /"offset":6/);
  assert.match((await run("stat", { path })).text!, /"size":9/);
  assert.match((await run("read", { path, offset: 6, length: 2 })).text!, /π$/);
  await run("read", { path, offset: 7, length: 1 }, "failed");
  assert.match((await run("read", { path, length: 7 })).text!, /Bytes 0\.\.6 of 9\nhello $/);
  const before = await prepare("read", { path });
  await run("patch", { path: "duplicate", oldText: "aa", text: "b" }, "failed");
  assert.equal((await run("patch", { path, oldText: "π", text: "world" })).revision, 2);
  assert.match((await service.start(before))!.text!, /hello π/);
  assert.match((await run("diff", { path })).text!, /-hello π\n\+hello world/);
  assert.match((await run("search", { query: "π", revision: 1 })).text!, /"notes"/);
  assert.match((await run("history", { path })).text!, /"revision":2,"kind":"changed"/);
  assert.equal((await run("rename", { path, to: "renamed" })).revision, 3);
  assert.equal((await run("delete", { path: "renamed" })).revision, 4);
  assert.equal((await run("edit", { path: "other", text: "keep" })).revision, 5);
  assert.equal((await run("restore", { path, revision: 1 })).revision, 6);
  assert.match((await run("read", { path })).text!, /hello π/);
  assert.match((await run("read", { path, revision: 2 })).text!, /hello world/);
  assert.match((await run("diff", { path, from: 2 })).text!, /\+hello π/);
  assert.equal((await files.read(6, "src/other")).toString(), "keep");
  assert.equal(readFileSync(f.directory + "/src/notes", "utf8"), "hello π\n");
});

test("file access enforces the directory, both rename paths, tree, original grant and approval", async (t) => {
  const { run, files, prepare, service, tree, grant } = await fileFixture(t);
  const path = "notes";
  for (const bad of ["..", "/notes", "../source", "a/../source", "a//b", "a\\b", "c:/test", "x\0"]) {
    await run("read", { path: bad }, "failed");
    await run("rename", { path, to: bad }, "failed");
  }
  await run("delete", { path: "." }, "failed");
  await run("edit", { path, text: "wrong version", expectedRevision: 3 }, "failed");
  const op = await prepare("edit", { path, text: "deny" });
  assert.equal((await service.start({ ...op, answer: undefined }))?.state, "failed");
  assert.equal(
    (await service.start({ ...op, target: { ...op.target, revisionId: "wrong" } }))?.state,
    "failed",
  );
  assert.equal(service.resolve({ tree: "other", home: null, name: "weave_read", args: { path } }), null);
  await assert.rejects(files.read(1, "source"), { code: "forbidden" });
  grant.writable = false;
  assert.equal(service.resolve({ tree, home: null, name: op.name, args: op.args }), null);
  assert.equal(await service.authorized(op), false);
  grant.writable = true;
  grant.id = "rotated";
  assert.equal((await service.start(op))?.state, "failed");
  assert.equal((await service.reconcile!({ ...op, started: true }))?.state, "unknown");
  assert.equal(await files.head(), 1);
});

test("stale approval fails and an unacknowledged write recovers its original revision exactly once", async (t) => {
  const { prepare, service, files, run } = await fileFixture(t);
  const path = "notes";
  const stale = await prepare("delete", { path });
  const op = await prepare("edit", { path, text: "changed" });
  const position = files.position.bind(files);
  files.position = async () => {
    throw Error("reply lost");
  };
  assert.equal((await service.start(op))?.state, "retry");
  files.position = position;
  assert.equal(await files.head(), 2);
  assert.equal((await service.start(stale))?.state, "failed");
  await run("edit", { path, text: "later" });
  assert.equal((await service.reconcile!({ ...op, started: true }))?.revision, 2);
  assert.equal(await files.head(), 3);
  assert.equal((await files.read(3, "src/notes")).toString(), "later");
});

// Resolve Pi through Node so it uses its own installed provider registry.
async function nativeClient(): Promise<typeof import("../durable/test/native-client.ts")> {
  return import(new URL("../../durable/test/native-client.ts", import.meta.url).href);
}

test("real Pi uses PandoFS without compute and keeps the original directory through restart and move", async (t) => {
  const { open } = await nativeClient();
  const { files, tree, service, f, grant } = await fileFixture(t);
  const c = await open(t, () => ({
    files: service,
    session: (id) => (id === "a" ? { tree, directory: "src" } : null),
  }));
  await c.thread.setHome("a");
  await c.submit("read", "read notes");
  await c.wait("turnEnded");
  assert.match((await c.wait("assistant")).text, /hello π/);
  await c.submit("change", "edit approved");
  const proposal = await c.wait("toolProposed", 2);
  assert.ok(proposal.approvalId);
  assert.match(proposal.summary, /src/);
  await c.thread.setHome(null);
  await c.restart();
  await c.command("allow", "change", {
    kind: "answer",
    requestId: proposal.approvalId,
    answer: { kind: "decision", allow: true },
  });
  await c.wait("turnEnded", 2);
  assert.equal(await files.head(), 2);
  assert.equal((await files.read(2, "src/notes")).toString(), "approved");
  assert.doesNotMatch(JSON.stringify(c.frames), /scoped-v1/);
  const root = await f.access(tree);
  Object.assign(grant, { files: root.files, id: "root-v2" });
  await c.thread.grantTree(tree);
  await c.submit("detached", "read source");
  await c.wait("turnEnded", 3);
  assert.match((await c.wait("assistant", 3)).text, /initial/);
  await files.edit(2, "src/notes", Buffer.from("concurrent"), "outside");
  await c.submit("stale", "edit stale");
  await c.wait("turnEnded", 4);
  assert.match((await c.wait("assistant", 4)).text, /changed/);
  assert.equal(await files.head(), 3);
});

test("Pi recovers a committed file mutation after eviction without overwriting a later save", async (t) => {
  const { open } = await nativeClient();
  const { files, tree, service } = await fileFixture(t);
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const start = service.start;
  let starts = 0;
  service.start = async (c) => {
    starts++;
    const result = await start(c);
    committed.resolve();
    await release.promise;
    return result;
  };
  const c = await open(t, () => ({ files: service, session: () => ({ tree, directory: "src" }) }));
  await c.thread.setHome("a");
  await c.submit("write", "edit once");
  const { approvalId } = await c.wait("toolProposed");
  await c.command("allow", "write", {
    kind: "answer",
    requestId: approvalId,
    answer: { kind: "decision", allow: true },
  });
  await committed.promise;
  assert.equal((await files.read(2, "src/notes")).toString(), "once");
  await files.edit(2, "src/notes", Buffer.from("later"), "concurrent");
  await c.restart();
  release.resolve();
  await c.wait("turnEnded");
  assert.equal(starts, 1);
  assert.match((await c.wait("assistant")).text, /Revision 2/);
  assert.equal(await files.head(), 3);
  assert.equal((await files.read(3, "src/notes")).toString(), "later");
});

test("the owner grants one Project tree, drains revocations and replays missed revisions by cursor", async (t) => {
  const f = fixture(t);
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  await f.catalog.publish(project, tree);
  const { files, server, grant } = await f.access(tree);
  const options = { prefix: "", writable: false, expiresAt: Date.now() + 60000 };
  await assert.rejects(server.issue("other", tree, options), /unavailable/);
  await assert.rejects(server.issue(project, tree, { ...options, expiresAt: 0 }), /refused/);
  const reader = await server.issue(project, tree, options);
  assert.equal(await files.head(), 1);
  const first = files.changes(1, 5000);
  assert.equal(await files.edit(1, "source", Buffer.from("second"), "change-2"), 2);
  assert.deepEqual((await first).revisions, [{ position: 2, revision: files.id(2) }]);
  await assert.rejects(
    reader.client.request({ kind: "delete", operation: "forbidden", path: "source", revision: files.id(2) }),
    { code: "forbidden" },
  );
  const waiting = reader.client.request({ kind: "changes", after: files.id(2), waitMs: 5000 });
  const refused = assert.rejects(waiting, { code: "forbidden" });
  await reader.revoke();
  await refused;
  assert.equal(await files.edit(2, "later", Buffer.from("more"), "change-3"), 3);
  assert.deepEqual(
    (await files.changes(1)).revisions.map((r) => r.position),
    [2, 3],
  );
  const controller = new AbortController();
  const cancelled = files.changes(3, 5000, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  await assert.rejects(files.changes(4), /Unobserved/);
  await assert.rejects(files.changes(0, 5001), /Invalid/);
  await grant.revoke();
  await assert.rejects(files.head(), { code: "forbidden" });
});

test("store configuration refuses credentials, cloud endpoints and rebinding a catalog", (t) => {
  const f = fixture(t);
  const binary = resolve("target/debug/weave-import");
  for (const repository of [
    { moto: "example.invalid:9000", bucket: "sample" },
    { moto: "127.0.0.1:0", bucket: "sample" },
    { moto: "127.0.0.1:65536", bucket: "sample" },
    { moto: "127.0.0.1:9000", bucket: "sample", token: "fixture" },
    { moto: "127.0.0.1:9000", bucket: "../other" },
  ])
    assert.throws(() => new TreeCatalog(f.db, { mode, binary, repository }), /loopback/);
  assert.throws(
    () => new TreeCatalog(f.db, { mode, binary, repository: { moto: "127.0.0.1:9000", bucket: "sample" } }),
    /another/,
  );
});

test("independent owners recover one default from atomic registration and never grant metadata", async (t) => {
  const f = fixture(t);
  const otherDb = new DatabaseSync(f.root + "/other.db");
  t.after(() => otherDb.close());
  const second = new TreeCatalog(otherDb, {
    mode,
    repository: f.repository,
    binary: resolve("target/debug/weave-import"),
  });
  assert.deepEqual(await second.refresh(project), []);
  const owners = [f.catalog, second];
  const plans = await Promise.all(owners.map((owner) => owner.preview(f.folder)));
  await Promise.all(owners.map((owner, i) => owner.approve(project, plans[i].tree, plans[i].approval)));
  const results = await Promise.allSettled(owners.map((owner, i) => owner.publish(project, plans[i].tree)));
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  const winner = results.findIndex((item) => item.status === "fulfilled");
  const loser = 1 - winner;
  const accepted = owners[winner].select(project);
  for (const owner of owners) {
    assert.deepEqual(await owner.refresh(project), [accepted]);
    assert.deepEqual(owner.select(project), accepted);
    assert.deepEqual(owner.pending(project), []);
    assert.throws(() => owner.select(project, plans[loser].tree));
  }
  assert.deepEqual(owners[loser].superseded(project), [{ tree: plans[loser].tree, selected: accepted.tree }]);
  await assert.rejects(owners[loser].publish(project, plans[loser].tree), /Another/);
  const alt = await second.preview({ ...f.folder, role: "alternative" });
  await second.approve(project, alt.tree, alt.approval);
  const another = await second.publish(project, alt.tree);
  rmSync(f.directory, { recursive: true });
  assert.deepEqual(await f.catalog.refresh(project), [accepted, another]);
  assert.deepEqual(await second.refresh("unrelated"), []);
  const { files, server } = await f.access(accepted.tree);
  const snapshot = await files.client.request({
    kind: "browse",
    revision: accepted.initialRevision,
    path: "",
  });
  assert.deepEqual(
    snapshot.items.map((item) => item.path),
    ["source"],
  );
  await assert.rejects(
    server.issue(project, "weave-private-default", {
      prefix: "",
      writable: true,
      expiresAt: Date.now() + 1000,
    }),
    /unavailable/,
  );
});

test("catalog recovery verifies the observed history and refuses rollback", async (t) => {
  const f = fixture(t);
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  f.db.exec(
    "CREATE TEMP TRIGGER lost BEFORE UPDATE OF revision ON tree_catalog BEGIN SELECT RAISE(ABORT,'lost'); END",
  );
  await assert.rejects(f.catalog.publish(project, tree), /lost/);
  f.restart();
  const [entry] = await f.catalog.refresh(project);
  assert.equal(entry.tree, tree);
  assert.deepEqual(f.catalog.pending(project), []);
  const pointer = f.repository + "/pfs-current-v1";
  const saved = readFileSync(pointer);
  const { files } = await f.access(tree);
  assert.equal(await files.head(), 1);
  await files.edit(1, "source", Buffer.from("newer"), "newer");
  await f.catalog.refresh(project);
  writeFileSync(pointer, saved);
  await assert.rejects(f.catalog.refresh(project), /incomplete/);
  assert.deepEqual(f.catalog.select(project), entry);
});

test("fresh checkout recovery restores a shallow Git base and later dirty state without local history or secrets", async (t) => {
  const f = fixture(t);
  const parent = f.init();
  f.write("run", "#!/bin/sh\n");
  chmodSync(f.directory + "/run", 0o755);
  f.git("add", "run");
  f.git("commit", "-qm", "selected base");
  const base = f.git("rev-parse", "HEAD");
  f.git("remote", "add", "origin", "https://user:fixture-token@example.invalid/repo.git");
  f.write("source", "staged");
  f.git("add", "source");
  const staged = f.git("rev-parse", ":source");
  f.write("source", "dirty");
  f.write("kept", "untracked");
  f.write("omit", "unselected");
  rmSync(f.directory + "/to-delete");
  const v = await f.catalog.preview({
    ...f.folder,
    source: { kind: "checkout", directory: f.directory, include: ["kept"] },
  });
  assert.equal(v.git?.kind, "shallow");
  assert.equal(v.git?.kind === "shallow" && v.git.target, base);
  assert.ok(v.git?.kind === "shallow" && v.git.files.some((item) => item.path === "to-delete"));
  await f.catalog.approve(project, v.tree, v.approval);
  const entry = await f.catalog.publish(project, v.tree);
  assert.equal(f.git("rev-parse", ":source"), staged);
  rmSync(f.directory, { recursive: true });
  const { files } = await f.access(v.tree);
  assert.equal(await files.head(), 1);
  const later = await files.edit(1, "source", Buffer.from("updated by Pi"), "after-import");
  const fresh = new DatabaseSync(f.root + "/fresh.db");
  t.after(() => fresh.close());
  const catalog = new TreeCatalog(fresh, {
    mode,
    repository: f.repository,
    binary: resolve("target/debug/weave-import"),
  });
  assert.deepEqual(await catalog.refresh(project), [entry]);
  const checkout = await catalog.restoreCheckout(project, v.tree, files.id(later), f.root);
  assert.equal((await git(checkout, "rev-parse", "HEAD")).trim(), base);
  assert.equal((await git(checkout, "branch", "--show-current")).trim(), "main");
  assert.equal((await git(checkout, "rev-list", "--count", "HEAD")).trim(), "1");
  for (const oid of [parent, staged]) await assert.rejects(git(checkout, "cat-file", "-e", oid));
  assert.equal((await git(checkout, "remote")).trim(), "");
  assert.doesNotMatch(readFileSync(checkout + "/.git/config", "utf8"), /fixture-token/);
  assert.equal((await git(checkout, "show", ":source")).trim(), "initial");
  assert.equal(readFileSync(checkout + "/source", "utf8"), "updated by Pi");
  assert.equal(readFileSync(checkout + "/kept", "utf8"), "untracked");
  assert.ok(statSync(checkout + "/run").mode & 0o111);
  assert.equal(await git(checkout, "status", "--porcelain"), " M source\n D to-delete\n?? kept\n");
  const original = await catalog.restoreCheckout(project, v.tree, entry.initialRevision, f.root);
  assert.equal(readFileSync(original + "/source", "utf8"), "dirty");
  assert.equal(readFileSync(checkout + "/source", "utf8"), "updated by Pi");
});

test("an annotated tag is retained exactly and changing only the tag invalidates review", async (t) => {
  const f = fixture(t);
  const commit = f.init();
  f.git("tag", "-a", "release", "-m", "original");
  const request = {
    ...f.folder,
    source: { kind: "git", repository: f.directory, ref: "refs/tags/release" },
  } as const;
  const old = await f.catalog.preview(request);
  f.git("tag", "-fam", "replacement", "release");
  await assert.rejects(f.catalog.approve(project, old.tree, old.approval), /changed/);
  const target = f.git("rev-parse", "refs/tags/release");
  const plan = await f.catalog.preview(request);
  assert.equal(plan.git?.kind === "shallow" && plan.git.target, target);
  await f.catalog.approve(project, plan.tree, plan.approval);
  const entry = await f.catalog.publish(project, plan.tree);
  rmSync(f.directory, { recursive: true });
  const dir = await f.catalog.restoreCheckout(project, plan.tree, entry.initialRevision, f.root);
  assert.equal((await git(dir, "rev-parse", "HEAD")).trim(), commit);
  assert.equal((await git(dir, "rev-parse", "refs/tags/release")).trim(), target);
  assert.equal((await git(dir, "branch", "--show-current")).trim(), "");
  assert.equal(await git(dir, "status", "--porcelain"), "");
});

test("excluded base objects never return through Git, even if already deleted locally", async (t) => {
  const f = fixture(t);
  f.init();
  f.write(".env", "fixture-private");
  f.write("hidden", "excluded");
  f.git("add", ".env", "hidden");
  f.git("commit", "-qm", "protected");
  rmSync(f.directory + "/.env");
  const plan = await f.catalog.preview({
    ...f.folder,
    source: { kind: "checkout", directory: f.directory },
    exclude: ["hidden"],
  });
  assert.deepEqual(plan.git, { kind: "omitted", excluded: [".env", "hidden"] });
  await f.catalog.approve(project, plan.tree, plan.approval);
  const entry = await f.catalog.publish(project, plan.tree);
  await assert.rejects(f.catalog.restoreCheckout(project, plan.tree, entry.initialRevision, f.root));
  const { files } = await f.access(plan.tree);
  assert.equal((await files.read(await files.head(), "source")).toString(), "initial");
  // Confirm omission in the immutable objects independently of the grant.
  const snapshot = f.cli("ls", f.repository, plan.snapshot.root);
  assert.deepEqual(
    snapshot.items.map((entry: { path: string }) => entry.path),
    [".gitignore", "source", "to-delete"],
  );
  for (const path of [".env", ".git"]) await assert.rejects(files.read(1, path), { code: "forbidden" });
  for (const path of ["hidden", "base.pack"]) await assert.rejects(files.read(1, path), { code: "missing" });
});

test("import and direct requests honor the same Unicode aliases as the writable replica", async (t) => {
  const f = fixture(t);
  const secret = ".\u017f\u017fh"; // Long s folds to ASCII s.
  const cache = "di\ufb06"; // The st ligature folds to two letters.
  const ordinary = "d\u0131st"; // Dotless i remains distinct.
  for (const path of [secret, cache, ordinary]) mkdirSync(f.directory + "/" + path);
  f.write(secret + "/local", "fixture-hidden-identity");
  f.write(cache + "/local", "fixture-hidden-output");
  f.write(ordinary + "/shared", "ordinary project data");
  const plan = await f.catalog.preview(f.folder);
  assert.deepEqual(plan.excluded, [
    { path: secret, reason: "private" },
    { path: cache, reason: "generated" },
  ]);
  await f.catalog.approve(project, plan.tree, plan.approval);
  await f.catalog.publish(project, plan.tree);
  const { files } = await f.access(plan.tree);
  assert.equal((await files.read(await files.head(), ordinary + "/shared")).toString(), "ordinary project data");
  await assert.rejects(files.edit(1, ".\u00dfh", Buffer.from("fixture-hidden-patch"), "alias"), {
    code: "forbidden",
  });
  assertNotStored(f.repository, "fixture-hidden-identity", "fixture-hidden-output", "fixture-hidden-patch");
});

test("private paths stay outside grants, patches and renames even for a direct SDK caller", async (t) => {
  const f = fixture(t);
  mkdirSync(f.directory + "/src");
  f.write("src/ok", "ok");
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  await f.catalog.publish(project, tree);
  const { files } = await f.access(tree);
  assert.equal(await files.head(), 1);
  const server = f.catalog.serve(resolve("target/debug/examples/tree_backend"));
  try {
    await assert.rejects(
      server.issue(project, tree, { prefix: "src/.gIt", writable: true, expiresAt: Date.now() + 30000 }),
      /refused/,
    );
  } finally {
    await server.close();
  }
  let i = 0;
  for (const path of [
    ".env",
    "src/.ENV.test",
    "src/.git/config",
    "src/.SsH",
    "src/private.PEM",
    ".npmrc",
    "src/xcuserdata/settings",
  ]) {
    await assert.rejects(files.edit(1, path, Buffer.from("never upload"), "write" + ++i), {
      code: "forbidden",
    });
    await assert.rejects(
      files.client.request({
        kind: "rename",
        revision: files.id(1),
        operation: "move" + i,
        path: "source",
        to: path,
      }),
      { code: "forbidden" },
    );
  }
  assert.equal(await files.head(), 1);
  assert.equal(await files.edit(1, "src/.gitignore", Buffer.from("*.tmp"), "gitignore"), 2);
  assert.equal((await files.read(2, "src/.gitignore")).toString(), "*.tmp");
});

test("Pi refuses a protected write with a definite result before publication", async (t) => {
  const { run, files } = await fileFixture(t);
  for (const [name, args] of [
    ["edit", { path: ".env", text: "synthetic" }],
    ["rename", { path: "notes", to: ".ssh" }],
  ] as const) {
    const reply = await run(name, args, "failed");
    assert.match(reply.text!, /reserved for local files/);
  }
  assert.equal(await files.head(), 1);
});
