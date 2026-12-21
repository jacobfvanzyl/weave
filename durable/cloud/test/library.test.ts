import { test } from "node:test";
import assert from "node:assert/strict";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";
import { simulatedAccount } from "./subscription.ts";
import type { TreeLibraryAction, TreeLibraryResult, TreeAction } from "../../../protocol/thread/v2.ts";

const opts = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 45000 };
type Device = Awaited<ReturnType<typeof pair>>;
async function result<K extends TreeLibraryResult["kind"]>(
  device: Device,
  action: TreeLibraryAction,
  kind: K,
) {
  const r = await device.catalog({ kind: "library", action });
  assert.equal(r.kind, "library", JSON.stringify(r));
  assert.equal(r.result.kind, kind, JSON.stringify(r));
  return r.result as Extract<TreeLibraryResult, { kind: K }>;
}
const list = (d: Device) => result(d, { kind: "list" }, "list");
const files = async (d: Device, threadId: string, action: TreeAction) =>
  (await result(d, { kind: "threadFiles", threadId, action }, "files")).result;
const read = { kind: "read", path: "test.txt" } as const;
const empty = { kind: "list" } as const;
const create = { kind: "thread", key: "one" } as const;
async function close(d: Device, id: string) {
  const t = await d.thread(id);
  t.send({ kind: "manage", key: "close", change: { kind: "close" }, generation: t.generation });
  await t.until("accepted");
  t.close();
}
test(
  "two first writes reserve one tree, then share, rename, organize, fork and close without a Computer",
  opts,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await pair(p),
      b = await pair(p);
    const start = await result(a, create, "thread");
    assert.equal(start.tree, null);
    const id = start.threadId;
    assert.deepEqual(await result(b, create, "thread"), start);
    const overview = await files(a, id, empty);
    assert.equal(overview.kind, "list", JSON.stringify(overview));
    assert.equal((await list(b)).trees.length, 1);
    const save = {
      kind: "write",
      key: "first",
      path: read.path,
      data: btoa("hi"),
      expected: overview.revision,
    } as const;
    const replies = await Promise.all([files(a, id, save), files(b, id, save)]);
    assert.equal(replies[0].kind, "saved", JSON.stringify(replies));
    assert.deepEqual(replies[0], replies[1]);
    const { trees, links } = await list(b);
    assert.equal(trees.length, 2);
    const src = trees[1];
    assert.equal(src.project, null);
    assert.deepEqual(links, [{ threadId: id, tree: src.id }]);
    const { project } = await result(b, { kind: "createProject", key: "group", name: "Builds" }, "project");
    assert.ok(!trees.some((t) => t.project === project.id));
    const tree = (
      await result(
        a,
        { kind: "organize", tree: src.id, expected: src.version, project: project.id, key: "move" },
        "tree",
      )
    ).tree;
    const stale = await b.catalog({
      kind: "library",
      action: { kind: "organize", key: "stale", tree: src.id, expected: 1, project: null },
    });
    assert.equal(stale.kind, "error");
    const name = {
      kind: "renameTree",
      tree: src.id,
      name: "Source",
      key: "rename",
      expected: tree.version,
    } as const;
    const renamed = (await result(a, name, "tree")).tree;
    assert.equal(renamed.id, src.id);
    assert.equal(renamed.name, name.name);
    const sibling = await result(b, { kind: "thread", key: "two", tree: src.id }, "thread");
    const head = await result(b, { kind: "head", tree: src.id }, "head");
    const snapshot = {
      kind: "forkTree",
      name: "Experiment",
      key: "fork",
      source: src.id,
      project: project.id,
      revision: head.revision,
      revisionId: head.revisionId,
    } as const;
    assert.equal(
      (
        await files(b, sibling.threadId, {
          ...save,
          key: "new",
          data: btoa("new"),
          expected: head.revisionId,
        })
      ).kind,
      "saved",
    );
    const fork = await result(a, snapshot, "tree");
    assert.notEqual(fork.tree.id, src.id);
    assert.equal(fork.tree.project, project.id);
    const copy = await result(a, { kind: "thread", key: "copy", tree: fork.tree.id }, "thread");
    const forkRead = await files(a, copy.threadId, read);
    assert.ok(forkRead.kind === "read" && atob(forkRead.data) === "hi");
    assert.equal(
      (await a.catalog({ kind: "projectTree", project: project.id, action: empty })).kind,
      "error",
    );
    await result(a, { kind: "removeProject", key: "ungroup", expected: 1, project: project.id }, "removed");
    await Promise.all([close(a, id), close(b, sibling.threadId)]);
    await p.restart();
    const latest = await list(b);
    assert.equal(latest.projects.length, 0);
    assert.ok(latest.trees.every((t) => !t.project));
    assert.equal(latest.trees.length, 3);
    assert.deepEqual(await result(b, snapshot, "tree"), fork);
    assert.deepEqual(await result(b, name, "tree"), { kind: "tree", tree: renamed });
    const reopened = await result(b, { kind: "thread", key: "reopen", tree: src.id }, "thread");
    const saved = await files(b, reopened.threadId, read);
    assert.ok(saved.kind === "read" && atob(saved.data) === "new");
  },
);

test(
  "Pi pins an unmaterialized target and a move while approving never redirects the edit",
  opts,
  async (t) => {
    const { configure, login, usage } = simulatedAccount();
    const p = await privateTree(t, configure);
    await p.operator("tree/initialize", bootstrap);
    await login(p);
    const a = await pair(p),
      b = await pair(p);
    const { threadId } = await result(a, create, "thread");
    const newTree = await result(b, { kind: "createTree", key: "empty", name: "Another" }, "tree");
    const first = await a.thread(threadId);
    usage.reply = () => ({
      call_id: "write",
      name: "weave_edit",
      arguments: JSON.stringify({ path: read.path, text: "via Pi" }),
    });
    await first.submit("turn", "Write");
    const { pending } = await first.until("state", (s) => !!s.pending);
    assert.ok(pending);
    assert.equal((await list(b)).trees.length, 2);
    first.send({
      kind: "resource",
      generation: first.generation,
      key: "menu",
      action: { kind: "resources" },
    });
    const menu = (await first.until("resourceResult")).result;
    assert.equal(menu.kind, "resources");
    const other = menu.choices.options.find((o) => o.tree === newTree.tree.id)!;
    first.send({
      kind: "manage",
      generation: first.generation,
      key: "move",
      change: { kind: "useResources", choice: other.id, expected: menu.choices.revision },
    });
    await first.until("accepted", (x) => x.key === "move");
    first.close();
    await p.restart();
    usage.reply = () => "Done";
    const again = await b.thread(threadId);
    again.send({
      kind: "command",
      generation: again.generation,
      key: "approve",
      turnId: "turn",
      action: { kind: "answer", requestId: pending, answer: { kind: "decision", allow: true } },
    });
    await again.until("entry", (e) => e.item.kind === "turnEnded");
    again.close();
    const all = await list(a);
    assert.equal(all.trees.length, 3, JSON.stringify(all));
    assert.deepEqual(all.links, [{ threadId, tree: other.tree }]);
    await result(
      a,
      { kind: "renameTree", tree: newTree.tree.id, name: "New label", key: "new-label", expected: 1 },
      "tree",
    );
    await p.restart();
    const original = all.trees.find((t) => t.id !== "working" && t.id !== other.tree)!;
    const reply = await a.catalog({ kind: "projectTree", project: original.id, action: read });
    assert.ok(reply.kind === "tree" && reply.result.kind === "read" && atob(reply.result.data) === "via Pi");
    assert.deepEqual(await files(a, threadId, read), { kind: "refused", reason: "missing" });
  },
);

test("a full inventory cannot evict a late selection and can address a tree beyond the first page", async () => {
  const { resourcePage } = await import("../library.ts");
  const { filesOnly, choices } = await import("../../../compute/engine/resources.ts");
  const trees = new Map(
    Array.from(
      { length: 1500 },
      (_, i) => [String(i), { id: String(i), createdAt: 0, name: "字".repeat(80) }] as const,
    ),
  );
  const options = ({ id, name }: { id: string; name: string }) => [filesOnly(id, id, name)];
  const menu = choices(resourcePage(trees, "0", "1499", null, options));
  assert.deepEqual(
    menu.slice(0, 2).map((p) => p.tree),
    ["0", "1499"],
  );
  assert.equal(
    menu.some((p) => p.tree === "1498"),
    false,
  );
  assert.deepEqual(
    choices(resourcePage(trees, "0", "1499", "1498", options)).map((p) => p.tree),
    ["0", "1499", "1498"],
  );
});

test(
  "CLI hands off a dirty checkout and a second device and Pi continue with both machines gone",
  { ...opts, skip: opts.skip || !process.env.WEAVE_TEST_TREE_CLI },
  async (t) => {
    const { client } = await import("./paired-cli.ts");
    const { execFileSync } = await import("node:child_process");
    const { createHash } = await import("node:crypto");
    const { mkdir, writeFile, realpath, rm, unlink } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { configure, login, usage } = simulatedAccount();
    const p = await privateTree(t, configure);
    await p.operator("tree/initialize", bootstrap);
    await login(p);
    const { cli, json, dir, env } = await client(t, p);
    const ipad = await pair(p);
    const { threadId: empty } = await json("thread", "create", "--key", "lazy");
    assert.equal((await json("trees")).trees.length, 1);
    assert.equal((await json("trees")).links.length, 0);
    const { project } = await json("trees", "create-project", "Sources");
    const { tree } = await json("trees", "create", "Source", "--project", project.id);
    assert.equal(tree.project, project.id);
    const root = join(dir, "code");
    await mkdir(root);
    const git = (...args: string[]) =>
      execFileSync(
        "/usr/bin/git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        {
          cwd: root,
          env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" },
        },
      ).toString();
    git("init", "-q", "-b", "work");
    await writeFile(join(root, "main"), "staged");
    await writeFile(join(root, ".env"), "excluded");
    git("add", ".");
    git("commit", "-qm", "initial");
    await writeFile(join(root, "main"), "selected dirty bytes");
    const handoff = ["trees", "make-available", tree.id, root];
    const preview = await json(...handoff);
    assert.deepEqual(
      preview.files.map((f: { path: string }) => f.path),
      ["main"],
    );
    const approve = [...handoff, "--approve", preview.approval];
    const markers = join(dir, ".local/state/compute/returns");
    await mkdir(markers, { recursive: true });
    const pending = join(
      markers,
      createHash("sha256")
        .update(await realpath(root))
        .digest("hex"),
    );
    await writeFile(pending, "pending");
    await cli(approve, /outstanding Compute/i);
    await unlink(pending);
    const published = await json(...approve);
    assert.deepEqual(await json(...approve), published);
    assert.equal(git("show", ":main"), "staged");
    await rm(root, { recursive: true });
    const { threadId } = await json("thread", "create", "--tree", tree.id);
    const resources = await json("thread", "resources", empty, "--tree", tree.id);
    const option = resources.options.find((o: { tree: string }) => o.tree === tree.id);
    await json(
      "thread",
      "use-resources",
      empty,
      option.id,
      "--tree",
      tree.id,
      "--expected",
      resources.revision,
    );
    const base = await json("trees", "head", tree.id);
    assert.equal(base.revisionId, published.published.revisionId);
    const fork = await json(
      "trees",
      "fork",
      tree.id,
      "Fork",
      "--revision",
      String(base.revision),
      "--revision-id",
      base.revisionId,
    );
    assert.equal(
      (await cli(["tree", "read", "main", "--tree", fork.tree.id])).toString(),
      "selected dirty bytes",
    );
    await p.restart();
    assert.equal((await list(ipad)).links.filter((l) => l.tree === tree.id).length, 2);
    const saved = await files(ipad, threadId, { kind: "read", path: "main" });
    assert.ok(saved.kind === "read" && atob(saved.data) === "selected dirty bytes");
    const pi = await ipad.thread(threadId);
    let step = 0;
    usage.reply = () =>
      step++ ? "Done" : { call_id: "r", name: "weave_read", arguments: JSON.stringify({ path: "main" }) };
    await pi.submit("inspect", "Read main");
    const { item } = await pi.until("entry", (e) => e.item.kind === "toolEnded");
    // Private tool bytes reach Pi but stay out of the public journal.
    assert.ok(item.kind === "toolEnded" && item.outcome === "succeeded");
    assert.doesNotMatch(JSON.stringify(item), /selected dirty bytes/);
    await pi.until("entry", (e) => e.item.kind === "turnEnded");
    assert.match(JSON.stringify(usage.requests.at(-1)?.input), /selected dirty bytes/);
    assert.deepEqual(usage.rejected, []);
    pi.close();
  },
);
