import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

const alarm = (stub) => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm());
const messages = (view) => view.entries.flatMap((e) => e.model ?? []);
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
  expect(messages(await b.read()).at(-1).content[0].text).toBe("Echo other");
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
  expect(messages(final).at(-1).content[0].text).toBe("Received " + winner);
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
  expect(messages(after).at(-1).content[0].text).toBe("Received Deadline reached");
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
  expect(messages(await thread.read()).at(-1).content[0].text).toBe("Echo hello");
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

const upgrade = (thread) => thread.fetch("https://example.test/", { headers: { Upgrade: "websocket" } });
const nextFrame = (socket) =>
  new Promise((resolve) => {
    socket.addEventListener("message", (e) => resolve(JSON.parse(e.data)), { once: true });
  });
const closed = (socket) =>
  new Promise((resolve) => socket.addEventListener("close", (e) => resolve(e.code), { once: true }));

async function connect(thread) {
  const socket = (await upgrade(thread)).webSocket;
  const first = nextFrame(socket);
  socket.accept();
  const { nonce } = await first;
  const send = (request) => socket.send(JSON.stringify(request));
  const client = "x".repeat(43);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.BRIDGE_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const proof = async (role) => {
    const data = encoder.encode(`weave-operation-v1\n${role}\n${env.THREAD_ID}\n${nonce}\n${client}`);
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
    return btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  };
  const request = async (request) => {
    const frame = nextFrame(socket);
    send(request);
    return frame;
  };
  const auth = { type: "authenticate", nonce: client, proof: await proof("dispatcher") };
  expect(await request(auth)).toEqual({ type: "authenticated", proof: await proof("worker") });
  return { socket, send, request, auth };
}

it("rejects another Thread, an unauthenticated pull and a replayed proof", async () => {
  expect((await upgrade(env.THREADS.getByName("other"))).status).toBe(403);
  const thread = env.THREADS.getByName(env.THREAD_ID);
  const { socket, auth } = await connect(thread);
  socket.close();
  for (const request of [{ type: "pull" }, auth]) {
    const other = (await upgrade(thread)).webSocket;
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
    instance.now = () => retry;
  });
  expect(await runDurableObjectAlarm(thread)).toBe(true);
  const final = await thread.read();
  expect(messages(final).filter((m) => m.role === "user")).toHaveLength(1);
  expect(messages(final).at(-1).content[0].text).toBe("Echo retry");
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
