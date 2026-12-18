import assert from "node:assert/strict";
import { test } from "node:test";
import { Response } from "miniflare";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { backup, verifyArchive } from "../../scripts/tree-backup.ts";
import type { TreeAction, TreeResult } from "../../../protocol/thread/v2.ts";
import { simulatedAccount } from "./subscription.ts";
import { pair } from "./client.ts";
import { verifyPairedFiles } from "./paired-files.ts";
import { privateTree, bootstrap } from "./private.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 85000 };
const list = { kind: "tree", action: { kind: "list" } } as const;
const unavailable = { kind: "tree", result: { kind: "refused", reason: "unavailable" } };
type Base = { tree: string; revision: number; revisionId: string };

test(
  "a personal file Template limits Pi across a restart and a second device approval",
  options,
  async (t) => {
    const { configure, login, usage } = simulatedAccount();
    const p = await privateTree(t, configure);
    await p.operator("tree/initialize", bootstrap);
    await login(p);
    const mac = await pair(p),
      pad = await pair(p);
    const definition = {
      instructions: "Only edit the named file.",
      provider: "openai",
      modelId: "gpt-6.3-astra",
      tools: ["weave_edit"],
      environment: null,
      compute: null,
      requests: 1,
      tokens: 2048,
    };
    const published = await mac.catalog({
      kind: "publishTemplate",
      key: "add",
      name: "edit",
      base: 0,
      definition,
    });
    assert.equal(published.kind, "template");
    const created = await mac.catalog({ kind: "create", key: "new", template: published.version.id });
    assert.equal(created.kind, "created");
    const first = await mac.thread(created.threadId);
    usage.reply = () => ({
      call_id: "only",
      name: "weave_edit",
      arguments: JSON.stringify({ path: "hello.txt", text: "Hi" }),
    });
    await first.submit("one", "Make one change");
    const wait = await first.until("state", (s) => !!s.pending);
    first.close();
    assert.equal((await p.operator<Base>("tree/status")).revision, 1);
    await p.restart();
    const other = await pad.thread(created.threadId);
    assert.equal(other.initial.pending, wait.pending);
    other.send({
      kind: "command",
      generation: other.generation,
      key: "approval",
      turnId: "one",
      action: { kind: "answer", requestId: wait.pending!, answer: { kind: "decision", allow: true } },
    });
    await other.until("entry", (e) => e.item.kind === "turnEnded");
    other.close();
    assert.equal((await p.operator<Base>("tree/verify")).revision, 2);
    assert.equal(usage.requests.length, 1);
    const sent = usage.requests[0];
    assert.deepEqual(
      sent.input.flatMap((i) => i.tools?.map((tool) => tool.name) ?? []),
      ["weave_edit"],
    );
    assert.equal(sent.tools?.length ?? 0, 0);
    assert.deepEqual(usage.rejected, []);
  },
);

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

test(
  "owner verification pages through immutable objects and refuses stale or incomplete history",
  options,
  async (t) => {
    const p = await privateTree(t);
    const initial = await p.operator<Base>("tree/initialize", bootstrap);
    const mac = await pair(p);
    const write = async (expected: string, key: string, data: string) => {
      const response = await mac.catalog({
        kind: "tree",
        action: { kind: "write", path: "file", key, expected, data: Buffer.from(data).toString("base64") },
      });
      assert.ok(response.kind === "tree" && response.result.kind === "saved");
      return response.result.revision;
    };
    const old = await write(initial.revisionId, "old", "first");
    const latest = await write(old, "now", "");
    const original = await p.operator<Base>("tree/status");
    assert.equal(latest, original.revisionId);
    assert.deepEqual(await verifyArchive(p.operator), original);
    let damaged = false;
    await assert.rejects(
      verifyArchive(async (method, params) => {
        assert.ok(method === "tree/status" || method === "tree/archive");
        const value = await p.operator(method, params);
        if (
          params &&
          "key" in params &&
          String(params.key).startsWith("private-v1-blob-") &&
          "size" in params &&
          params.size === 5
        ) {
          damaged = true;
          return { data: Buffer.from("other").toString("base64") };
        }
        return value;
      }),
    );
    assert.equal(damaged, true);
    let advanced = false;
    await assert.rejects(
      verifyArchive(async (method, params) => {
        const value = await p.operator(method, params);
        if (method === "tree/archive" && params && "key" in params && !advanced) {
          advanced = true;
          await write(latest, "later", "raced");
        }
        return value;
      }),
    );
    assert.equal(advanced, true);
    const head = await p.operator<Base>("tree/status");
    assert.equal(head.revision, original.revision + 1);
    for (const invalid of [
      { cursor: null, entries: [] },
      { cursor: "repeat", entries: [] },
      { cursor: null, entries: Array(2).fill({ key: "pandofs.private", size: 30, etag: "fake" }) },
    ]) {
      await assert.rejects(verifyArchive(async (method) => (method === "tree/status" ? head : invalid)));
    }
  },
);

test(
  "a paired reader can jump beyond 4096 siblings at the original revision while another device edits",
  options,
  async (t) => {
    const p = await privateTree(t);
    const { revision, revisionId } = await p.operator<Base>("tree/initialize", bootstrap);
    const base = { revision, revisionId },
      operation = "import-" + "c".repeat(64);
    let previous: string | null = null;
    for (let i = 0; i < 33; i++) {
      const changes = Array.from({ length: 128 }, (_, j) => ({
        kind: "put",
        executable: false,
        data: "eA==",
        path: "docs/" + String(i * 128 + j).padStart(5, "0"),
      }));
      const page: { token: string } = await p.operator<{ token: string }>("tree/import", {
        kind: "stage",
        operation,
        base,
        previous,
        changes,
      });
      previous = page.token;
    }
    await p.operator("tree/import", { kind: "publish", operation, base, token: previous });
    await p.restart();
    const a = await pair(p),
      b = await pair(p);
    const first = await a.catalog({ kind: "tree", action: { kind: "list", path: "docs" } });
    assert.ok(first.kind === "tree" && first.result.kind === "list");
    assert.equal(first.result.next, 128);
    const at = first.result.revision;
    const edited = await b.catalog({
      kind: "tree",
      action: { kind: "remove", path: "docs/00000", key: "delete", expected: at },
    });
    assert.ok(edited.kind === "tree" && edited.result.kind === "saved");
    const last = await a.catalog({
      kind: "tree",
      action: { kind: "list", path: "docs", revision: at, offset: 4096 },
    });
    assert.ok(last.kind === "tree" && last.result.kind === "list");
    assert.equal(last.result.next, null);
    assert.equal(last.result.items.length, 128);
    assert.equal(last.result.items[0].path, "docs/04096");
    assert.equal(last.result.items.at(-1)?.path, "docs/04223");
    const latest = await a.catalog({
      kind: "tree",
      action: { kind: "list", path: "docs", revision: edited.result.revision, offset: 4096 },
    });
    assert.ok(latest.kind === "tree" && latest.result.kind === "list");
    assert.equal(latest.result.items[0].path, "docs/04097");
    assert.equal(latest.result.items.length, 127);
  },
);

test(
  "a paused import page leaves the published revision readable and a device save wins",
  options,
  async (t) => {
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Hold the first immutable blob PUT inside the real Tree until a signed
    // client has read and saved. Only the test bucket receives this wrapper.
    const p = await privateTree(t, (cfg, dev) => {
      const modules = cfg.manifest!.modules;
      modules["production.mjs"] = modules["pilot.mjs"];
      modules["pilot.mjs"] = {
        type: "esm",
        contents: `
        import { Tree as ProductionTree } from "./production.mjs";
        export { default, Authority, Compute, Dispatcher, ModelGrant } from "./production.mjs";
        export class Tree extends ProductionTree {
          constructor(ctx, env) {
            const bucket = env.BUCKET;
            let waiting = true;
            super(ctx, {...env, BUCKET: {
              get: bucket.get.bind(bucket),
              list: bucket.list.bind(bucket),
              async put(key, ...args) {
                if (waiting && key.startsWith("private-v1-blob-")) {
                  waiting = false;
                  await fetch("https://delay.invalid/blob");
                }
                return bucket.put(key, ...args);
              },
            }});
          }
        }
      `,
      };
      dev.outboundService = {
        type: "fetcher",
        async handler(req) {
          assert.equal(req.url, "https://delay.invalid/blob");
          paused.resolve();
          await release.promise;
          return new Response(null, { status: 204 });
        },
      };
    });
    const { revision, revisionId } = await p.operator<Base>("tree/initialize", bootstrap);
    const device = await pair(p);
    const base = { revision, revisionId };
    const operation = "import-" + "a".repeat(64);
    const upload = p.operator<{ token: string }>("tree/import", {
      kind: "stage",
      base,
      operation,
      previous: null,
      changes: [{ kind: "put", path: "bulk", data: "eA==", executable: false }],
    });
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      release.resolve();
    }, 8000);
    try {
      await Promise.race([paused.promise, upload.then(() => assert.fail("missing upload barrier"))]);
      const read = await device.catalog(list);
      assert.ok(read.kind === "tree" && read.result.kind === "list");
      assert.equal(read.result.revision, revisionId);
      assert.deepEqual(read.result.items, []);
      const save = await device.catalog({
        kind: "tree",
        action: { kind: "write", key: "edit", path: "live", data: "eQ==", expected: revisionId },
      });
      assert.ok(save.kind === "tree" && save.result.kind === "saved");
      assert.ok(!timedOut, "client waited behind upload");
    } finally {
      clearTimeout(deadline);
      release.resolve();
    }
    const { token } = await upload;
    assert.deepEqual(await p.operator("tree/import", { kind: "publish", base, operation, token }), {
      kind: "conflict",
    });
    const current = await device.catalog(list);
    assert.ok(current.kind === "tree" && current.result.kind === "list");
    assert.deepEqual(
      current.result.items.map((f) => f.path),
      ["live"],
    );
  },
);
