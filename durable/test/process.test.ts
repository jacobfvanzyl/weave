import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { controller } from "./pool.ts";
import { request, localSprites, until } from "./local-sprites.ts";
import { info, logs, start } from "./process-fixture.ts";
import { agentAction, NativeProcesses } from "../native/process-controller.ts";
import { serve } from "../native/process-binding.ts";
import type { Operation } from "../native/types.ts";
import type { ProcessAction } from "../../protocol/thread/v2.ts";
import { processTools } from "../native/processes.ts";
import { open } from "./native-client.ts";
import { connectedFixtures } from "../native/fixture.ts";
import { execution, filesOnly } from "../../compute/engine/resources.ts";

const hour = 3_600_000;
const { tree, environment, profile } = request;
async function managed(
  t: TestContext,
  budget = 30,
  maximum = 30,
  pollMs = 0,
  clients?: ConstructorParameters<typeof NativeProcesses>[0]["clients"],
) {
  const sprite = await localSprites(t, 8 * hour);
  const { state } = sprite;
  const flags = { online: true, current: true, now: Date.now(), offered: true };
  const price = { runMicros: 10, hourMicros: 10, warmMinuteMicros: 1 };
  const offer = { provider: sprite.provider, price, online: () => flags.online };
  const c = controller(t, [offer], budget);
  function make() {
    return new NativeProcesses({
      pool: c.pool,
      clients,
      now: () => flags.now,
      pollMs,
      select: () => ({ tree, compute: "default" }),
      resources: () => ({
        options: flags.offered
          ? execution(filesOnly("files", tree, "Work"), environment, "default", [request.computer])
          : [],
        defaults: { tree, compute: "default", environment: environment.id },
      }),
      policy: () => ({
        resolve: () => ({
          tree,
          environment,
          profile,
          grant: "grant1",
          revision: state.revision,
          maxCostMicros: maximum,
        }),
        current: () => flags.current,
      }),
    });
  }
  let service = make();
  t.after(() => service.close());
  return {
    state,
    flags,
    c,
    price,
    offer,
    get service() {
      return service;
    },
    async restart() {
      await service.close();
      offer.provider = await sprite.restart();
      await c.restart();
      service = make();
    },
    async finish(id: string, expected = "succeeded") {
      if ((await info(service, id)).mode === "terminal")
        state.socket!.send(JSON.stringify({ type: "exit", exit_code: 0 }));
      else state.socket!.send(Buffer.from([3, 0]));
      await until(async () => {
        await service.tick();
        return (await info(service, id)).state === expected;
      });
    },
  };
}

test("owner launch choices are exact, idempotent across restarts and unavailable to agent calls", async (t) => {
  const f = await managed(t);
  assert.throws(() => agentAction({ name: "weave_api", args: { method: "process.resources", args: {} } }));
  const list = await f.service.person({ kind: "resources" });
  assert.equal(list.kind, "resources");
  const { options, revision } = list.choices;
  assert.equal(options.length, 2);
  const pin = options.find((o) => o.computer === request.computer)!;
  const plan = { kind: "plan", choice: pin.id, expected: revision, command: "date", key: "pinned" } as const;
  for (const patch of [{ choice: "other" }, { expected: "old" }, { expected: undefined }, { tree }])
    await assert.rejects(f.service.person({ ...plan, ...patch }));
  const original = await f.service.person(plan);
  assert.equal(original.kind, "plan");
  assert.match(original.summary, /explicit selection/);
  f.flags.offered = false;
  await f.restart();
  assert.deepEqual(await f.service.person(plan), original);
  await assert.rejects(f.service.person({ ...plan, key: "another" }));
  await assert.rejects(f.service.person({ ...plan, choice: list.choices.selected! }));
  assert.equal(f.state.sprite, null);
});

test("managed launch persists the one-hour clock, warns at five minutes and debits exact extensions once", async (t) => {
  const f = await managed(t);
  const id = await start(f.service, { key: "one", background: true, command: "server" });
  await f.service.tick();
  const live = await info(f.service, id);
  assert.equal(live.state, "running");
  assert.equal(live.deadline, live.startedAt! + hour);
  assert.equal(live.warningAt, live.deadline! - 300000);
  assert.equal(f.c.pool.spentMicros, 10);
  f.flags.now = live.warningAt!;
  assert.match((await info(f.service, id)).detail, /approaching/);
  await f.restart();
  await until(() => !!f.state.resume.length);
  assert.equal((await info(f.service, id)).deadline, live.deadline);
  const renew = { kind: "extend" as const, id, key: "renew", hours: 1 };
  await Promise.all([f.service.person(renew), f.service.person(renew)]);
  assert.equal(f.c.pool.spentMicros, 20);
  await f.restart();
  await until(() => f.state.resume.length === 2);
  await f.service.tick();
  assert.equal((await info(f.service, id)).deadline, live.deadline! + hour);
  await f.service.person(renew);
  assert.equal(f.c.pool.spentMicros, 20);
  await f.service.person({ kind: "extend", id, key: "auto", keepAlive: true });
  f.flags.now += hour;
  await f.service.tick();
  assert.equal((await info(f.service, id)).deadline, live.deadline! + 2 * hour);
  assert.equal(f.c.pool.spentMicros, 30);
  f.flags.now += hour;
  await f.service.tick();
  assert.equal((await info(f.service, id)).keepAlive, false);
  assert.match((await info(f.service, id)).detail, /unavailable/);
  await assert.rejects(f.service.person({ ...renew, key: "over" }), /budget/);
  f.flags.now += 300001;
  await f.service.tick();
  assert.ok(f.state.signals.length);
  assert.equal((await info(f.service, id)).state, "stopping");
  await f.finish(id, "cancelled");
  assert.doesNotMatch((await info(f.service, id)).detail, /Waiting|pending/);
  assert.equal(f.state.publications, 1);
  assert.equal(f.state.deletes, 1);
  assert.equal(f.state.exec.length, 1);
});

test("an expired launch key never selects a new default or retains the proposed script", async (t) => {
  const f = await managed(t);
  const request = { kind: "plan" as const, key: "expire", command: "do not send" };
  const plan = await f.service.person(request);
  assert.equal(plan.kind, "plan");
  f.flags.now += 25 * hour;
  await f.service.tick();
  await f.restart();
  await assert.rejects(f.service.person(request), /expired/);
  await assert.rejects(f.service.person({ kind: "start", id: plan.id, approval: plan.approval }));
  assert.doesNotMatch(
    JSON.stringify(f.c.pool.database.prepare("SELECT * FROM processes").all()),
    /do not send/,
  );
  assert.equal(f.state.creates, 0);
});

test("an offline queue can be stopped and a changed target, grant or quote requires another plan", async (t) => {
  const f = await managed(t);
  const port = f.service;
  f.flags.online = false;
  const plan = await port.person({ kind: "plan", key: "a", command: "do not run" });
  assert.equal(plan.kind, "plan");
  assert.match(plan.summary, /come online.*60 min/);
  assert.equal(f.state.creates, 0);
  const { id, approval } = plan;
  await assert.rejects(port.person({ kind: "start", id, approval: "forged" }));
  await assert.rejects(port.person({ kind: "plan", key: "a", command: "different" }));
  f.flags.current = false;
  await assert.rejects(port.person({ kind: "start", id, approval }));
  f.flags.current = true;
  await port.person({ kind: "start", id, approval });
  await port.tick();
  assert.equal((await info(port, id)).state, "queued");
  assert.equal((await info(port, id)).costMicros, 0);
  await port.person({ kind: "stop", id, key: "stop" });
  f.flags.online = true;
  await port.tick();
  assert.equal((await info(port, id)).state, "cancelled");
  const stale = await start(port, { key: "b", command: "other" });
  f.price.runMicros++;
  await port.tick();
  assert.equal((await info(port, stale)).state, "failed");
  assert.equal(f.state.creates, 0);
  assert.equal(f.c.pool.spentMicros, 0);
  for (const action of [
    { kind: "plan", key: "x", command: "echo", shell: "bash" },
    { kind: "plan", key: "x", tree: "other", command: "echo" },
    { kind: "plan", key: "x", command: "hi", provider: "leak" },
    { kind: "input", id, key: "x", epoch: -1, text: "x" },
    { kind: "stop", id, key: "x", caller: "person" },
    { kind: "stop", id, key: "x", caller: null },
    { kind: "plan", key: "x", shell: "/tmp/sh" },
    { kind: "input", id, key: "x", epoch: 0, text: "" },
  ])
    await assert.rejects(port.person(action as ProcessAction));
});

test("input delivery becomes uncertain across a lost reply, duplicate input is never sent or journalled", async (t) => {
  const f = await managed(t);
  const port = f.service;
  const id = await start(port, { key: "start", command: "wait", background: true });
  await port.tick();
  const provider = f.offer.provider;
  const write = provider.write.bind(provider);
  let sends = 0;
  provider.write = async (...args) => {
    sends++;
    await write(...args);
    throw Error("lost response");
  };
  const input = { kind: "input" as const, id, key: "once", epoch: 0, text: "do-not-store-me\n" };
  await assert.rejects(port.person(input), /delivery unknown/);
  await assert.rejects(port.person(input), /delivery unknown/);
  assert.equal(sends, 1);
  assert.doesNotMatch(JSON.stringify(f.c.db.prepare("SELECT * FROM process_controls").all()), /do-not-store/);
  await f.finish(id);
});

test("an expired remote session keeps its last bytes and reports a lost outcome across restarts", async (t) => {
  const f = await managed(t);
  const request = { key: "expired", command: "work", background: true };
  const id = await start(f.service, request);
  await f.service.tick();
  f.state.socket!.send(Buffer.from([1, 65]));
  await until(async () => (await logs(f.service, id)).text === "A");
  f.state.expired = true;
  await f.restart();
  await until(async () => {
    await f.service.tick();
    return (await info(f.service, id)).state === "unknown";
  });
  f.state.expired = false;
  await f.restart();
  assert.equal(await start(f.service, request), id);
  await f.service.tick();
  const lost = await logs(f.service, id);
  assert.equal(lost.process.state, "unknown");
  assert.match(lost.process.detail, /Do not repeat/);
  assert.equal(lost.text, "A");
  assert.equal(f.state.exec.length, 1);
  assert.equal(f.state.deletes, 0);
  assert.equal(f.c.pool.spentMicros, 10);
});

test("blocked publication survives restart, retains the lease and publishes without rerunning", async (t) => {
  const f = await managed(t);
  const id = await start(f.service, { key: "a", command: "edit" });
  await f.service.tick();
  f.state.conflict = true;
  await f.finish(id, "conflict");
  assert.equal(f.state.deletes, 0);
  assert.equal((await info(f.service, id)).published, null);
  await f.restart();
  f.state.conflict = false;
  await f.service.tick();
  assert.equal((await info(f.service, id)).published, 4);
  assert.equal(f.state.exec.length, 1);
  assert.equal(f.state.deletes, 1);
  assert.equal((await logs(f.service, id)).process.state, "succeeded");
});

test("a Thread cannot discover another Thread's processes or self-grant input", async (t) => {
  const f = await managed(t);
  const port = f.service;
  const id = await start(port, { key: "a", shell: "bash" });
  await port.tick();
  const tools = processTools(port, "intruder");
  const call = (method: string, args: Operation["args"]) => ({
    key: "a",
    task: 1 as Operation["task"],
    callId: "a",
    service: "processes" as const,
    name: "weave_api",
    args: { method, args },
    target: {},
  });
  for (const [method, args] of [
    ["process.inspect", { id }],
    ["process.logs", { id }],
    ["process.handoff", { id, key: "x", epoch: 0 }],
    ["process.input", { id, key: "x", epoch: 0, text: "x" }],
    ["process.start", { id, approval: "abc" }],
    ["process.stop", { id, key: "x" }],
  ] as const)
    await assert.rejects(tools.preview(call(method, args)));
  const op = call("process.list", {});
  const result = await tools.start({ ...op, target: { process: await tools.preview(op) } });
  assert.deepEqual(JSON.parse(result!.text!).processes, []);
  await f.service.person({ kind: "stop", id, key: "stop" });
  await f.service.tick();
  await f.finish(id, "cancelled");
});

test("a foreground turn cancellation stops only its approved work and captures final edits", async (t) => {
  const f = await managed(t, 30, 30, 30);
  const port = f.service;
  const client = await open(t, async (sql, atomic, id) => ({
    ...(await connectedFixtures(sql, atomic, id)),
    processes: processTools(port, id),
  }));
  await client.submit("one", "run foreground");
  const { approvalId } = await client.wait("toolProposed");
  await client.command("approve", "one", {
    kind: "answer",
    requestId: approvalId,
    answer: { kind: "decision", allow: true },
  });
  const id = (await client.wait("toolStarted")).processId!;
  await until(async () => (await info(port, id)).state === "running");
  await client.command("cancel", "one", { kind: "cancel" });
  await until(() => f.state.signals.length > 0);
  await f.finish(id, "cancelled");
  await client.wait("turnEnded");
  assert.equal(f.state.publications, 1);
});

test("revoking an approval before dispatch finishes the turn without launching or polling forever", async (t) => {
  const f = await managed(t, 30, 30, 20);
  const client = await open(t, async (sql, atomic, id) => ({
    ...(await connectedFixtures(sql, atomic, id)),
    processes: processTools(f.service, id),
  }));
  await client.submit("denied", "background never");
  const { approvalId } = await client.wait("toolProposed");
  f.flags.current = false;
  await client.command("decide", "denied", {
    kind: "answer",
    requestId: approvalId,
    answer: { kind: "decision", allow: true },
  });
  assert.equal((await client.wait("toolEnded")).outcome, "failed");
  await client.wait("turnEnded");
  assert.equal(f.state.exec.length, 0);
  assert.equal(f.c.pool.spentMicros, 0);
});

test("a promoted foreground Process survives its turn and has no reopened stdin", async (t) => {
  const f = await managed(t, 30, 30, 20);
  const client = await open(t, async (sql, atomic, id) => ({
    ...(await connectedFixtures(sql, atomic, id)),
    processes: processTools(f.service, id),
  }));
  await client.submit("build", "run build");
  const { approvalId } = await client.wait("toolProposed");
  await client.command("decide", "build", {
    kind: "answer",
    requestId: approvalId,
    answer: { kind: "decision", allow: true },
  });
  const id = (await client.wait("toolStarted")).processId!;
  await until(async () => (await info(f.service, id)).state === "running");
  await f.service.person({ kind: "background", id, key: "detach" });
  await client.command("cancel", "build", { kind: "cancel" });
  await client.wait("turnEnded");
  await client.thread.closeThread();
  await assert.rejects(
    f.service.person({ kind: "input", id, key: "stdin", epoch: 0, text: "hello" }),
    /input unavailable/,
  );
  assert.equal((await info(f.service, id)).state, "running");
  assert.equal(f.state.signals.length, 0);
  await f.finish(id);
});

test("an unconfirmed renewal cannot overrun its prior deadline or debit twice", async (t) => {
  const f = await managed(t);
  const id = await start(f.service, { key: "start", command: "watch", background: true });
  await f.service.tick();
  const before = (await info(f.service, id)).deadline!;
  f.offer.provider.extend = async () => {
    throw Error("lost");
  };
  const action = { kind: "extend" as const, id, key: "once", hours: 1 };
  await f.service.person(action);
  await f.service.tick();
  await f.service.person(action);
  assert.equal((await info(f.service, id)).deadline, before);
  assert.equal(f.c.pool.spentMicros, 20);
  f.flags.now = before;
  await f.service.tick();
  assert.equal((await info(f.service, id)).state, "stopping");
  assert.equal(f.state.signals.length, 1);
  await f.finish(id, "cancelled");
});

test("the private native binding rejects client identities and relays only the pinned Process operation", async (t) => {
  const f = await managed(t);
  const port = f.service;
  const operation: Operation = {
    key: "pi-key",
    service: "processes",
    name: "weave_shell",
    args: { command: "first" },
    task: 41 as Operation["task"],
    callId: "journal-only-call",
    target: { tree },
  };
  const preview = {
    kind: "preview",
    request: { key: operation.key, home: null, name: operation.name, args: operation.args },
  } as const;
  for (const threadId of ["person", "client:person", ""]) {
    const denied = await serve(port, { role: "agent", threadId, request: preview });
    assert.equal(denied.status, 403);
  }
  const untrusted = await serve(port, JSON.parse('{"role":"client","action":{"kind":"list"}}'));
  assert.equal(untrusted.status, 403);
  assert.throws(() => port.client("pi-key"), /permission unavailable/);
  const tools = processTools(
    {
      person: () => assert.fail("agent must not call the owner port"),
      agent(threadId, message) {
        if (message.kind === "execute") {
          assert.deepEqual(Object.keys(message.operation).sort(), [
            "answer",
            "args",
            "key",
            "name",
            "service",
            "target",
          ]);
          assert.deepEqual(Object.keys(message.operation.target), ["process"]);
          assert.doesNotMatch(JSON.stringify(message), /journal-only/);
        }
        return port.agent(threadId, message);
      },
    },
    "thread-one",
  );
  const pinned = await tools.preview(operation);
  const proposal: Operation = {
    ...operation,
    target: { process: pinned, grant: "journal-only-grant" },
    requestId: "journal-only-request",
    answer: { kind: "decision", allow: true },
  };
  for (const bad of [
    { ...proposal, answer: { kind: "decision" as const, allow: false } },
    { ...proposal, args: { command: "replacement" } },
    { ...proposal, key: "changed" },
  ])
    assert.equal((await tools.start(bad))?.state, "failed");
  await port.tick();
  assert.equal(f.state.creates, 0);
  assert.equal((await tools.start(proposal))?.state, "retry");
  await port.tick();
  const id = pinned.id!;
  assert.equal((await info(port, id)).threadId, "thread-one");
  assert.equal(f.state.exec.length, 1);
  assert.doesNotMatch(JSON.stringify(port.store.read(id)), /journal-only/);
  await f.finish(id, "succeeded");
  await f.restart();
  const resumed = processTools(f.service, "thread-one");
  assert.equal((await resumed.reconcile!(proposal))?.state, "succeeded");
  assert.equal(f.state.exec.length, 1);
});

test("Pi, an owner and a standalone caller can reuse a key but share one spending limit", async (t) => {
  const subject = "thread-one";
  const approvals = new Map<string, string>();
  const f = await managed(t, 10, 10, 0, {
    active: (id) => id === subject,
    resources: () => ({
      options: execution(filesOnly("files", tree, "Work"), environment, "default", [request.computer]),
      defaults: { tree, compute: "default", environment: environment.id },
    }),
    approved: (id, plan) => id === subject && approvals.get(plan.id) === plan.approval,
  });
  const { service, state, c } = f;
  const client = service.client(subject);
  const pi = processTools(service, subject);
  const action = { kind: "plan", key: "same", command: "echo ok" } as const;
  const op: Operation = {
    task: 1 as Operation["task"],
    callId: "call",
    service: "processes",
    key: action.key,
    name: "weave_shell",
    args: { command: action.command },
    target: { tree },
  };
  const first = await client.request(action);
  const owner = await service.person(action);
  const thread = await pi.preview(op);
  assert.equal(first.kind, "plan");
  assert.equal(owner.kind, "plan");
  assert.ok(thread.id);
  const ids = [first.id, owner.id, thread.id];
  assert.equal(new Set(ids).size, 3);
  assert.equal(new Set([first.approval, owner.approval, thread.approval]).size, 3);
  approvals.set(first.id, first.approval);
  await Promise.all([
    client.request({ kind: "start", id: first.id, approval: first.approval }),
    service.person({ kind: "start", id: owner.id, approval: owner.approval }),
    pi.start({ ...op, target: { process: thread }, answer: { kind: "decision", allow: true } }),
  ]);
  await service.tick();
  const visible = await client.request({ kind: "list" });
  assert.equal(visible.kind, "list");
  assert.deepEqual(
    visible.processes.map((p) => p.id),
    [first.id],
  );
  assert.equal((await info(service, thread.id)).threadId, subject);
  assert.equal((await info(service, first.id)).threadId, null);
  const running = ids.filter((id) => service.store.read(id).info.state === "running");
  assert.equal(running.length, 1);
  c.advance(61000);
  await f.finish(running[0]);
  await until(async () => {
    await service.tick();
    return ids.every((id) => service.store.read(id).receipt);
  });
  assert.equal(state.exec.length, 1);
  assert.equal(c.pool.spentMicros, 10);
  assert.equal(state.publications, 1);
  assert.equal(state.deletes, 1);
});
