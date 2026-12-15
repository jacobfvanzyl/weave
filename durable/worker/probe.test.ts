import type { ThreadProbe } from "./probe.ts";
type Stub = DurableObjectStub<TestProbe>;
// The Cloudflare RPC mapper cannot expand Pi's recursive JSON tool arguments.
// Test only the fields on the model messages the probe exposes here.
type TestProbe = Omit<ThreadProbe, "read"> & { read(after?: number): Promise<View> };
type View = Omit<Awaited<ReturnType<ThreadProbe["read"]>>, "entries"> & {
  entries: {
    model?:
      | readonly {
          role: string;
          content: string | readonly { type: string; text?: string }[];
          toolName?: string;
        }[]
      | undefined;
  }[];
};
function lastText(view: View) {
  const content = messages(view).at(-1)?.content;
  return typeof content === "string" ? content : content?.[0]?.text;
}
type ResponseFrame = { type: string; nonce: string; task: number };
type Notification = {
  method: string;
  params: {
    seq: number;
    pending: { id: string; request: { message: string } };
    event: { kind: string; notification: { update: { content?: { text: string } } } };
  };
};
type Reply = {
  error: { code: number };
  result: {
    host: { id: string };
    threads: unknown[];
    journal: { id: string; head: number };
    queuedId: string;
    seq: number;
    turnId: string;
    started: boolean;
    activity: string;
    pending: unknown[];
    latestTurn: { error: { message: string } };
    replay: unknown;
    queue: { id: string }[];
    removed: { id: string };
    queuePaused?: string;
  };
};

declare global {
  namespace Cloudflare {
    interface Env {
      THREADS: DurableObjectNamespace<TestProbe>;
      THREAD_ID: string;
      BRIDGE_SECRET: string;
      CLIENT_SECRET: string;
    }
  }
}
import { env } from "cloudflare:workers";
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { ClientThread } from "./thread.ts";

// The bridge is pinned to one object, shared by all the socket fixtures.
beforeEach(async () => {
  await reset();
});

const alarm = (stub: Stub) => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm());
const messages = (view: View) => view.entries.flatMap((e) => e.model ?? []);
const receipt = { name: "build", host: "h-linux", key: "check", state: "succeeded", output: "Build passed" };

it("isolates Threads and keeps the first admission across eviction", async () => {
  const a = env.THREADS.getByName("thread-a");
  const b = env.THREADS.getByName("thread-b");
  const submission = await a.submit("turn", "build check");
  const before = await a.read();
  expect(before.pending).toMatchObject([
    { name: "dispatcher__start_operation", args: { host: receipt.host, key: receipt.key } },
  ]);
  const stored = await runInDurableObject(a, (_, ctx) =>
    ctx.storage.sql.exec("SELECT task FROM calls").one(),
  );
  expect(stored.task).toBe(before.pending[0].task);
  expect(await alarm(a)).toBeNull();
  await evictDurableObject(a);
  expect(await a.submit("turn", "build check")).toBe(submission);
  expect(await a.read()).toEqual(before);
  expect((await b.read()).entries).toEqual([]);
  await b.submit("turn", "other");
  expect(lastText(await b.read())).toBe("Echo other");
  expect(await a.read()).toEqual(before);
});

it("binds receipts to the Host and key, then accepts only one answer", async () => {
  const thread = env.THREADS.getByName("approval");
  await thread.submit("turn", "build check");
  const [call] = (await thread.read()).pending;
  expect(await thread.complete(call.task, { ...receipt, key: "wrong" })).toBe("invalid");
  expect(await thread.complete(call.task, { ...receipt, name: "wrong" })).toBe("invalid");
  expect(await thread.complete(call.task, { ...receipt, host: "h-wrong" })).toBe("invalid");
  expect(await thread.complete(call.task, receipt)).toBe("delivered");
  const [ask] = (await thread.read()).pending;
  expect(ask).toMatchObject({ name: "weave_ask", args: { question: "Build passed. Approve release?" } });
  await evictDurableObject(thread);
  expect((await thread.read()).pending).toEqual([ask]);
  expect(await alarm(thread)).toBeNull();
  const attempts = await Promise.all(["yes", "no"].map((answer) => thread.answer(ask.task, answer)));
  expect(attempts.filter((value) => value === "delivered")).toHaveLength(1);
  const winner = ["yes", "no"][attempts.indexOf("delivered")];
  const final = await thread.read();
  expect(final.pending).toEqual([]);
  expect(lastText(final)).toBe("Received " + winner);
  expect(messages(final).filter((m) => m.toolName === "weave_ask")).toHaveLength(1);
});

it("preserves a deadline through eviction and ignores an early wake-up", async () => {
  const thread = env.THREADS.getByName("sleep");
  const deadline = Date.now() + 3_600_000;
  await thread.submit("turn", "sleep " + new Date(deadline).toISOString());
  expect(await alarm(thread)).toBe(deadline);
  await evictDurableObject(thread);
  expect(await runDurableObjectAlarm(thread)).toBe(true);
  expect(await alarm(thread)).toBe(deadline);
  expect((await thread.read()).wake).toEqual({ active: false, at: deadline });
  // The test helper invokes alarm() immediately, independently of Pi's clock.
  await runInDurableObject(thread, (instance) => {
    instance.now = () => deadline;
  });
  expect(await runDurableObjectAlarm(thread)).toBe(true);
  const after = await thread.read();
  expect(lastText(after)).toBe("Received Deadline reached");
  expect(after.wake).toEqual({ active: false });
  expect(await alarm(thread)).toBeNull();
  expect(await runDurableObjectAlarm(thread)).toBe(false);
  await evictDurableObject(thread);
  expect(await thread.read()).toEqual(after);
});

it("cancels a parked operation and refuses a late result after eviction", async () => {
  const thread = env.THREADS.getByName("cancel");
  await thread.submit("turn", "build check");
  const [call] = (await thread.read()).pending;
  await evictDurableObject(thread);
  await thread.cancel();
  await evictDurableObject(thread);
  expect(await thread.complete(call.task, receipt)).toBe("closed");
  expect((await thread.read()).pending).toEqual([]);
  expect(await alarm(thread)).toBeNull();
  await thread.submit("next", "hello");
  expect(lastText(await thread.read())).toBe("Echo hello");
});

it("stops after an uncertain operation without asking again", async () => {
  const thread = env.THREADS.getByName("uncertain");
  await thread.submit("turn", "build check");
  const [call] = (await thread.read()).pending;
  expect(await thread.complete(call.task, { ...receipt, state: "unknown" })).toBe("delivered");
  await evictDurableObject(thread);
  const view = await thread.read();
  expect(view.pending).toEqual([]);
  expect(messages(view).at(-1)).toMatchObject({
    role: "toolResult",
    isError: true,
    content: [{ text: "Operation outcome unknown" }],
  });
  expect(await thread.complete(call.task, receipt)).toBe("closed");
});

const upgrade = (thread: Stub, route = "operations") =>
  thread.fetch(`https://example.test/v1/threads/${env.THREAD_ID}/${route}`, {
    headers: { Upgrade: "websocket" },
  });
const nextFrame = (socket: WebSocket) =>
  new Promise<ResponseFrame>((resolve) => {
    socket.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), { once: true });
  });
const closed = (socket: WebSocket) =>
  new Promise((resolve) => socket.addEventListener("close", (e) => resolve(e.code), { once: true }));

async function connect(thread: Stub, route = "operations", wrongKey = false) {
  const socket = (await upgrade(thread, route)).webSocket!;
  const isClient = route === "client";
  const first = nextFrame(socket);
  socket.accept();
  const { nonce } = await first;
  const send = (request: object) => socket.send(JSON.stringify(request));
  const client = "x".repeat(43);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(isClient !== wrongKey ? env.CLIENT_SECRET : env.BRIDGE_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const proof = async (role: string) => {
    const data = encoder.encode(
      `weave-${isClient ? "client" : "operation"}-v1\n${role}\n${env.THREAD_ID}\n${nonce}\n${client}`,
    );
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
    return btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  };
  const request = async (request: object) => {
    const frame = nextFrame(socket);
    send(request);
    return frame;
  };
  const auth = { type: "authenticate", nonce: client, proof: await proof("dispatcher") };
  if (wrongKey) {
    const end = closed(socket);
    send(auth);
    expect(await end).toBe(1008);
    return { socket, send, request, auth };
  }
  expect(await request(auth)).toEqual({ type: "authenticated", proof: await proof("worker") });
  return { socket, send, request, auth };
}

it("rejects another Thread, an unauthenticated pull and a replayed proof", async () => {
  expect((await upgrade(env.THREADS.getByName("other"))).status).toBe(403);
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const { socket, auth } = await connect(thread);
  socket.close();
  for (const request of [{ type: "pull" }, auth]) {
    const other = (await upgrade(thread)).webSocket!;
    other.accept();
    const close = closed(other);
    other.send(JSON.stringify(request));
    expect(await close).toBe(1008);
  }
});

it("wakes a hibernated collector for an operation but keeps questions private", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const { socket, request } = await connect(thread);
  expect(await request({ type: "pull" })).toEqual({ type: "idle" });
  await evictDurableObject(thread);
  const push = nextFrame(socket);
  await thread.submit("turn", "build check");
  const call = await push;
  expect(call).toMatchObject({ type: "operation", args: { host: "h-linux", key: "check", name: "build" } });
  await evictDurableObject(thread);
  expect(await request({ type: "pull" })).toEqual(call);
  const completion = { type: "complete", task: call.task, receipt };
  expect(await request(completion)).toEqual({ type: "ack" });
  await evictDurableObject(thread);
  expect(await request(completion)).toEqual({ type: "ack" });
  const [ask] = (await thread.read()).pending;
  expect(ask.name).toBe("weave_ask");
  expect(await request({ type: "complete", task: ask.task, receipt })).toEqual({ type: "ack" });
  expect(await request({ type: "pull" })).toEqual({ type: "idle" });
  const another = await connect(thread);
  const close = closed(another.socket);
  another.send({ type: "answer", task: ask.task, answer: "yes" });
  expect(await close).toBe(1008);
  expect((await thread.read()).pending).toEqual([ask]);
  expect(await thread.answer(ask.task, "no")).toBe("delivered");
  socket.close(1000, "done");
});

it("arms recovery for an interrupted model attempt and retries once", async () => {
  const thread = env.THREADS.getByName("model-interruption");
  const attempts = () => runInDurableObject(thread, (instance) => instance.provider.fake.state.callCount);
  await runInDurableObject(thread, (instance) => {
    // Hold the first instance inside the provider, before it returns any tokens.
    instance.provider.fake.setResponses([() => new Promise(() => {})]);
  });
  const id = await thread.submit("turn", "retry");
  expect(await attempts()).toBe(1);
  expect((await thread.read()).wake.active).toBe(true);
  expect(await alarm(thread)).not.toBeNull();
  await evictDurableObject(thread);
  expect(await runDurableObjectAlarm(thread)).toBe(true);
  const retry = (await thread.read()).wake.at;
  expect(retry).toEqual(expect.any(Number));
  expect(await attempts()).toBe(0);
  expect(await alarm(thread)).toBe(retry);
  await runInDurableObject(thread, (instance) => {
    instance.now = () => retry!;
  });
  expect(await runDurableObjectAlarm(thread)).toBe(true);
  const final = await thread.read();
  expect(messages(final).filter((m) => m.role === "user")).toHaveLength(1);
  expect(lastText(final)).toBe("Echo retry");
  expect(await alarm(thread)).toBeNull();
  expect(await thread.submit("turn", "retry")).toBe(id);
  expect(await thread.read()).toEqual(final);
  expect(await attempts()).toBe(1);
});

it("releases the collector following a cancelled wait and keeps its late result out of the next turn", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  await thread.submit("before", "build check");
  const { socket, request } = await connect(thread);
  const call = await request({ type: "pull" });
  await evictDurableObject(thread);
  const close = closed(socket);
  await thread.cancel();
  expect(await close).toBe(1000);
  await thread.submit("after", "build next");
  const next = await connect(thread);
  expect(await next.request({ type: "complete", task: call.task, receipt })).toEqual({ type: "ack" });
  expect(await next.request({ type: "pull" })).toMatchObject({ type: "operation", args: { key: "next" } });
  next.socket.close();
});

it.each(["failed", "cancelled", "refused"])("reports %s without asking for approval", async (state) => {
  const thread = env.THREADS.getByName("error-" + state);
  await thread.submit("turn", "build check");
  const [call] = (await thread.read()).pending;
  expect(await thread.complete(call.task, { ...receipt, state, output: "diagnostic" })).toBe("delivered");
  const view = await thread.read();
  expect(view.pending).toEqual([]);
  expect(messages(view).find((m) => m.role === "toolResult")).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("Operation " + state) }],
  });
});

const prompt = (text: string) => [{ type: "text", text }];
async function client(thread: Stub) {
  const { socket, send } = await connect(thread, "client");
  let seq = 0;
  const frames: Notification[] = [];
  const pending = new Map<number, (value: Reply) => void>();
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    if (frame.id == null) frames.push(frame);
    else {
      pending.get(frame.id)!(frame);
      pending.delete(frame.id);
    }
  });
  const call = (method: string, params = {}) =>
    new Promise<Reply>((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params: { threadId: env.THREAD_ID, ...params } });
    });
  const hello = await call("host/hello", {
    auth: { method: "dispatcher" },
    client: { name: "test", version: "0" },
    protocol: { min: 3, max: 3 },
  });
  expect(hello.result.host.id).toBe("runtime:durable:" + env.THREAD_ID);
  return { call, frames, socket };
}

it("reopens a placement on the first request with a collector still waiting", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const collector = await connect(thread);
  expect(await collector.request({ type: "pull" })).toEqual({ type: "idle" });
  const first = await client(thread);
  await first.call("thread/attach");
  await first.call("turn/start", { key: "echo", prompt: prompt("hello") });
  await expect.poll(() => first.frames.some((f) => f.params?.event?.kind === "turnEnded")).toBe(true);
  first.socket.close();
  await evictDurableObject(thread);
  expect(await thread.collectorWaiting()).toBe(true);
  collector.socket.close();
});

it("separates operation and client keys and scopes client requests to the granted Thread", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  await connect(thread, "client", true);
  await connect(thread, "operations", true);
  const { socket, call } = await client(thread);
  expect((await call("turn/start", { threadId: "another", prompt: prompt("no") })).error.code).toBe(-32063);
  expect((await call("queue/add", { origin: {}, prompt: prompt("no") })).error.code).toBe(-32069);
  expect((await call("turn/start", { prompt: [{ type: "image" }] })).error.code).toBe(-32602);
  expect((await call("host/shutdown")).error).toBeDefined();
  expect((await call("threads/list")).result.threads).toHaveLength(1);
  expect((await thread.read()).entries).toEqual([]);
  socket.close();
});

it("keeps the view, request key and pending answer across eviction and orders replay before live events", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const one = await client(thread);
  const { journal } = (await one.call("thread/attach")).result;
  const input = { key: "same", prompt: prompt("build check") };
  const start = (await one.call("turn/start", input)).result;
  const operation = await connect(thread);
  const call = await operation.request({ type: "pull" });
  expect(call.type).toBe("operation");
  await evictDurableObject(thread);
  expect((await one.call("turn/start", input)).result).toEqual(start);
  expect((await one.call("turn/start", { prompt: prompt("busy") })).error.code).toBe(-32065);
  expect(await operation.request({ type: "complete", task: call.task, receipt })).toEqual({ type: "ack" });
  const queued = (await one.call("queue/add", { key: "follow", prompt: prompt("next") })).result;
  expect(queued.started).toBe(false);
  const pending = one.frames.find((f) => f.method === "pending/added")!.params.pending;
  expect(pending.request.message).toBe("Build passed. Approve release?");
  await evictDurableObject(thread);
  const two = await client(thread);
  const after = { journal: journal.id, seq: start.seq };
  const attached = (await two.call("thread/attach", { after })).result;
  expect(attached).toMatchObject({
    replay: { from: 2, reset: false },
    pending: [pending],
    clients: 2,
    activity: "waiting",
    queue: [{ id: queued.queuedId }],
  });
  const answer = { pendingId: pending.id, elicitation: { action: "accept", content: { answer: "yes" } } };
  const both = await Promise.all([one.call("pending/answer", answer), two.call("pending/answer", answer)]);
  expect(both.filter((r) => r.result)).toHaveLength(1);
  expect(both.find((r) => r.error)!.error.code).toBe(-32066);
  expect((await one.call("threads/get", { turnId: start.turnId })).result.latestTurn).toMatchObject({
    state: "ended",
    message: "Received yes",
    running: false,
  });
  const snapshot = (await two.call("thread/attach", { after: { journal: journal.id, seq: queued.seq } }))
    .result;
  expect(snapshot.activity).toBe("idle");
  expect(snapshot.pending).toEqual([]);
  const events = one.frames.filter((f) => f.method === "thread/event").map((f) => f.params);
  expect(events.map((e) => e.seq)).toEqual(Array.from({ length: snapshot.journal.head }, (_, i) => i + 1));
  expect(events.filter((e) => e.event.kind === "turnEnded")).toHaveLength(2);
  expect(
    events
      .filter((e) => e.event.kind === "update")
      .map((e) => e.event.notification.update.content?.text)
      .filter(Boolean),
  ).toEqual(["Received yes", "Echo next"]);
  expect(two.frames.find((f) => f.method === "thread/event")!.params.seq).toBe(2);
  const reset = (await one.call("thread/attach", { after: { journal: "different", seq: 9999 } })).result;
  expect(reset.replay).toEqual({ from: 1, reset: true });
  for (const peer of [one, two, operation]) peer.socket.close();
});

it("preserves a paused queue and only stops work on explicit cancellation or close", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const { socket, call } = await client(thread);
  await call("thread/attach");
  await call("queue/add", { prompt: prompt("build first") });
  const follow = (await call("queue/add", { prompt: prompt("next") })).result;
  await call("thread/detach", { close: "ifUnused" });
  await evictDurableObject(thread);
  const [job] = (await thread.read()).pending;
  expect(job.args.key).toBe("first");
  await call("turn/cancel");
  expect((await call("thread/attach")).result).toMatchObject({
    queuePaused: "cancelled",
    queue: [{ id: follow.queuedId }],
    activity: "idle",
  });
  expect(await thread.complete(job.task, receipt)).toBe("closed");
  await evictDurableObject(thread);
  await call("queue/resume");
  expect((await call("threads/get")).result.latestTurn).toMatchObject({
    state: "ended",
    message: "Echo next",
  });
  await call("turn/start", { prompt: prompt("build final") });
  await call("thread/close");
  expect((await call("thread/attach")).error.code).toBe(-32064);
  expect((await thread.read()).pending).toEqual([]);
  socket.close();
});

it("recovers both sides of the gap between Weave admission and Pi's submission acknowledgement", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const input = { key: "retry", prompt: prompt("build check") };
  // Commit the normal command, then lose the instance before advance runs.
  const admitted = await runInDurableObject(thread, (_, ctx) => {
    const view = new ClientThread(ctx, env.THREAD_ID);
    return view.commit((s, record, notify) =>
      view.command(s, record, notify, "turn/start", input, { client: { name: "test", id: "a" } }),
    );
  });
  await evictDurableObject(thread);
  // Recovery resumes Pi in the background. Wait for its committed sleep.
  await expect.poll(async () => (await thread.read()).pending[0]?.args.key).toBe("check");
  const view = await thread.read();
  // Pi now has the submission. Lose just the admission acknowledgement.
  await runInDurableObject(thread, (_, ctx) => {
    const journal = new ClientThread(ctx, env.THREAD_ID);
    journal.commit((s) => {
      delete s.turn!.submission;
    });
  });
  await evictDurableObject(thread);
  const { socket, call } = await client(thread);
  expect((await call("turn/start", input)).result).toEqual(admitted);
  expect(await thread.read()).toEqual(view);
  expect(messages(view).filter((m) => m.role === "user")).toHaveLength(1);
  socket.close();
});

it("reports uncertainty and keeps the next turn paused even after eviction", async () => {
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const { socket, call } = await client(thread);
  await call("queue/add", { prompt: prompt("build check") });
  await call("queue/add", { prompt: prompt("do not run") });
  const [op] = (await thread.read()).pending;
  await thread.complete(op.task, { ...receipt, state: "unknown" });
  await evictDurableObject(thread);
  const snapshot = (await call("thread/attach")).result;
  expect(snapshot).toMatchObject({
    activity: "idle",
    queuePaused: "failed",
    queue: [{ prompt: prompt("do not run") }],
  });
  expect((await call("threads/get")).result.latestTurn.error.message).toContain("outcome unknown");
  const queuedId = snapshot.queue[0].id;
  expect((await call("queue/remove", { queuedId })).result.removed.id).toBe(queuedId);
  expect((await call("queue/remove", { queuedId })).result).toEqual({});
  expect((await call("thread/attach")).result.queuePaused).toBeUndefined();
  socket.close();
});
