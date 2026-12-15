import { defineDoc, defineDocFamily, LiveDoc, InboxDoc } from "@earendil-works/pi-durable";
import { canonical, validCommand, visible } from "./protocol.mjs";

const latest = {
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => true,
};
const Policy = defineDoc({ ...latest, kind: "weave.thread", initial: () => ({}) });
const Receipt = defineDocFamily({ ...latest, kind: "weave.receipt", family: true, initial: () => ({}) });

export function bind(s, threadId, settings) {
  if (!s.generation)
    Object.assign(s, {
      threadId,
      settings,
      generation: crypto.randomUUID(),
      home: null,
      tree: null,
      closed: false,
    });
  if (s.threadId !== threadId || canonical(s.settings) !== canonical(settings))
    throw Error("Cannot change the identity or model grant of an existing Thread");
}

function terminal(turn, sub, settings, answer) {
  const failed = (message) => ({ kind: "failed", message });
  if (turn.uncertain) return failed("Operation outcome unknown. Check the original receipt.");
  if (turn.cancel) return { kind: "cancelled" };
  if (answer?.model?.[0]?.stopReason === "length") return failed("Model output limit reached.");
  if (sub.status === "done") return { kind: "completed" };
  return failed(turn.spent >= settings.requests ? "Request limit reached." : "Model turn failed.");
}

// Keep only policy for the current run. Pi may start the next follow-up in
// the same commit that settled the previous input. Use the submission ID,
// never the order of watch notifications, to bind a turn to its budget.
export async function session(tx, root, change) {
  const s = await tx.doc(Policy, root.id);
  const live = await tx.doc(LiveDoc, root.id);
  const inbox = await tx.doc(InboxDoc, root.id);
  const entries = [];
  const append = (item) => entries.push({ turnId: s.turn.id, ...item });
  const current = live.run?.inputs[0];
  let input;
  if (current && current !== s.turn?.submission) {
    const sub = await tx.submission(current);
    input = await tx.entry(sub.entry);
    // A steer placed at a final boundary gets another Pi generation but
    // retains the same Weave turn, including its remaining request budget.
    if (input.data.kind === "steer" && s.turn?.id === input.data.turnId) s.turn.submission = current;
  }
  if (s.turn && s.turn.submission !== current) {
    const sub = await tx.submission(s.turn.submission);
    const answer = sub.answer ? await tx.entry(sub.answer) : undefined;
    append({ kind: "turnEnded", outcome: terminal(s.turn, sub, s.settings, answer) });
    delete s.turn;
  }
  if (current && !s.turn) {
    s.turn = { id: input.data.turnId, submission: current, spent: 0 };
  }
  if (live.tools?.length) {
    for (const item of inbox.items) if (item.entry.data.kind === "steer") item.mode = "steer";
  }
  const value = await change(s, { append, live, inbox, tx, root });
  for (const data of entries) await tx.appendEntry(root.id, { kind: "weave.event", data });
  return value;
}

function withdraw(tx, inbox, index) {
  const [item] = inbox.items.splice(index, 1);
  tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
}

export function close(s, { tx, inbox }) {
  s.closed = true;
  while (inbox.items.length) withdraw(tx, inbox, 0);
  if (s.turn) s.turn.cancel = true;
}

export async function admit(s, { tx, root, append, live, inbox }, command, hash) {
  const { generation, key, turnId, action } = command;
  const reject = (reason) => ({ kind: "rejected", key, reason });
  const accepted = { kind: "accepted", key };
  if (generation !== s.generation) return reject("staleGeneration");
  if (!validCommand(command)) return reject("invalid");
  const prior = await tx.doc(Receipt, root.id, key, null);
  if (prior.hash) return prior.hash === hash ? accepted : reject("keyConflict");
  if (s.closed) return reject("forbidden");
  const submit = action.kind === "submit";
  const t = s.turn;
  const queued = inbox.items.findIndex(
    (i) => i.entry.data.kind === "input" && i.entry.data.turnId === turnId,
  );
  if (submit) {
    if (await tx.submissionByRequest(root.id, "turn/" + turnId)) return reject("staleTurn");
  } else if (action.kind === "cancel" && queued >= 0) {
    withdraw(tx, inbox, queued);
  } else {
    if (!t || t.id !== turnId || t.cancel) return reject("staleTurn");
    if (action.kind === "cancel") {
      t.cancel = true;
      for (let i = inbox.items.length - 1; i >= 0; i--)
        if (inbox.items[i].entry.data.kind === "steer") withdraw(tx, inbox, i);
    }
    if (action.kind === "answer") {
      const c = t.call;
      if (c?.requestId !== action.requestId || c.answer) return reject("requestClosed");
      if (action.answer.kind !== (c.name === "weave_ask" ? "text" : "decision")) return reject("invalid");
      c.answer = action.answer;
      append({ kind: "answer", requestId: c.requestId, answer: action.answer });
    }
  }
  if (submit || action.kind === "steer") {
    await root.admit(tx, {
      type: "input",
      requestId: submit ? "turn/" + turnId : "steer/" + key,
      content: action.prompt.map((p) => p.text).join("\n"),
      whenBusy: submit ? "followUp" : "steer",
      ...(submit ? { onAbort: "keep" } : { whenIdle: "reject" }),
      entry: { kind: "weave.input", data: { kind: submit ? "input" : "steer", turnId } },
    });
    // Pi consumes steers AND a follow-up at a final boundary. While a
    // generation can still end, put the steer first in Pi's one-at-a-time
    // follow-ups. A tool boundary promotes it back to an ordinary steer.
    if (!submit && !live.tools?.length) {
      const item = inbox.items.pop();
      item.mode = "followUp";
      const index = inbox.items.findIndex((i) => i.entry.data.kind === "input");
      inbox.items.splice(index < 0 ? inbox.items.length : index, 0, item);
    }
  }
  prior.hash = hash;
  return accepted;
}

export async function snapshot(tx, root) {
  const s = await tx.doc(Policy, root.id);
  const live = await tx.doc(LiveDoc, root.id);
  const inbox = await tx.doc(InboxDoc, root.id);
  const current = live.run?.inputs[0];
  const input = current && (await tx.entry((await tx.submission(current)).entry));
  const c = s.turn?.submission === current && s.turn?.call;
  return {
    kind: "state",
    head: { generation: s.generation, entryId: (await tx.latestEntryId(root.id)) ?? 0 },
    closed: s.closed,
    active: input?.data.turnId ?? null,
    queued: inbox.items.map((i) => ({ ...i.entry.data, text: i.content })),
    pending: c?.requestId && !c.answer && !s.turn.cancel ? c.requestId : null,
    partial: visible(live.generation?.message),
  };
}
