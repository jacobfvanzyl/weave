import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { backup } from "../../scripts/tree-backup.ts";
import type { TreeAction, TreeResult } from "../../../protocol/thread/v2.ts";
import { pair } from "./client.ts";
import { verifyPairedFiles } from "./paired-files.ts";
import { privateTree, bootstrap } from "./private.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 85000 };
const list = { kind: "tree", action: { kind: "list" } } as const;
const unavailable = { kind: "tree", result: { kind: "refused", reason: "unavailable" } };
type Base = { tree: string; revision: number; revisionId: string };

test(
  "only the owner can initialize an empty tree, and file calls cannot turn on inference",
  options,
  async (t) => {
    const p = await privateTree(t);
    const mac = await pair(p);
    const bucket = await p.runtime.getR2Bucket("BUCKET");
    assert.equal((await p.post("tree/initialize", bootstrap, "wrong")).status, 404);
    for (const data of [{}, { confirm: "initialize-empty", bucket: "other" }, { confirm: "initialize" }])
      assert.equal((await p.post("tree/initialize", data)).status, 400);
    assert.equal((await p.post("tree/status")).status, 400);
    assert.equal((await p.post("tree/verify")).status, 400);
    assert.deepEqual(await mac.catalog(list), unavailable);
    assert.deepEqual((await bucket.list()).objects, []);
    const origin = await p.operator<Base>("tree/initialize", bootstrap);
    assert.equal(origin.tree, "working");
    assert.equal(origin.revision, 1);
    assert.match(origin.revisionId, /^[0-9a-f]{64}$/);
    assert.deepEqual(await mac.catalog(list), {
      kind: "tree",
      result: { kind: "list", path: "", items: [], next: null, revision: origin.revisionId },
    });
    assert.deepEqual(await p.operator("tree/verify"), origin);
    const features = await mac.catalog({ kind: "features" });
    assert.equal(features.kind, "features");
    assert.ok(features.features.includes("workingTreeV1") && features.features.includes("inferenceBlocked"));
    assert.ok(!features.features.includes("processListV1"));
    const thread = await mac.thread(await mac.create("paused-files"));
    thread.send({
      kind: "command",
      generation: thread.generation,
      key: "blocked",
      turnId: "blocked",
      action: { kind: "submit", prompt: [{ kind: "text", text: "do not send this" }] },
    });
    assert.deepEqual(await thread.until("rejected"), {
      kind: "rejected",
      key: "blocked",
      reason: "inferenceBlocked",
    });
    thread.close();
    assert.deepEqual(await p.operator("tree/status"), origin);
  },
);

test(
  "two devices, conflicting saves, restart, history and revocation against the private PandoFS service",
  options,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    await verifyPairedFiles(p);
    const head = await p.operator<Base>("tree/verify");
    assert.ok(head.revision > 1);
    assert.deepEqual(await p.operator("tree/initialize", bootstrap), head);
  },
);

test("recover from R2 alone and refuse a corrupt object or a switched repository", options, async (t) => {
  const p = await privateTree(t);
  const base = await p.operator<Base>("tree/initialize", bootstrap);
  const mac = await pair(p);
  const access =
    (client: typeof mac) =>
    async (action: TreeAction): Promise<TreeResult> => {
      const response = await client.catalog({ kind: "tree", action });
      assert.equal(response.kind, "tree");
      return response.result;
    };
  const bytes = Buffer.alloc(262144, 31);
  const write = {
    kind: "write",
    key: "roundtrip",
    path: "docs/source.bin",
    expected: base.revisionId,
    data: bytes.toString("base64"),
  } as const;
  const saved = await access(mac)(write);
  assert.equal(saved.kind, "saved");
  const head = await p.operator<Base>("tree/verify");
  const before = await p.runtime.getR2Bucket("BUCKET");

  const restored = await privateTree(t);
  const after = await restored.runtime.getR2Bucket("BUCKET");
  const contents = await before.list();
  assert.equal(contents.truncated, false);
  let victim = "";
  for (const item of contents.objects) {
    const object = await before.get(item.key);
    assert.ok(object);
    const data = await object.arrayBuffer();
    if (data.byteLength === bytes.length) victim = item.key;
    await after.put(item.key, data);
  }
  assert.ok(victim);
  assert.deepEqual(await restored.operator("tree/verify"), head);
  const tablet = await pair(restored);
  assert.deepEqual(await access(tablet)(write), saved);
  const read = await access(tablet)({ kind: "read", path: write.path });
  assert.equal(read.kind, "read");
  assert.ok(read.data === write.data);

  await after.put(victim, new Uint8Array([1, 2, 3]));
  await restored.restart();
  assert.equal((await restored.post("tree/verify")).status, 400);
  assert.deepEqual(await access(tablet)({ kind: "read", path: write.path }), unavailable.result);
  assert.deepEqual(await p.operator("tree/verify"), head);
  const foreign = await privateTree(t);
  const bucket = await foreign.runtime.getR2Bucket("BUCKET");
  await bucket.put("foreign", "keep");
  assert.equal((await foreign.post("tree/initialize", bootstrap)).status, 400);
  assert.deepEqual(
    (await bucket.list()).objects.map((o) => o.key),
    ["foreign"],
  );
});

test("the owner can export a stable private copy, and a restart refuses rollback", options, async (t) => {
  const p = await privateTree(t);
  const first = await p.operator<Base>("tree/initialize", bootstrap);
  const original = await p.runtime.getR2Bucket("BUCKET");
  const marker = "pandofs.private";
  const initial = await (await original.get(marker))!.arrayBuffer();
  const mac = await pair(p);
  const content = Buffer.alloc(256 * 1024, 47);
  const write = (id: string, value: Buffer) =>
    mac.catalog({
      kind: "tree",
      action: {
        kind: "write",
        path: "project/task",
        expected: id,
        data: value.toString("base64"),
        key: id.slice(0, 16),
      },
    });
  assert.equal((await write(first.revisionId, content)).kind, "tree");
  const head = await p.operator<Base>("tree/verify");
  assert.equal(head.revision, 2);
  const dir = await realpath(await mkdtemp(join(tmpdir(), "weave-archive-")));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const copy = join(dir, "copy");
  const info = await backup(copy, p.operator);
  assert.equal(info.revisionId, head.revisionId);
  assert.equal(info.objects, (await readdir(copy)).length);
  assert.equal((await stat(copy)).mode & 0o077, 0);
  for (const entry of (await original.list()).objects) {
    const out = join(copy, entry.key);
    assert.equal((await stat(out)).mode & 0o077, 0);
    assert.ok(
      (await readFile(out)).equals(Buffer.from(await (await original.get(entry.key))!.arrayBuffer())),
    );
  }
  await assert.rejects(backup(copy, p.operator));
  assert.equal((await p.post("tree/archive", { cursor: null }, "bad")).status, 404);
  assert.equal(
    (await p.post("tree/archive", { key: "../secret", size: 2, offset: 0, etag: "no" })).status,
    400,
  );
  const reader = process.env.WEAVE_TEST_PRIVATE_READER;
  if (reader) {
    const restore = (name: string, since: string, ...extra: string[]) =>
      spawnSync(
        reader,
        [
          "--private-service",
          "--bucket-copy",
          copy,
          "--tree",
          "working",
          "--restore",
          join(dir, name),
          "--since",
          since,
          ...extra,
        ],
        { encoding: "utf8", timeout: 15000 },
      );
    const latest = restore("latest", head.revisionId);
    assert.equal(latest.status, 0, latest.stderr);
    assert.equal(JSON.parse(latest.stdout).at(-1).revisionId, head.revisionId);
    assert.ok((await readFile(join(dir, "latest/project/task"))).equals(content));
    const earlier = restore("earlier", head.revisionId, "--revision", first.revisionId);
    assert.equal(earlier.status, 0, earlier.stderr);
    assert.deepEqual(await readdir(join(dir, "earlier")), []);
    assert.notEqual(restore("invalid", "f".repeat(64)).status, 0);
  }
  let changed = false;
  const during = join(dir, "interrupted");
  await assert.rejects(
    backup(during, async (method, params) => {
      const result = await p.operator(method, params);
      if (!changed && method === "tree/archive") {
        changed = true;
        await write(head.revisionId, Buffer.from("new version"));
      }
      return result;
    }),
  );
  assert.equal(changed, true);
  assert.ok(!(await readdir(during)).includes(marker));
  const current = await p.operator<Base>("tree/verify");
  assert.equal(current.revision, 3);
  const good = await (await original.get(marker))!.arrayBuffer();
  await original.put(marker, initial);
  await p.restart();
  assert.equal((await p.post("tree/status")).status, 400);
  assert.equal((await p.post("tree/initialize", bootstrap)).status, 400);
  const bucket = await p.runtime.getR2Bucket("BUCKET");
  await bucket.put(marker, good);
  assert.deepEqual(await p.operator("tree/verify"), current);
});
