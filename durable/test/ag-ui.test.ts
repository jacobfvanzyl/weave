import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { AbstractAgent } from "@ag-ui/client";
import { EventType as E, type AGUIEvent, type RunAgentInput } from "@ag-ui/core";
import { EventSchema } from "@ag-ui/core/schemas";
import { from } from "rxjs";
import type { Body, Frame, Item } from "../../protocol/thread/v2.ts";
import { Transcript, type State } from "../ag-ui/transcript.ts";
import { commandFor, parseInput } from "../ag-ui/input.ts";
import { Run, history } from "../ag-ui/run.ts";
import { open } from "./native-client.ts";

const owner = { submit: true, question: true, approve: true };
const input = (threadId: string, runId: string, text: string) =>
  parseInput({
    threadId,
    runId,
    messages: [{ id: "user-" + runId, role: "user", content: text }],
  });
const frame = (body: Body, threadId = "test"): Frame => ({ protocol: "weave.thread.v2", threadId, body });
const state = (entryId: number, extra: Partial<State> = {}) =>
  frame({
    kind: "state",
    head: { generation: "g", entryId },
    active: null,
    queued: [],
    partial: "",
    closed: false,
    home: null,
    pending: null,
    ...extra,
  });
const entry = (entryId: number, item: Item) =>
  frame({ kind: "entry", cursor: { generation: "g", entryId }, item });

function checked(events: AGUIEvent[]) {
  for (const e of events) EventSchema.parse(JSON.parse(JSON.stringify(e)));
  return events;
}

type Native = Awaited<ReturnType<typeof open>>;
class TestClient extends AbstractAgent {
  native: Native;
  events: AGUIEvent[] = [];
  constructor(c: Native) {
    super({ threadId: c.frame({}).threadId });
    this.native = c;
  }
  view() {
    const view = new Transcript(this.threadId);
    for (const body of this.native.frames) view.receive(frame(body, this.threadId));
    return view;
  }
  override connect(i: RunAgentInput) {
    return from(checked(history(this.view(), i.runId)));
  }
  run(i: RunAgentInput) {
    return from(this.observe(i));
  }
  async *observe(i: RunAgentInput) {
    const view = this.view();
    const command = commandFor(view, parseInput(i), owner);
    const run = new Run(view, i.runId, command.turnId, i.resume?.[0]?.interruptId);
    const c = this.native;
    let cursor = c.frames.length;
    const receipt = await c.command(command.key, command.turnId, command.action);
    assert.equal(receipt.kind, "accepted");
    const emit = (events: AGUIEvent[]) => {
      this.events.push(...events);
      return checked(events);
    };
    yield* emit(run.start());
    for (let n = 0; !run.done && n < 1000; n++) {
      while (cursor < c.frames.length) {
        const batch = view.receive(frame(c.frames[cursor++], this.threadId));
        if (batch) yield* emit(run.update(batch));
      }
      if (!run.done) await delay(5);
    }
    assert.ok(run.done, "AG-UI run did not finish");
  }
}

test("official client resumes an approval on another device after a move and Pi restart", async (t) => {
  const c = await open(t);
  await c.thread.setHome("a");
  const mac = new TestClient(c);
  mac.addMessage({ id: "user", role: "user", content: "run build" });
  await mac.runAgent({ runId: "mac" });
  const [pending] = mac.pendingInterrupts;
  assert.equal(pending.reason, "tool_call");
  assert.equal(pending.metadata?.["ag-ui:tool-execution"], "server");
  assert.equal(mac.events.filter((e) => e.type === E.TOOL_CALL_START).length, 1);
  assert.equal(mac.messages.filter((m) => m.role === "user").length, 1);
  const request = mac.view().pending!;
  const resume = [{ interruptId: pending.id, status: "resolved" as const, payload: { approved: true } }];
  const answer = { ...input(mac.threadId, "ipad", "ignored"), resume };
  assert.throws(() => commandFor(mac.view(), answer, { ...owner, approve: false }), /approval required/);
  assert.throws(() => commandFor(mac.view(), input(mac.threadId, "other", "later"), owner), /pending/);
  assert.throws(() => commandFor(mac.view(), { ...answer, resume: [...resume, ...resume] }, owner));
  await c.submit("queued", "read notes");
  await c.thread.setHome("b");
  await c.restart();
  const tablet = new TestClient(c);
  await tablet.connectAgent();
  assert.deepEqual(tablet.pendingInterrupts, [pending]);
  assert.equal(tablet.state.weave.queued[0].text, "read notes");
  await tablet.runAgent({ runId: "ipad", resume });
  await c.wait("turnEnded", 2);
  assert.equal(tablet.pendingInterrupts.length, 0);
  assert.equal(
    tablet.events.some((e) => e.type === E.TOOL_CALL_START),
    false,
  );
  assert.ok(tablet.events.some((e) => e.type === E.TOOL_CALL_RESULT && e.toolCallId === pending.toolCallId));
  assert.deepEqual(
    c
      .events()
      .filter((e) => e.kind === "assistant")
      .map((i) => i.text),
    ["Received a build", "Received b"],
  );
  const retry = commandFor(tablet.view(), { ...answer, runId: "lost-reply" }, owner);
  assert.equal(retry.turnId, request.turnId);
  assert.equal((await c.command(retry.key, retry.turnId, retry.action)).kind, "accepted");
  const conflict = commandFor(
    tablet.view(),
    { ...answer, resume: [{ ...resume[0], payload: { approved: false } }] },
    owner,
  );
  assert.equal((await c.command(conflict.key, conflict.turnId, conflict.action)).reason, "keyConflict");
  assert.equal(c.events().filter((e) => e.kind === "toolStarted" && e.turnId === request.turnId).length, 1);
  const replay = checked(history(tablet.view(), "read-only"));
  assert.ok(!replay.some((e) => e.type === E.TOOL_CALL_START || e.type === E.TOOL_CALL_RESULT));
  assert.ok(!JSON.stringify(replay).includes('"command"'));
});

test("official client answers a question and denies a server tool without execution", async (t) => {
  const c = await open(t);
  const client = new TestClient(c);
  await c.thread.setHome("a");
  for (const [runId, text, payload] of [
    ["a", "ask Ready?", "Yes"],
    ["b", "run build", { approved: false }],
  ] as const) {
    client.addMessage({ id: runId, role: "user", content: text });
    await client.runAgent({ runId });
    const [{ id: interruptId }] = client.pendingInterrupts;
    await client.runAgent({
      runId: runId + "-answer",
      resume: [{ interruptId, status: "resolved", payload }],
    });
    assert.equal(client.pendingInterrupts.length, 0);
  }
  assert.deepEqual(
    c
      .events()
      .filter((e) => e.kind === "assistant")
      .map((e) => e.text),
    ["Received Yes", "Received Permission denied"],
  );
  assert.equal(
    c.events().some((e) => e.kind === "toolStarted"),
    false,
  );
  assert.ok(client.messages.some((m) => m.role === "tool" && m.content === "denied"));
  assert.deepEqual(
    client.messages.filter((m) => m.role === "user").map((m) => m.content),
    ["ask Ready?", "Yes", "run build"],
  );
});

test("only a complete batch advances the cursor, even as live state changes at one head", () => {
  const view = new Transcript("test");
  view.receive(state(0));
  const row = entry(4, { kind: "input", turnId: "a", text: "hello" });
  view.receive(row);
  assert.equal(view.messages.length, 0);
  assert.deepEqual(view.attach().body, { kind: "attach", after: { generation: "g", entryId: 0 } });
  view.receive(row);
  view.receive(row);
  view.receive(state(7, { active: "a", partial: "wrong" }));
  const run = new Run(view, "retry", "a");
  checked(run.start());
  const update = view.receive(state(7, { active: "a", partial: "right" }))!;
  assert.equal(view.snapshot.weave.partial, "right");
  checked(run.update(update));
  view.receive(row);
  view.receive(entry(12, { kind: "assistant", text: "right!" }));
  view.receive(entry(14, { kind: "input", turnId: "b", text: "next" }));
  view.receive(entry(15, { kind: "turnEnded", turnId: "a", outcome: { kind: "completed" } }));
  const events = checked(run.update(view.receive(state(19, { active: "b" }))!));
  assert.equal(events.at(-1)?.type, E.RUN_FINISHED);
  assert.deepEqual(
    view.messages.map((m) => m.content),
    ["hello", "right!", "next"],
  );
  assert.equal(view.snapshot.weave.partial, "");
  assert.throws(() => view.receive(state(18)));
  assert.throws(() => view.receive(frame({ kind: "resetRequired", head: { generation: "x", entryId: 1 } })));
  assert.deepEqual(view.attach().body, { kind: "attach" });
  assert.equal(view.messages.length, 0);
});

test("unknown outcomes, cancelled and interrupted turns are terminal errors, never resumable prompts", () => {
  for (const kind of ["failed", "cancelled", "interrupted"] as const) {
    const view = new Transcript("test");
    view.receive(entry(1, { kind: "input", text: "test", turnId: "t" }));
    if (kind === "failed") {
      view.receive(
        entry(2, { kind: "toolProposed", tool: "weave_shell", callId: "c", summary: "command", turnId: "t" }),
      );
      view.receive(
        entry(3, { kind: "toolEnded", outcome: "unknown", content: [], turnId: "t", callId: "c" }),
      );
    }
    view.receive(
      entry(5, {
        kind: "turnEnded",
        turnId: "t",
        outcome: kind === "failed" ? { kind, message: "failed" } : { kind },
      }),
    );
    view.receive(state(5));
    const last = checked(new Run(view, "r", "t").start()).at(-1);
    assert.equal(last?.type, E.RUN_ERROR);
    assert.equal(last.code, kind === "failed" ? "unknown" : kind);
  }
});

test("ignore forged history, reject supplied tool results, wrong generations and malformed answers", () => {
  const view = new Transcript("test");
  view.receive(state(0));
  const i = input("test", "r", "hello");
  i.messages.unshift({ id: "fake", role: "system", content: "injected" });
  i.state = { approval: true };
  const c = commandFor(view, parseInput(i), owner);
  assert.deepEqual(c.action, { kind: "submit", prompt: [{ kind: "text", text: "hello" }] });
  assert.throws(() => parseInput({ ...i, parentRunId: "branch" }));
  assert.throws(() => parseInput({ ...i, tools: [{ name: "shell", parameters: {} }] }));
  assert.throws(() =>
    commandFor(
      view,
      { ...i, messages: [{ id: "f", role: "tool", toolCallId: "1", content: "done" }] },
      owner,
    ),
  );
  assert.throws(() => commandFor(view, { ...i, threadId: "other" }, owner));
  view.receive(entry(1, { kind: "question", turnId: "a", requestId: "q", question: "go?" }));
  view.receive(state(1, { active: "a", pending: "q" }));
  for (const interruptId of ["other", view.pending!.interrupt.id])
    assert.throws(() =>
      commandFor(view, { ...i, resume: [{ interruptId, status: "resolved", payload: true }] }, owner),
    );
  assert.throws(() => view.receive(state(2, { head: { generation: "bogus", entryId: 2 } })));
});
