import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import type { ProcessAction, ProcessInfo } from "../../../protocol/thread/v2.ts";
import { command, sprites } from "./sprites.ts";
import { pair } from "./client.ts";

const options = { skip: !process.env.WEAVE_TEST_PANDOFS, timeout: 30000 };
type Owner = Awaited<ReturnType<typeof pair>>;
function control(device: Owner) {
  const action = async (action: ProcessAction) => {
    const reply = await device.catalog({ kind: "process", action });
    assert.equal(reply.kind, "process", JSON.stringify(reply));
    return reply.result;
  };
  async function plan(command: string, key = "run") {
    const proposal = await action({ kind: "plan", key, command });
    assert.equal(proposal.kind, "plan");
    return proposal;
  }
  async function until(id: string, predicate: (p: ProcessInfo) => boolean) {
    const end = Date.now() + 12000;
    for (;;) {
      const result = await action({ kind: "inspect", id });
      assert.equal(result.kind, "status");
      if (predicate(result.process)) return result.process;
      if (Date.now() >= end) throw Error(JSON.stringify(result));
      await delay(130);
    }
  }
  return { action, plan, until };
}

test(
  "Sprite plan is cold, accepts one approval, publishes on exit 7, releases and replays",
  options,
  async (t) => {
    const { p, state, usage, token } = await sprites(t);
    const desktop = await pair(p);
    const { plan, action, until } = control(desktop);
    const proposal = await plan(command);
    assert.match(proposal.summary, /sprite/i);
    assert.equal(state.calls, 0);
    await assert.rejects(() => action({ kind: "start", id: proposal.id, approval: "invalid" }));
    const { id, approval } = proposal;
    await action({ kind: "start", id, approval });
    const info = await until(id, (p) => ["failed", "succeeded", "unknown"].includes(p.state));
    assert.deepEqual(state.failures, []);
    assert.equal(info.exitCode, 7, JSON.stringify({ state, info }));
    assert.equal(info.published, 2);
    const logs = await action({ kind: "logs", id });
    assert.equal(logs.kind, "logs");
    assert.deepEqual(
      logs.output.map((c) => [c.stream, Buffer.from(c.data, "base64").toString()]),
      [
        ["stdout", "an example\n"],
        ["stderr", "warning\n"],
      ],
    );
    assert.ok(!JSON.stringify(logs).includes(token));
    await p.restart();
    await action({ kind: "start", id, approval });
    assert.deepEqual(await plan(command), proposal);
    assert.equal(state.creates, 1);
    assert.equal(state.deletes, 1);
    assert.deepEqual(state.commands, [command]);
    assert.equal(state.installs, 1);
    assert.equal(state.captures, 1);
    assert.deepEqual(usage.requests, []);
    assert.deepEqual(usage.rejected, []);
  },
);

type Simulator = Awaited<ReturnType<typeof sprites>>;
async function edit({ usage }: Simulator, device: Owner, id: string) {
  const write = await device.thread(id);
  let first = true;
  usage.reply = () => {
    if (!first) return "Done.";
    first = false;
    return {
      call_id: "edit",
      name: "weave_edit",
      arguments: JSON.stringify({ path: "notes", text: "newer\n" }),
    };
  };
  await write.submit("change", "Replace notes");
  const { pending } = await write.until("state", (s) => !!s.pending);
  write.send({
    kind: "command",
    generation: write.generation,
    key: "ok",
    turnId: "change",
    action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
  });
  await write.until("entry", (e) => e.item.kind === "turnEnded");
  write.close();
}

test("Pi's original command proposal cannot move onto an updated revision", options, async (t) => {
  const simulation = await sprites(t);
  const { p, state, usage } = simulation;
  const first = await pair(p),
    second = await pair(p);
  const id = await first.create("stale");
  const shell = await first.thread(id);
  usage.reply = () => ({ call_id: "shell", name: "weave_shell", arguments: JSON.stringify({ command }) });
  await shell.submit("run", "Run a command.");
  const { pending } = await shell.until("state", (s) => !!s.pending);
  assert.match(JSON.stringify(shell.log), /sprite/);
  assert.equal(state.calls, 0);
  shell.close();
  await edit(simulation, second, await second.create("newer"));
  const approval = await second.thread(id);
  assert.equal(approval.initial.pending, pending);
  approval.send({
    kind: "command",
    generation: approval.generation,
    key: "old",
    turnId: "run",
    action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
  });
  await approval.until("entry", (e) => e.item.kind === "turnEnded");
  const result = await control(second).action({ kind: "list" });
  assert.equal(result.kind, "list");
  assert.equal(result.processes[0]?.revision, 1);
  assert.equal(result.processes[0]?.state, "failed");
  assert.match(result.processes[0].detail, /changed|revision/);
  assert.equal(state.calls, 0);
  approval.close();
});

test(
  "a running command reconnects by session, cancellation still captures edits before cleanup",
  options,
  async (t) => {
    const { p, state } = await sprites(t);
    const desktop = await pair(p),
      tablet = await pair(p);
    const { id, approval } = await control(desktop).plan("sleep 45");
    await control(desktop).action({ kind: "start", id, approval });
    const { until, action } = control(tablet);
    await until(id, (info) => info.state === "running");
    // Running means we have an exec session. Output can arrive later.
    // Observe a committed byte before testing nonzero resume offsets.
    for (const deadline = Date.now() + 5000; ;) {
      const logs = await action({ kind: "logs", id });
      assert.equal(logs.kind, "logs");
      if (logs.next === 8) break;
      assert.ok(Date.now() < deadline, "missing process output");
      await delay(50);
    }
    await p.restart();
    const resumed = await action({ kind: "logs", id });
    assert.equal(resumed.kind, "logs");
    assert.equal(Buffer.from(resumed.output[0].data, "base64").toString(), "started\n");
    await action({ kind: "stop", id, key: "stop" });
    const stopped = await until(id, (info) => ["failed", "unknown", "cancelled"].includes(info.state));
    assert.deepEqual(state.failures, []);
    assert.equal(stopped.state, "cancelled", JSON.stringify({ stopped, state }));
    assert.equal(stopped.published, 2);
    assert.ok(state.resumes >= 1);
    assert.deepEqual(state.signals, ["TERM"]);
    assert.equal(state.deletes, 1);
    assert.equal(state.commands.length, 1);
  },
);

test(
  "concurrent edit blocks final publication and retains the exact failed copy through recovery",
  options,
  async (t) => {
    const simulation = await sprites(t);
    const { p, state, bucket, finish } = simulation;
    const owner = await pair(p);
    const { action, plan, until } = control(owner);
    const { id, approval } = await plan("sleep 45");
    await action({ kind: "start", id, approval });
    await until(id, (i) => i.state === "running");
    await edit(simulation, owner, await owner.create("direct"));
    const before = await (await (await bucket()).get("pfs-current-v1"))!.text();
    finish();
    await until(id, (i) => i.state === "conflict");
    await p.restart();
    await action({ kind: "start", id, approval });
    assert.equal((await until(id, (i) => i.state === "conflict")).published, null);
    assert.equal(await (await (await bucket()).get("pfs-current-v1"))!.text(), before);
    assert.equal(state.commands.length, 1);
    assert.equal(state.deletes, 0);
    assert.equal(state.captures, 1);
    assert.deepEqual(state.failures, []);
  },
);

for (const failure of ["refuse", "failTransfer", "loseLaunch", "loseDelete"] as const) {
  test(
    "Sprite recovery after " + failure + " never resends argv or discards uncertain files",
    options,
    async (t) => {
      const { p, state, token } = await sprites(t);
      const { plan, action, until } = control(await pair(p));
      state[failure] = true;
      const { id, approval } = await plan(command);
      await action({ kind: "start", id, approval });
      const info = await until(id, (i) => ["failed", "unknown"].includes(i.state));
      assert.deepEqual(state.failures, []);
      assert.ok(!JSON.stringify(info).includes(token));
      assert.equal(info.state, failure === "loseLaunch" ? "unknown" : "failed");
      await p.restart();
      await action({ kind: "start", id, approval });
      assert.equal(state.commands.length, failure === "loseLaunch" || failure === "loseDelete" ? 1 : 0);
      assert.equal(state.deletes, failure === "failTransfer" || failure === "loseDelete" ? 1 : 0);
      if (failure === "loseDelete") assert.equal(info.published, 2);
      assert.equal(state.creates, 1);
    },
  );
}
