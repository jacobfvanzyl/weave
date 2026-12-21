import assert from "node:assert/strict";
import { test } from "node:test";
import { Response } from "miniflare";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { backup, verifyArchive, flushArchive } from "../../scripts/tree-backup.ts";
import type { TreeAction, TreeResult } from "../../../protocol/thread/v2.ts";
import { simulatedAccount } from "./subscription.ts";
import { pair } from "./client.ts";
import { verifyPairedFiles } from "./paired-files.ts";
import { privateTree, bootstrap } from "./private.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 85000 };
const list = { kind: "tree", action: { kind: "list" } } as const;
const unavailable = { kind: "tree", result: { kind: "refused", reason: "unavailable" } };
type Base = { tree: string; revision: number; revisionId: string };

test("an owner flush pins the requested revision while a full drain refuses concurrent changes", async () => {
  const pinned = { revision: 2, revisionId: "a".repeat(64) };
  const later = { revision: 3, revisionId: "b".repeat(64) };
  const tree = "working";
  const target = { tree, ...pinned };
  const result = {
    tree,
    head: later,
    archived: pinned,
    pendingBytes: 192,
    pendingObjects: 1,
    nextAt: 0,
    error: null,
    complete: true,
  };
  let calls = 0;
  assert.deepEqual(
    await flushArchive(async (method, params) => {
      if (method === "tree/status") return target;
      assert.equal(method, "tree/flush");
      assert.deepEqual(params, { through: pinned });
      return ++calls === 1 ? { ...result, archived: null, complete: false } : result;
    }),
    target,
  );
  assert.equal(calls, 2);
  await assert.rejects(
    flushArchive(async (method) => (method === "tree/status" ? target : result), true),
    /changed during flush/,
  );
  await assert.rejects(
    flushArchive(async (method) =>
      method === "tree/status"
        ? target
        : { ...result, archived: { ...pinned, revisionId: later.revisionId } },
    ),
    /did not reach/,
  );
  await assert.rejects(
    flushArchive(async (method) =>
      method === "tree/status" ? target : { ...result, complete: false, error: "corrupt" },
    ),
    /needs attention/,
  );
});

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
  assert.deepEqual(await flushArchive(p.operator), head);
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
  await assert.rejects(verifyArchive(restored.operator));
  // The independently verified live copy survives archive corruption.
  assert.deepEqual(await access(tablet)({ kind: "read", path: write.path }), read);
  const cold = await privateTree(t);
  const damaged = await cold.runtime.getR2Bucket("BUCKET");
  const old = await restored.runtime.getR2Bucket("BUCKET");
  for (const item of contents.objects) await damaged.put(item.key, (await old.get(item.key))!.body);
  assert.equal((await cold.post("tree/verify")).status, 400);
  assert.deepEqual(await access(await pair(cold))({ kind: "read", path: write.path }), unavailable.result);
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

test("adoption checks the original independent pin before serving a bucket history", options, async (t) => {
  const source = await privateTree(t);
  const first = await source.operator<Base>("tree/initialize", bootstrap);
  const device = await pair(source);
  const result = await device.catalog({
    kind: "tree",
    action: { kind: "write", key: "verified", path: "warm", data: "b2s=", expected: first.revisionId },
  });
  assert.ok(result.kind === "tree" && result.result.kind === "saved");
  const current = await flushArchive(source.operator, true);
  const bucket = await source.runtime.getR2Bucket("BUCKET");
  const list = await bucket.list();
  assert.equal(list.truncated, false);
  let gets = 0;
  const adopt = async (revisionId: string) => {
    const next = await privateTree(t, (cfg, dev) => {
      const modules = cfg.manifest!.modules;
      modules["production.mjs"] = modules["pilot.mjs"];
      modules["pilot.mjs"] = {
        type: "esm",
        contents: `
        import { Tree as ProductionTree } from "./production.mjs";
        export { default, Authority, Compute, Dispatcher, ModelGrant } from "./production.mjs";
        export class Tree extends ProductionTree {
          constructor(ctx,env) {
            const b=env.BUCKET;
            super(ctx,{...env,BUCKET:{
              get:async (...args)=>{await fetch("https://archive.invalid/get"); return b.get(...args);},
              list:b.list.bind(b),put:b.put.bind(b)
            }});
            ctx.blockConcurrencyWhile(async()=>{
              if(!(await ctx.storage.get("last-confirmed")))
                await ctx.storage.put("last-confirmed",${JSON.stringify({ revision: current.revision, revisionId })});
            });
          }
        }
      `,
      };
      dev.outboundService = {
        type: "fetcher",
        handler(req) {
          assert.equal(req.url, "https://archive.invalid/get");
          gets++;
          return new Response(null, { status: 204 });
        },
      };
    });
    const copy = await next.runtime.getR2Bucket("BUCKET");
    for (const item of list.objects) await copy.put(item.key, (await bucket.get(item.key))!.body);
    return next;
  };
  const rejected = await adopt(first.revisionId);
  assert.equal((await rejected.post("tree/status")).status, 400);
  assert.equal((await rejected.post("tree/initialize", bootstrap)).status, 400);
  const valid = await adopt(current.revisionId);
  assert.deepEqual(await valid.operator("tree/status"), current);
  const paired = await pair(valid);
  const read = async () => {
    const response = await fetch(valid.origin + "/tree/file", {
      headers: paired.downloadHeaders("warm"),
      redirect: "error",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");
  };
  await read();
  const cold = gets;
  assert.ok(cold > 0);
  await read();
  await valid.restart();
  await read();
  assert.equal(gets, cold, "a warm live read must not fetch R2 objects, even after eviction");
});

test("the owner can export a stable private copy, and a restart refuses rollback", options, async (t) => {
  const p = await privateTree(t);
  const first = await p.operator<Base>("tree/initialize", bootstrap);
  await flushArchive(p.operator, true);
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
  await flushArchive(p.operator, true);
  const good = await (await original.get(marker))!.arrayBuffer();
  await original.put(marker, initial);
  await p.restart();
  assert.deepEqual(await p.operator("tree/status"), current);
  await assert.rejects(flushArchive(p.operator, true), /conflict/);
  assert.equal((await p.post("tree/archive", { cursor: null })).status, 400);
  assert.deepEqual(await p.operator("tree/status"), current);
  const bucket = await p.runtime.getR2Bucket("BUCKET");
  await bucket.put(marker, good);
  assert.deepEqual(await verifyArchive(p.operator), current);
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
        assert.ok(method === "tree/status" || method === "tree/flush" || method === "tree/archive");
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
      await assert.rejects(
        verifyArchive(async (method, data) =>
          method === "tree/archive" ? invalid : p.operator(method, data),
        ),
      );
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

test("a paused archive keeps a staged import invisible and lets a device save win", options, async (t) => {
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
  const { token } = await p.operator<{ token: string }>("tree/import", {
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
    await Promise.race([paused.promise, release.promise]);
    assert.ok(!timedOut, "the archive alarm did not reach the held blob");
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
  assert.deepEqual(await p.operator("tree/import", { kind: "publish", base, operation, token }), {
    kind: "conflict",
  });
  const current = await device.catalog(list);
  assert.ok(current.kind === "tree" && current.result.kind === "list");
  assert.deepEqual(
    current.result.items.map((f) => f.path),
    ["live"],
  );
});

test(
  "live edits survive eviction during an R2 outage and the alarm catches up without a client",
  options,
  async (t) => {
    let offline = true,
      attempts = 0;
    const p = await privateTree(t, (cfg, dev) => {
      const modules = cfg.manifest!.modules;
      modules["production.mjs"] = modules["pilot.mjs"];
      modules["pilot.mjs"] = {
        type: "esm",
        contents: `
      import { Tree as ProductionTree } from "./production.mjs";
      export { default, Authority, Compute, Dispatcher, ModelGrant } from "./production.mjs";
      export class Tree extends ProductionTree {
        constructor(ctx,env) {
          const bucket=env.BUCKET;
          super(ctx,{...env,BUCKET:{
            list:bucket.list.bind(bucket),
            get:bucket.get.bind(bucket),
            async put(k,...args){
              if(!(await fetch("https://archive.invalid/control")).ok) throw Error("archive down");
              return bucket.put(k,...args);
            }
          }});
        }
      }
    `,
      };
      dev.outboundService = {
        type: "fetcher",
        handler(req) {
          assert.equal(req.url, "https://archive.invalid/control");
          attempts++;
          return new Response(null, { status: offline ? 503 : 204 });
        },
      };
    });
    const first = await p.operator<Base>("tree/initialize", bootstrap);
    const mac = await pair(p);
    const other = await pair(p);
    const commit = async (expected: string, key: string) => {
      const r = await mac.catalog({
        kind: "tree",
        action: { kind: "write", key, path: "item", expected, data: btoa(key) },
      });
      assert.ok(r.kind === "tree" && r.result.kind === "saved");
      return r.result.revision;
    };
    const second = await commit(first.revisionId, "before");
    const status = () =>
      p.operator<{
        head: Base;
        archived: Base | null;
        pendingBytes: number;
        pendingObjects: number;
        error: string | null;
      }>("tree/archive-status");
    const through = { revision: 2, revisionId: second };
    assert.equal((await p.post("tree/flush", { through }, "other")).status, 404);
    assert.equal((await p.post("tree/flush", { through, force: true })).status, 400);
    assert.equal((await p.post("tree/flush", { through: { ...through, revision: -1 } })).status, 400);
    const pending = await p.operator<{ complete: boolean; error: string }>("tree/flush", { through });
    assert.equal(pending.complete, false);
    assert.equal(pending.error, "unavailable");
    assert.ok(attempts > 0);
    assert.equal((await status()).archived, null);
    assert.equal((await p.post("tree/archive", { cursor: null })).status, 400);
    const third = await commit(second, "during");
    await p.restart();
    const live = await status();
    assert.equal(live.head.revisionId, third);
    assert.equal(live.error, "unavailable");
    assert.ok(live.pendingObjects > 0 && live.pendingBytes > 0);
    const read = await other.catalog({ kind: "tree", action: { kind: "read", path: "item" } });
    assert.ok(read.kind === "tree" && read.result.kind === "read" && read.result.data === btoa("during"));
    const old = await other.catalog({
      kind: "tree",
      action: { kind: "read", revision: second, path: "item" },
    });
    assert.ok(old.kind === "tree" && old.result.kind === "read" && old.result.data === btoa("before"));
    assert.equal(
      (
        await mac.catalog({
          kind: "tree",
          action: { kind: "write", expected: second, key: "stale", path: "item", data: "ZQ==" },
        })
      ).kind,
      "tree",
    );
    assert.equal((await status()).head.revisionId, third);
    offline = false;
    const end = Date.now() + 30000;
    while ((await status()).pendingObjects && Date.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 250));
    const recovered = await status();
    assert.equal(recovered.error, null);
    assert.equal(recovered.pendingObjects, 0);
    assert.equal(recovered.pendingBytes, 0);
    assert.equal(recovered.archived?.revisionId, third);
    // A completed alarm can leave a watchdog. A new foreground edit must
    // bring that wakeup forward, without relying on another opening or flush.
    const fourth = await commit(third, "after");
    const again = Date.now() + 12000;
    while ((await status()).pendingObjects && Date.now() < again)
      await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await status()).archived?.revisionId, fourth);
    assert.equal((await p.operator<{ complete: boolean }>("tree/flush", { through })).complete, true);
    const wrong = { ...through, revisionId: first.revisionId };
    const refused = await p.operator<{ complete: boolean; error: string }>("tree/flush", { through: wrong });
    assert.equal(refused.complete, false);
    assert.equal(refused.error, "conflict");
    assert.equal((await status()).error, null);
    assert.equal((await verifyArchive(p.operator)).revisionId, fourth);
  },
);
