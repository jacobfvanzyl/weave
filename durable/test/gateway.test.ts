import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import type { Frame } from "../../protocol/thread/v2.ts";
import { gateway, singleThread, type Authorize } from "../ag-ui/gateway.ts";
import { dispatcher, type Open } from "../ag-ui/channel.ts";
import { trusted } from "../ag-ui/control.ts";
import { weave } from "../ag-ui/sdk.ts";

const token = randomBytes(32).toString("base64url");
const id = "wt-test";
const body = { threadId: id, runId: "r", messages: [{ id: "m", role: "user", content: "hello" }] };
const state: Frame = {
  protocol: "weave.thread.v2",
  threadId: id,
  body: {
    kind: "state",
    closed: false,
    active: null,
    pending: null,
    partial: "",
    home: null,
    queued: [],
    head: { generation: "g", entryId: 0 },
  },
};

async function start(t: TestContext, open: Open, authorize: Authorize = singleThread(id, token)) {
  const server = gateway(open, authorize);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = "http://127.0.0.1:" + addr.port;
  const post = (data: unknown, path = "/v1/ag-ui", key = token) =>
    fetch(origin + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });
  return { post, client: weave({ origin, token }).thread(id) };
}

test("malformed access, management smuggling and oversized input are rejected before opening a Thread", async (t) => {
  let calls = 0;
  const { post } = await start(t, async () => {
    calls++;
    throw Error();
  });
  assert.equal((await post({ ...body, threadId: "wt-else" })).status, 403);
  assert.equal((await post(body, "/v1/ag-ui", "a".repeat(43))).status, 403);
  assert.equal((await post({ ...body, tools: [{ name: "weave_shell", parameters: {} }] })).status, 400);
  assert.equal((await post({ ...body, text: "X".repeat(1024 * 1024) })).status, 413);
  assert.equal(
    (
      await post(
        { threadId: id, key: "x", turnId: "x", generation: "g", action: { kind: "cancel" }, owner: true },
        "/v1/threads/command",
      )
    ).status,
    400,
  );
  assert.equal(calls, 0);
  assert.throws(() => weave({ origin: "http://not-local.invalid", token }));
  assert.throws(() => singleThread(id, "too-short"));
});

test("a stale generation in a run or insufficient control rights cannot send a command", async (t) => {
  const frames: Frame[] = [];
  const { post, client } = await start(
    t,
    async () => ({
      next: async () => state,
      send: (f) => frames.push(f),
      close() {},
    }),
    () => ({ rights: { ...trusted, cancel: false, steer: false } }),
  );
  await client.connectAgent();
  const c = client.prepare({ kind: "cancel" }, "turn");
  await assert.rejects(client.send(c), /403/);
  const old = await post({ ...body, state: { weave: { head: { generation: "gone" } } } });
  assert.match(await old.text(), /Stale Thread generation/);
  assert.ok(frames.every((f) => f.body.kind === "attach"));
});

test("a withdrawn queued turn returns a terminal error when the original receipt is retried", async (t) => {
  const replies: Frame[] = [];
  const { post } = await start(t, async () => ({
    next: async () => replies.shift()!,
    send(f) {
      replies.push(f.body.kind === "command" ? { ...f, body: { kind: "accepted", key: f.body.key } } : state);
    },
    close() {},
  }));
  const response = await post(body);
  assert.match(await response.text(), /"code":"cancelled"/);
});

test("a missing Dispatcher fails closed and does not expose its local path", async (t) => {
  const { post } = await start(t, dispatcher("/missing/secret-path.sock"));
  const response = await post(body);
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /secret-path/);
});

test("revocation during attach closes the view without admitting a prompt", async (t) => {
  const revoked = new AbortController();
  let sent = 0,
    closed = 0;
  const { post } = await start(
    t,
    async () => ({
      next: async () => {
        revoked.abort();
        return state;
      },
      send(f) {
        if (f.body.kind === "command") sent++;
      },
      close() {
        closed++;
      },
    }),
    () => ({ rights: trusted, revoked: revoked.signal }),
  );
  assert.equal((await post(body)).status, 503);
  assert.equal(sent, 0);
  assert.equal(closed, 1);
});
