import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, Transform } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { SandboxPipe } from "../engine/docker/pipe.ts";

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
  const client = new SandboxPipe(replies, requests);
  let started = 0;
  const server = new SandboxPipe(requests, replies, async function* (pair, bytes) {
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
  const client = new SandboxPipe(replies, requests);
  t.after(() => client.close());
  let started = 0;
  new SandboxPipe(requests, replies, async function* (_, bytes) {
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
    const client = new SandboxPipe(input, new PassThrough());
    const closed = once(client, "close");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    input.write(header);
    await closed;
    assert.equal(client.readyState, 3);
  }
  const requests = new PassThrough();
  const replies = new PassThrough();
  const client = new SandboxPipe(replies, requests);
  let valid = true;
  new SandboxPipe(requests, replies, async function* (_, bytes) {
    await buffer(bytes);
    valid = false;
    yield Buffer.from("forbidden");
  });
  await assert.rejects(buffer(client.request(ref, input(Buffer.from("start")), () => valid)));
  client.close();
});

test("directory bytes cannot invoke control, and a stalled transfer does not block polling", async (t) => {
  const requests = new PassThrough();
  const replies = new PassThrough();
  const client = new SandboxPipe(replies, requests);
  t.after(() => client.close());
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const calls: string[] = [];
  new SandboxPipe(
    requests,
    replies,
    async function* (_, bytes) {
      waiting.resolve();
      await resume.promise;
      yield* bytes;
    },
    async (request) => {
      const { action } = JSON.parse(request.toString());
      calls.push(action);
      return Buffer.from(action);
    },
  );
  const data = Buffer.from(JSON.stringify({ action: "start", script: "x".repeat(2 << 20) }));
  const echo = buffer(client.request("0".repeat(64), input(data), yes));
  await waiting.promise;
  assert.deepEqual(
    await Promise.all([
      client.call({ action: "read" }),
      client.call({ action: "control", data: data.toString() }),
    ]),
    ["read", "control"],
  );
  resume.resolve();
  assert.deepEqual(await echo, data);
  assert.deepEqual(calls, ["read", "control"]);
});

test("disconnect before command EOF never invokes the launcher", async () => {
  const requests = new Transform({
    transform(chunk, _, done) {
      // Drop the final packet after a complete and parseable JSON body.
      if (chunk[4] === 4) this.push(null);
      else this.push(chunk);
      done();
    },
  });
  const replies = new PassThrough();
  const client = new SandboxPipe(replies, requests);
  let launches = 0;
  new SandboxPipe(requests, replies, undefined, async () => {
    launches++;
    return Buffer.alloc(0);
  });
  await assert.rejects(client.call({ action: "start" }));
  assert.equal(launches, 0);
});

test("lost launch and terminal replies fail once without resending", async () => {
  for (const action of ["start", "control"]) {
    const requests = new PassThrough();
    const replies = new PassThrough();
    const client = new SandboxPipe(replies, requests);
    let calls = 0;
    new SandboxPipe(requests, replies, undefined, async () => {
      calls++;
      replies.end();
      return Buffer.from("ok");
    });
    await assert.rejects(client.call({ action, control: { kind: "write" } }));
    assert.equal(calls, 1);
  }
});

test("oversize messages and helper errors fail just that command", async (t) => {
  const requests = new PassThrough();
  const replies = new PassThrough();
  const client = new SandboxPipe(replies, requests);
  t.after(() => client.close());
  let count = 0;
  new SandboxPipe(requests, replies, undefined, async () => {
    if (++count === 1) return Buffer.alloc(512 * 1024 + 1);
    if (count === 2) throw Error("helper failed");
    return Buffer.from("missing");
  });
  await assert.rejects(client.call({ script: "x".repeat(4 << 20) }), /Oversize/);
  await assert.rejects(client.call({ action: "read" }));
  await assert.rejects(client.call({ action: "read" }));
  assert.equal(await client.call({ action: "read" }), "missing");
  assert.equal(count, 3);
});
