import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

const alarm = (stub) => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm());
const messages = (view) => view.entries.flatMap((e) => e.model ?? []);
const receipt = { host: "h-linux", key: "check", state: "succeeded", output: "Build passed" };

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

it("a hibernated collector can recover an operation but cannot answer a question", async () => {
  const thread = env.THREADS.getByName("hibernating");
  const connect = (token) =>
    thread.fetch("https://example.test/", {
      headers: { Upgrade: "websocket", Authorization: "Bearer " + token },
    });
  expect((await connect("wrong")).status).toBe(403);
  const socket = (await connect(env.PROBE_TOKEN)).webSocket;
  socket.accept();
  function send(request) {
    const next = new Promise((resolve) =>
      socket.addEventListener("message", (event) => resolve(JSON.parse(event.data)), { once: true }),
    );
    socket.send(JSON.stringify(request));
    return next;
  }
  try {
    await thread.submit("turn", "build check");
    const [call] = await send({ type: "pull" });
    expect(call.name).toBe("dispatcher__start_operation");
    await evictDurableObject(thread);
    expect(await send({ type: "pull" })).toEqual([call]);
    const completion = { type: "complete", task: call.task, receipt };
    expect(await send(completion)).toBe("delivered");
    await evictDurableObject(thread);
    expect(await send(completion)).toBe("closed");
    expect(await send({ type: "pull" })).toEqual([]);
    const [ask] = (await thread.read()).pending;
    expect(ask.name).toBe("weave_ask");
    expect(await send({ type: "complete", task: ask.task, receipt })).toBe("closed");
    expect(await send({ type: "answer", task: ask.task, answer: "yes" })).toBe("invalid");
    expect((await thread.read()).pending).toEqual([ask]);
    expect(await thread.answer(ask.task, "no")).toBe("delivered");
  } finally {
    socket.close(1000, "done");
  }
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
