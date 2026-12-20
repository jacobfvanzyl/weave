import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { archiveKey } from "../cloud/archive.ts";
import { progressOf, watchCopy } from "../cloud/replica/progress.ts";
import { initializeReplica } from "../cloud/replica/transfer.ts";
import { readBlocks, sha, type Range } from "../cloud/replica/store.ts";

const base = { revision: 3, revisionId: sha("revision") };
const file = (path: string) => ({ path, size: 1, id: sha("a"), executable: false });
const directory = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, n) => file(prefix + n));
const block = (r: Range) => ({ ...file(r.path), offset: r.offset, bytes: Buffer.from("a") });

test("Computer reads use bounded verified packs only for an exact published revision", async () => {
  const legacy: number[] = [],
    packed: number[] = [];
  const staged = { operation: "upload", token: "pending" };
  const store = {
    async readPack(input: { base: typeof base; requests: Range[] }) {
      assert.deepEqual(input.base, base);
      assert.ok(input.requests.reduce((sum, r) => sum + Buffer.byteLength(r.path), 0) <= 128 << 10);
      packed.push(input.requests.length);
      return input.requests.map(block);
    },
    async readFiles(input: { requests: Range[]; staged?: typeof staged }) {
      assert.deepEqual(input.staged, staged);
      legacy.push(input.requests.length);
      return input.requests.map(block);
    },
  };
  let accepted = 0;
  async function consume(blocks: unknown[]) {
    accepted += blocks.length;
  }
  await readBlocks(store, { base }, directory(513, "a/"), consume);
  assert.deepEqual(packed, [512, 1]);
  await readBlocks(store, { base, staged }, directory(65, "b/"), consume);
  assert.deepEqual(legacy, [64, 1]);
  await readBlocks(store, { base }, directory(512, "é".repeat(100) + "/" + "x".repeat(78)), consume);
  assert.equal(packed.length, 4);
  assert.equal(accepted, 1090);
  const corrupt = {
    ...store,
    async readPack() {
      return [{ ...block({ path: "sample", id: sha("a"), offset: 0, length: 1 }), bytes: Buffer.from("b") }];
    },
  };
  await assert.rejects(readBlocks(corrupt, { base }, [file("sample")], consume), /digest/);
  await assert.rejects(readBlocks(corrupt, { base }, [file("other")], consume), /range/);
  assert.equal(accepted, 1090);
});

test("copy counters survive a restart and are private to each lease and phase", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  initializeReplica(db);
  const save = watchCopy(db, "own", "capture", 10, 4);
  t.mock.timers.tick(2000);
  save(6, 500);
  initializeReplica(db);
  assert.equal(progressOf(db, "other", "capture"), undefined);
  assert.equal(progressOf(db, "own", "install"), undefined);
  assert.deepEqual(progressOf(db, "own", "capture"), {
    phase: "capture",
    completedBytes: 500,
    totalBytes: null,
    resumedFiles: 4,
    resumedBytes: 0,
    totalFiles: 10,
    completedFiles: 6,
    etaSeconds: 4,
    bytesPerSecond: 250,
  });
});

test("archive reads admit only exact private v3 pack, index and receipt keys", () => {
  for (const kind of ["pack", "index", "receipt"]) {
    const raw = "private-v3-" + kind + "-" + sha("ok");
    assert.ok(archiveKey.safeParse(raw).success);
    for (const key of [
      "folder/" + raw,
      raw + "a",
      raw.slice(0, -1),
      raw.toUpperCase(),
      raw.replace(kind, "unknown"),
    ]) {
      assert.ok(!archiveKey.safeParse(key).success);
    }
  }
});
