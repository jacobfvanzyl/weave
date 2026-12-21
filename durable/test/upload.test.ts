import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { sha } from "../cloud/replica/store.ts";
import { BadPage } from "../cloud/replica/wire.ts";
import { receive } from "../cloud/upload.ts";
import type { Lease } from "../cloud/upload-lease.ts";

const base = { revision: 1, revisionId: sha("empty") };
const operation = "sync-" + sha("transfer");
const project = "p-" + "a".repeat(20);
const lease: Lease = {
  kind: "lease",
  owner: "personal",
  version: 1,
  expires: 2000,
  grantExpires: 3000,
  request: sha("test"),
  base,
  operation,
  project,
  run: true,
};
function page(payload: Uint8Array, codec: "raw" | "zlib" = "raw", size = payload.length) {
  const change = { kind: "put", path: "hello", size, executable: false, id: sha(payload) };
  const request = { kind: "pack", base, operation, index: 0, changes: [change] };
  const meta = Buffer.from(JSON.stringify({ codec, page: { project, request } }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(meta.length);
  return Buffer.concat([length, meta, payload]);
}

function read(input: Buffer, size = input.length) {
  // No dependency on TCP chunk boundaries, including the length prefix.
  const stream = new ReadableStream<Uint8Array>({
    start(out) {
      out.enqueue(input.subarray(0, 1));
      out.enqueue(input.subarray(1, 37));
      out.enqueue(input.subarray(37));
      out.close();
    },
  });
  return receive(stream, size, lease);
}

test("upload framing bounds the declared and received bytes and header before storage", async () => {
  const bytes = Buffer.from([0, 10, 255, 0]);
  const frame = page(bytes);
  const { action, body } = await read(frame);
  assert.equal(action.kind, "pack");
  assert.deepEqual(Buffer.from(body), bytes);
  for (const length of [0, 4, frame.length - 1, frame.length + 1, (6 << 20) + 5, Number.NaN]) {
    await assert.rejects(read(frame, length), BadPage);
  }
  const invalid = Buffer.from(frame);
  invalid.writeUInt32BE((2 << 20) + 1);
  await assert.rejects(read(invalid), BadPage);
  invalid.writeUInt32BE(frame.length - 3);
  await assert.rejects(read(invalid), BadPage);
  invalid.writeUInt32BE(1);
  invalid[4] = 0xff;
  await assert.rejects(read(invalid), BadPage);
});

test("compressed uploads reject truncated, trailing and over-expanded payloads", async () => {
  const compressed = deflateSync(Buffer.alloc(4 << 20, 8));
  const raw = await read(page(compressed, "zlib", 4 << 20));
  assert.equal(raw.body.length, 4 << 20);
  for (const bytes of [
    compressed.subarray(0, compressed.length - 1),
    Buffer.concat([compressed, Buffer.from([0])]),
    deflateSync(Buffer.alloc((4 << 20) + 1)),
    Buffer.from("invalid"),
  ]) {
    await assert.rejects(read(page(bytes, "zlib")), BadPage);
  }
});
