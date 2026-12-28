import { failures } from "./interactive.ts";
import { savedBody } from "./publications.ts";
import type {
  Conversation,
  EntryRecord,
  LiveState,
  SubmissionId,
  SubmissionRecord,
  Tx,
} from "@earendil-works/pi-durable";
import type {
  Body,
  Item,
  Queued,
  Rejection,
  TurnOutcome,
  TemplateVersion,
} from "../../protocol/thread/v2.ts";
import type { Grant, Append, Inference, PolicyState, Services, Settings, Snapshot, Turn } from "./types.ts";
import { threadChoices } from "./selection.ts";
import type { Incoming } from "./protocol.ts";
import { configure, defineDoc, defineDocFamily, LiveDoc, InboxDoc } from "@earendil-works/pi-durable";
import { canonical } from "../../compute/canonical.ts";
import { validCommand, visible } from "./protocol.ts";
import { outputLimit } from "./model.ts";

const latest = {
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => true,
} as const;
const Policy = defineDoc({ ...latest, kind: "weave.thread", initial: () => ({}) as PolicyState });
const Receipt = defineDocFamily({
  ...latest,
  kind: "weave.receipt",
  family: true,
  initial: () => ({}) as { hash?: string },
});

// Reconnect can check a lost acknowledgement without resubmitting a command.
// An absent receipt alone is never permission to repeat an operation.
export async function checkReceipt(
  tx: Tx,
  root: Conversation,
  generation: string,
  key: string,
  hash: string,
) {
  if ((await tx.doc(Policy, root.id)).generation !== generation) return "staleGeneration";
  const prior = await tx.doc(Receipt, root.id, key, null);
  return !prior.hash ? "missing" : prior.hash === hash ? "accepted" : "keyConflict";
}

export function bind(
  s: PolicyState,
  threadId: string,
  settings: PolicyState["settings"],
  legacy?: Grant["legacyBudget"],
) {
  // Upgrade only a matching local coding grant, in the same transaction
  // as opening Pi. Never relax a separate Template or application budget.
  if (legacy && settings.requests === null && s.generation && s.settings.requests !== null) {
    const old = { ...settings, requests: legacy.requests, tokens: legacy.tokens };
    const template = s.template;
    if (
      s.threadId !== threadId ||
      settings.placement !== "local" ||
      s.application ||
      canonical(s.settings) !== canonical(old) ||
      (template &&
        (template.id !== "coding@1" ||
          template.definition.requests !== old.requests ||
          template.definition.tokens !== old.tokens))
    )
      throw Error("Cannot upgrade this Thread grant");
    s.settings = settings;
    if (template) {
      template.definition.requests = null;
      template.definition.tokens = null;
    }
    if (s.inference && "output" in s.inference) delete s.inference.output;
    if (s.standing) s.standing = s.standing.replace("\n\n" + legacy.instruction, "");
  }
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

function terminal(turn: Turn, sub: SubmissionRecord, settings: Settings, answer?: EntryRecord): TurnOutcome {
  const failed = (message: string): TurnOutcome => ({ kind: "failed", message });
  if (turn.uncertain) return failed("Operation outcome unknown. Check the original receipt.");
  if (turn.cancel) return { kind: "cancelled" };
  if (turn.allowanceExhausted) return failed("Application allowance exhausted.");
  // The subscription guard aborts the stream before Pi has an answer.
  // Recognize only our fixed error, never publish an arbitrary provider detail.
  if (
    (sub.reason === "model_error" && sub.detail === outputLimit) ||
    (answer?.model?.[0]?.role === "assistant" && answer.model[0].stopReason === "length")
  )
    return failed(outputLimit);
  if (settings.requests === null && sub.reason === "model_error") {
    for (const message of Object.values(failures)) if (sub.detail === message) return failed(message);
  }
  if (sub.status === "done") return { kind: "completed" };
  return failed(
    settings.requests !== null && turn.spent >= settings.requests
      ? "Request limit reached."
      : "Model turn failed.",
  );
}

// Keep only policy for the current run. Pi may start the next follow-up in
// the same commit that settled the previous input. Use the submission ID,
// never the order of watch notifications, to bind a turn to its budget.
type InputData = Omit<Queued, "text"> & { text?: string };
type Inbox = {
  items: {
    id: SubmissionId;
    mode: "steer" | "followUp";
    content: string | import("./resources.ts").Picks["content"];
    entry: { kind: string; data: InputData };
  }[];
};
export type Session = { tx: Tx; root: Conversation; append: Append; live: LiveState; inbox: Inbox };
export type Change<T> = (s: PolicyState, pi: Session) => T | Promise<T>;

export async function activate(tx: Tx, root: Conversation, s: PolicyState, choice: Inference) {
  await configure(tx, root.id, {
    model: { provider: s.settings.model.provider, modelId: choice.model },
    thinkingLevel: choice.effort,
  });
  s.inference!.current = choice;
  delete s.inference!.next;
}

export async function session<T>(tx: Tx, root: Conversation, change: Change<T>): Promise<T> {
  const s = await tx.doc(Policy, root.id);
  const live = await tx.doc(LiveDoc, root.id);
  const inbox = (await tx.doc(InboxDoc, root.id)) as Inbox;
  const entries: Item[] = [];
  const append: Append = (item) => entries.push({ turnId: s.turn!.id, ...item });
  const current = live.run?.inputs[0];
  let input;
  if (current && current !== s.turn?.submission) {
    const sub = await tx.submission(current);
    input = (await tx.entry(sub!.entry!))!.data as InputData;
    // A steer placed at a final boundary gets another Pi generation but
    // retains the same Weave turn, including its remaining request budget.
    if (input.kind === "steer" && s.turn?.id === input.turnId) s.turn.submission = current;
  }
  if (s.turn && s.turn.submission !== current) {
    const sub = (await tx.submission(s.turn.submission))!;
    const answer = sub.answer ? await tx.entry(sub.answer) : undefined;
    const requests = s.template?.definition.requests ?? s.settings.requests;
    append({ kind: "turnEnded", outcome: terminal(s.turn, sub, { ...s.settings, requests }, answer) });
    delete s.turn;
    // A continuation or steer retains its turn. Activate only after the
    // previous turn settles, even if Pi already placed the next input.
    if (s.inference?.next) await activate(tx, root, s, { ...s.inference.next });
  }
  if (current && !s.turn) {
    s.turn = { id: input!.turnId, submission: current, spent: 0 };
  }
  if (live.tools?.length) {
    for (const item of inbox.items) if (item.entry.data.kind === "steer") item.mode = "steer";
  }
  const value = await change(s, { append, live, inbox, tx, root });
  for (const data of entries) await tx.appendEntry(root.id, { kind: "weave.event", data });
  return value;
}

function withdraw(tx: Tx, inbox: Inbox, index: number) {
  const [item] = inbox.items.splice(index, 1);
  tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
}

export function close(s: PolicyState, { tx, inbox }: Session) {
  s.closed = true;
  while (inbox.items.length) withdraw(tx, inbox, 0);
  if (s.turn) s.turn.cancel = true;
}

export async function admit(
  s: PolicyState,
  pi: Session,
  command: Incoming,
  hash: string,
  owner?: Services,
  template?: TemplateVersion,
  transfers?: import("./resources.ts").Transfers,
  blocked = false,
  queuedOnly = false,
): Promise<Body> {
  const { tx, root, append, live, inbox } = pi;
  const { generation, key } = command;
  const reject = (reason: Rejection): Body => ({ kind: "rejected", key, reason });
  const accepted: Body = { kind: "accepted", key };
  if (generation !== s.generation) return reject("staleGeneration");
  if (command.kind === "manage" && !owner) return reject("forbidden");
  const prior = await tx.doc(Receipt, root.id, key, null);
  if (prior.hash) return prior.hash === hash ? accepted : reject("keyConflict");
  if (s.closed) return reject("forbidden");
  if (s.application && command.kind === "manage" && command.change.kind !== "close")
    return reject("forbidden");
  if (command.kind === "manage") {
    const { change } = command;
    if (change.kind === "close") close(s, pi);
    else if (change.kind === "useResources") {
      if (!owner?.resources) return reject("forbidden");
      const menu = await threadChoices(s, owner, change.tree).catch(() => null);
      if (!menu || change.expected !== menu.revision) return reject("invalid");
      if (change.choice === "inherit") delete s.selected;
      else {
        const selected = menu.options.find((o) => o.id === change.choice);
        if (!selected) return reject("forbidden");
        s.selected = selected;
      }
      // Advancing the private head invalidates both devices' views without
      // publishing the person's inventory or modifying an in-flight call.
      s.selectionKey = crypto.randomUUID();
      await tx.appendEntry(root.id, { kind: "weave.resources", data: { id: change.choice } });
    } else if (change.kind === "useTemplate") {
      if (s.turn || live.run || inbox.items.length || change.expected !== (s.template?.id ?? null))
        return reject("invalid");
      if (!template || template.id !== change.template) return reject("forbidden");
      await tx.appendEntry(root.id, {
        kind: "weave.template",
        data: { from: change.expected, to: template.id },
      });
      s.template = template;
    } else if (change.kind === "detachHome") s.home = null;
    else {
      if (!change.sessionId || !owner?.session(change.sessionId)) return reject("invalid");
      s.home = change.sessionId;
    }
    prior.hash = hash;
    return accepted;
  }
  if (!validCommand(command)) return reject("invalid");
  const { action, turnId } = command;
  // Return an existing receipt before checking current policy. Never park a
  // new prompt for later transmission when inference has been disabled.
  if (blocked && (action.kind === "submit" || action.kind === "steer")) return reject("inferenceBlocked");
  const submit = action.kind === "submit";
  const t = s.turn;
  const queued = inbox.items.findIndex(
    (i) => i.entry.data.kind === "input" && i.entry.data.turnId === turnId,
  );
  // Removing a follow-up must never stop a turn that has already started.
  if (queuedOnly && (action.kind !== "cancel" || queued < 0)) return reject("staleTurn");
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
    const multipart = action.prompt.some((p) => p.kind === "attachment");
    const picks = multipart && owner && !s.application ? transfers?.picks(action.prompt) : undefined;
    if (multipart && !picks) return reject("invalid");
    // Commit file authority in exactly the same Pi transaction as the input.
    // No tool can address a staged file by its name, path or digest.
    const records = [];
    for (const ref of picks?.originals ?? []) {
      const record = await tx.doc(savedBody, root.id, "pick/" + ref.id, null);
      if (record.body) return reject("invalid");
      records.push({ record, ref });
    }
    picks?.publish?.();
    for (const { record, ref } of records) record.body = JSON.stringify(ref);
    await root.admit(tx, {
      type: "input",
      requestId: submit ? "turn/" + turnId : "steer/" + key,
      content: picks?.content ?? action.prompt.map((p) => (p.kind === "text" ? p.text : "")).join("\n"),
      whenBusy: submit ? "followUp" : "steer",
      ...(submit ? { onAbort: "keep" as const } : { whenIdle: "reject" as const }),
      entry: {
        kind: "weave.input",
        data: {
          kind: submit ? "input" : "steer",
          turnId,
          ...(records.length ? { objects: true } : {}),
          ...(picks ? { text: picks.text, attachments: picks.attachments } : {}),
        },
      },
    });
    // Pi consumes steers AND a follow-up at a final boundary. While a
    // generation can still end, put the steer first in Pi's one-at-a-time
    // follow-ups. A tool boundary promotes it back to an ordinary steer.
    if (!submit && !live.tools?.length) {
      const item = inbox.items.pop()!;
      item.mode = "followUp";
      const index = inbox.items.findIndex((i) => i.entry.data.kind === "input");
      inbox.items.splice(index < 0 ? inbox.items.length : index, 0, item);
    }
  }
  prior.hash = hash;
  return accepted;
}

export async function snapshot(tx: Tx, root: Conversation) {
  const s = await tx.doc(Policy, root.id);
  const live = await tx.doc(LiveDoc, root.id);
  const inbox = (await tx.doc(InboxDoc, root.id)) as Inbox;
  const current = live.run?.inputs[0];
  const input = current && (await tx.entry((await tx.submission(current))!.entry!));
  const c = s.turn?.submission === current ? s.turn?.call : undefined;
  const state: Snapshot = {
    kind: "state",
    head: { generation: s.generation, entryId: (await tx.latestEntryId(root.id)) ?? 0 },
    closed: s.closed,
    home: s.home,
    ...(s.application ? { application: { ...s.application } } : {}),
    ...(s.template ? { template: s.template.id } : {}),
    active: (input?.data as InputData | undefined)?.turnId ?? null,
    queued: inbox.items.map((i) => ({
      kind: i.entry.data.kind,
      turnId: i.entry.data.turnId,
      text: typeof i.content === "string" ? i.content : (i.entry.data.text ?? ""),
    })),
    pending: c?.requestId && !c.answer && !s.turn!.cancel ? c.requestId : null,
    partial: visible(live.generation?.message),
  };
  return { state, question: c?.name === "weave_ask", selectedTree: s.selected?.tree };
}
