import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, Transform } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { DirectoryPipe } from "../engine/docker/pipe.ts";

const ref = "a".repeat(64);
const yes = () => true;
async function* input(value: Buffer) {
  yield value;
}

test("one directory pipe carries independent binary exchanges across split headers and windows", async (t) => {
  const requests = new Transform({
    transform(chunk, _, done) {
      this.push(chunk.subarray(0, 2));
      done(null, chunk.subarray(2));
    },
  });
  const replies = new PassThrough();
  const client = new DirectoryPipe(replies, requests);
  let started = 0;
  const server = new DirectoryPipe(requests, replies, async function* (pair, bytes) {
    started++;
    assert.equal(pair, ref);
    yield* bytes;
  });
  t.after(() => client.close());
  for (const bytes of [Buffer.alloc(3 << 20, 255), Buffer.from([0, 1, 0]), Buffer.alloc(0)]) {
    assert.deepEqual(await buffer(client.request(ref, input(bytes), yes)), bytes);
  }
  assert.equal(started, 3);
  const closed = once(server, "close");
  client.close();
  await closed;
});

test("a truncated reply fails the outstanding operation without replay", async (t) => {
  const requests = new PassThrough();
  const replies = new PassThrough();
  const client = new DirectoryPipe(replies, requests);
  t.after(() => client.close());
  let started = 0;
  new DirectoryPipe(requests, replies, async function* (_, bytes) {
    started++;
    await buffer(bytes);
    yield Buffer.from("partial");
    replies.end(Buffer.from([0, 0]));
  });
  await assert.rejects(buffer(client.request(ref, input(Buffer.from("once")), yes)));
  await assert.rejects(buffer(client.request(ref, input(Buffer.from("again")), yes)));
  assert.equal(started, 1);
});

test("invalid framing and revoked grants cannot complete a request", async () => {
  for (const length of [0, 36, 0xffffffff]) {
    const input = new PassThrough();
    const client = new DirectoryPipe(input, new PassThrough());
    const closed = once(client, "close");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    input.write(header);
    await closed;
    assert.equal(client.readyState, 3);
  }
  const requests = new PassThrough();
  const replies = new PassThrough();
  const client = new DirectoryPipe(replies, requests);
  let valid = true;
  new DirectoryPipe(requests, replies, async function* (_, bytes) {
    await buffer(bytes);
    valid = false;
    yield Buffer.from("forbidden");
  });
  await assert.rejects(buffer(client.request(ref, input(Buffer.from("start")), () => valid)));
  client.close();
});
