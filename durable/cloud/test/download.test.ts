import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { importTree } from "../../scripts/tree-import.ts";
import { flushArchive, verifyArchive } from "../../scripts/tree-backup.ts";
import { readBlocks, sha, type Store } from "../replica/store.ts";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 90_000 };
const path = "café + % #🪴.bin";
async function fixture(t: TestContext, size = (9 << 20) + 107) {
  const p = await privateTree(t);
  await p.operator("tree/initialize", bootstrap);
  const dir = await mkdtemp(join(tmpdir(), "weave-download-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const root = join(dir, "tree"),
    receipts = join(dir, "receipts");
  await mkdir(root);
  const bytes = randomBytes(size);
  await writeFile(join(root, path), bytes);
  await writeFile(join(root, "empty"), "");
  const plan = await importTree(root, undefined, receipts, p.operator);
  assert.ok("approval" in plan && plan.approval);
  await importTree(root, plan.approval, receipts, p.operator);
  const { revisionId: revision } = await p.operator<{ revisionId: string }>("tree/status");
  const mac = await pair(p);
  const get = (headers: Headers, suffix = "") =>
    fetch(p.origin + "/tree/file" + suffix, { headers, redirect: "error" });
  return { p, mac, get, revision, bytes, id: sha(bytes) };
}

test("one signed binary stream and a pinned range survive an edit and restart", options, async (t) => {
  const { p, mac, get, revision, bytes, id } = await fixture(t);
  const features = await mac.catalog({ kind: "features" });
  assert.ok(features.kind === "features" && features.features.includes("workingTreeDownloadV1"));
  const proof = mac.downloadHeaders(path);
  const file = await get(proof);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("Content-Type"), "application/octet-stream");
  assert.equal(file.headers.get("Content-Length"), String(bytes.length));
  assert.equal(file.headers.get("X-Weave-Revision"), revision);
  assert.equal(file.headers.get("ETag"), '"' + id + '"');
  assert.match(file.headers.get("Cache-Control") ?? "", /no-store/);
  assert.equal(sha(new Uint8Array(await file.arrayBuffer())), id);
  const empty = await get(mac.downloadHeaders("empty", revision));
  assert.equal(empty.status, 200);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);

  const tablet = await pair(p);
  const saved = await tablet.catalog({
    kind: "tree",
    action: {
      kind: "write",
      key: "replace",
      path,
      expected: revision,
      data: Buffer.from("new").toString("base64"),
    },
  });
  assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
  await p.restart();
  assert.equal((await get(proof)).status, 403);
  const offset = (4 << 20) - 19;
  const resumed = await get(mac.downloadHeaders(path, revision, { offset, id }));
  assert.equal(resumed.status, 206);
  assert.equal(
    resumed.headers.get("Content-Range"),
    "bytes " + offset + "-" + (bytes.length - 1) + "/" + bytes.length,
  );
  assert.equal(resumed.headers.get("Content-Length"), String(bytes.length - offset));
  assert.ok(Buffer.from(await resumed.arrayBuffer()).equals(bytes.subarray(offset)));
  assert.equal(await (await get(mac.downloadHeaders(path))).text(), "new");
  assert.equal(
    (await get(mac.downloadHeaders(path, revision, { offset: 20, id: "a".repeat(64) }))).status,
    412,
  );
  for (const n of [bytes.length, bytes.length + 1])
    assert.equal((await get(mac.downloadHeaders(path, revision, { offset: n, id }))).status, 416);
});

test("a missing empty blob cannot look like a successful empty response", options, async (t) => {
  const { p, mac, get, revision } = await fixture(t, 3);
  assert.equal((await flushArchive(p.operator, true)).revisionId, revision);
  const bucket = await p.runtime.getR2Bucket("BUCKET");
  const key = "private-v1-blob-" + sha("");
  assert.ok(await bucket.head(key));
  await bucket.delete(key);
  // Losing the archive copy cannot invalidate a verified live file. The
  // independent audit and a cold reader must both detect the missing blob.
  await assert.rejects(verifyArchive(p.operator));
  const warm = await get(mac.downloadHeaders("empty", revision));
  assert.equal(warm.status, 200);
  assert.equal((await warm.arrayBuffer()).byteLength, 0);

  const cold = await privateTree(t);
  const copy = await cold.runtime.getR2Bucket("BUCKET");
  const page = await bucket.list();
  assert.equal(page.truncated, false);
  for (const item of page.objects) await copy.put(item.key, (await bucket.get(item.key))!.body);
  const other = await pair(cold);
  const read = (file: string) =>
    fetch(cold.origin + "/tree/file", { headers: other.downloadHeaders(file, revision), redirect: "error" });
  const intact = await read(path);
  assert.equal(intact.status, 200);
  assert.equal((await intact.arrayBuffer()).byteLength, 3);
  assert.equal((await read("empty")).status, 503);
});

test("download proofs are scoped, single use, short lived and revocable", options, async (t) => {
  const { p, get, mac, revision, id } = await fixture(t, 70);
  assert.equal((await get(new Headers())).status, 404);
  const headers = mac.downloadHeaders(path, revision);
  assert.equal((await get(headers, "?file")).status, 404);
  const origin = new Headers(headers);
  origin.set("Origin", "https://example.org");
  assert.equal((await get(origin)).status, 404);
  for (const name of [".env", ".git/config", "nested/../empty", "node_modules/run", "/etc/passwd"])
    assert.equal((await get(mac.downloadHeaders(name, revision))).status, 403);
  for (const delta of [-120000, 120000])
    assert.equal((await get(mac.downloadHeaders(path, revision, undefined, Date.now() + delta))).status, 403);
  for (const [key, value] of [
    ["X-Weave-Path", Buffer.from("empty").toString("base64url")],
    ["X-Weave-Revision", "a".repeat(64)],
    ["Range", "bytes=2-"],
    ["If-Match", '"' + "a".repeat(64) + '"'],
  ]) {
    const changed = mac.downloadHeaders(path, revision, { offset: 1, id });
    changed.set(key, value);
    assert.equal((await get(changed)).status, 403);
  }
  const requests = await Promise.all([get(headers), get(headers)]);
  assert.deepEqual(requests.map((r) => r.status).sort(), [200, 403]);
  await Promise.all(requests.map((r) => r.arrayBuffer()));
  const revoked = mac.downloadHeaders(path, revision);
  await p.operator("devices/revoke", { deviceId: mac.device.id });
  assert.equal((await get(revoked)).status, 403);
  assert.equal((await get(mac.downloadHeaders(path, revision, { offset: 1, id }))).status, 403);
});

test(
  "an interrupted or revoked response cannot silently succeed, or strand the next stream",
  options,
  async (t) => {
    const { p, get, mac, revision, bytes, id } = await fixture(t, (35 << 20) + 3);
    const tablet = await pair(p);
    const response = await get(mac.downloadHeaders(path, revision));
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const prefix = await reader.read();
    assert.ok(prefix.value && !prefix.done);
    assert.ok(bytes.subarray(0, prefix.value.length).equals(prefix.value));
    await p.operator("devices/revoke", { deviceId: mac.device.id });
    await assert.rejects(async () => {
      while (!(await reader.read()).done) {
        /* drain */
      }
    });
    const next = await get(tablet.downloadHeaders(path, revision));
    assert.equal(next.status, 200);
    await next.body!.cancel();
    const after = await get(tablet.downloadHeaders(path, revision));
    assert.equal(after.status, 200);
    assert.equal(sha(new Uint8Array(await after.arrayBuffer())), id);
  },
);

test("Computer downloads keep exact resume boundaries independent of network frames", async () => {
  const base = { revision: 4, revisionId: sha("4") };
  const block = 4 << 20;
  const bytes = randomBytes(2 * block + 99);
  const file = { path, id: sha(bytes), size: bytes.length, executable: true };
  let invalid = "";
  let opens = 0;
  let accepted = 0;
  const store: Pick<Store, "openFile" | "readFiles"> = {
    readFiles: async () => {
      throw Error("unexpected paged read");
    },
    openFile: async (input) => {
      opens++;
      assert.equal(input.revision, base.revisionId);
      const { offset } = input;
      const payload = Buffer.from(bytes.subarray(offset, invalid === "short" ? -1 : undefined));
      if (invalid === "digest") payload[0] ^= 1;
      const body = new ReadableStream({
        type: "bytes",
        start(c) {
          c.enqueue(new Uint8Array(payload.subarray(0, 12)));
          c.enqueue(new Uint8Array(payload.subarray(12)));
          if (invalid === "extra") c.enqueue(new Uint8Array([1]));
          c.close();
        },
      });
      return {
        ...file,
        offset,
        length: file.size - offset,
        body,
        base,
        revision: invalid === "revision" ? sha("5") : base.revisionId,
      };
    },
  };
  const run = async (start: number) => {
    accepted = 0;
    let cursor = start;
    await readBlocks(
      store,
      { base },
      [file],
      async ([part]) => {
        assert.equal(part.offset, cursor);
        assert.equal(part.bytes.length, Math.min(block, bytes.length - cursor));
        cursor += part.bytes.length;
        accepted += part.bytes.length;
      },
      start,
    );
    assert.equal(cursor, bytes.length);
  };
  await run(0);
  await run(block);
  assert.equal(opens, 2);
  for (invalid of ["short", "extra", "digest", "revision"]) {
    await assert.rejects(run(0), (e) => e instanceof Error && !(e instanceof assert.AssertionError));
    assert.equal(accepted, invalid === "revision" ? 0 : 2 * block);
  }
});
