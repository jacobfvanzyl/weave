import type { Interrupt, Message } from "@ag-ui/core";
import type { Body, Cursor, Frame, Item, TurnOutcome } from "../../protocol/thread/v2.ts";

export type State = Extract<Body, { kind: "state" }>;
type Entry = Extract<Body, { kind: "entry" }>;
export type Request = {
  turnId: string;
  requestId: string;
  interrupt: Interrupt;
};
export type Change = { cursor: Cursor; item: Item; message?: Message; turnId: string };
export type Batch = { state: State; changes: Change[] };

// Pi's entry ID space includes private records. Never use array positions
// as durable IDs, or expose the gaps as a count of missed messages.
const id = (...parts: (number | string)[]) => JSON.stringify(parts);
const valid = (c: Cursor) => c.generation && Number.isSafeInteger(c.entryId) && c.entryId >= 0;
export const serverTool = { "ag-ui:tool-execution": "server" };

export function submittedTurn(runId: string, messageId: string) {
  return "ag-ui/" + id(runId, messageId);
}

function originalId(turnId: string) {
  if (!turnId.startsWith("ag-ui/")) return;
  try {
    const pair: unknown = JSON.parse(turnId.slice(6));
    if (Array.isArray(pair) && pair.length === 2 && pair.every((s) => typeof s === "string"))
      return pair[1] as string;
  } catch {
    // Native callers can choose their own opaque turn IDs.
  }
}

// A disposable view of a single authenticated v2 stream. No Pi documents,
// transport, dispatch callbacks or second persistent journal.
export class Transcript {
  readonly threadId: string;
  #state?: State;
  #batch: Entry[] = [];
  #turn?: string;
  #messages: Message[] = [];
  #requests = new Map<string, Request>();
  #interrupts = new Map<string, Request>();
  #ends = new Map<string, TurnOutcome>();
  #inputs = new Set<string>();
  #processes = new Map<string, string>();
  #unknown = new Set<string>();

  constructor(threadId: string) {
    this.threadId = threadId;
  }

  get state() {
    if (!this.#state) throw Error("Attach before using a Thread");
    return this.#state;
  }

  get pending() {
    const { pending, active } = this.state;
    return pending && active ? this.#requests.get(id(active, pending)) : undefined;
  }

  request(interruptId: string) {
    return this.#interrupts.get(interruptId);
  }

  get messages() {
    return this.#messages.slice();
  }

  get snapshot() {
    const { head, closed, home, active, queued, partial } = this.state;
    return {
      weave: {
        head,
        ...(this.state.application ? { application: this.state.application } : {}),
        ...(this.state.template ? { template: this.state.template } : {}),
        closed,
        home,
        active,
        queued,
        partial,
        pending: this.pending?.interrupt ?? null,
        processes: Object.fromEntries(this.#processes),
      },
    };
  }

  outcome(turnId: string) {
    return this.#ends.get(turnId);
  }

  uncertain(turnId: string) {
    return this.#unknown.has(turnId);
  }

  known(turnId: string) {
    return (
      this.#inputs.has(turnId) ||
      this.state.active === turnId ||
      this.state.queued.some((q) => q.kind === "input" && q.turnId === turnId)
    );
  }

  // Only resume from the previous *complete* batch. A connection can drop
  // between any two entries, even after the last entry and before its state.
  attach(): Frame {
    this.#batch = [];
    const after = this.#state?.head;
    return {
      protocol: "weave.thread.v2",
      threadId: this.threadId,
      body: after ? { kind: "attach", after } : { kind: "attach" },
    };
  }

  receive({ protocol, threadId, body }: Frame): Batch | undefined {
    if (protocol !== "weave.thread.v2" || threadId !== this.threadId) throw Error("Wrong Thread");
    if (body.kind === "resetRequired") {
      this.#state = undefined;
      this.#batch = [];
      this.#turn = undefined;
      this.#messages = [];
      this.#requests.clear();
      this.#interrupts.clear();
      this.#ends.clear();
      this.#inputs.clear();
      this.#processes.clear();
      this.#unknown.clear();
      throw Error("Thread reset required");
    }
    if (body.kind !== "entry" && body.kind !== "state") return;
    const previous = this.#state?.head;
    const last = this.#batch.at(-1)?.cursor ?? previous;
    const cursor = body.kind === "entry" ? body.cursor : body.head;
    if (!valid(cursor) || (last && last.generation !== cursor.generation))
      throw Error("Invalid Thread cursor");
    if (body.kind === "entry") {
      if (!cursor.entryId) throw Error("Invalid Thread entry");
      if (previous && cursor.entryId <= previous.entryId) return;
      if (last && cursor.entryId === last.entryId) return;
      if (last && cursor.entryId < last.entryId) throw Error("Out of order Thread entry");
      this.#batch.push(body);
      return;
    }
    if (last && cursor.entryId < last.entryId) throw Error("Invalid Thread head");
    const changes = this.#batch.map((entry) => this.#append(entry));
    this.#batch = [];
    this.#state = body;
    if (body.pending && !this.pending) throw Error("Missing public request");
    return { state: body, changes };
  }

  #append({ item, cursor }: Entry): Change {
    const { generation, entryId } = cursor;
    const messageId = "weave/" + id(generation, entryId);
    const turnId = item.kind === "assistant" ? this.#turn : item.turnId;
    if (!turnId) throw Error("Missing preceding input");
    const request = (requestId: string, fields: Omit<Interrupt, "id">) => {
      const interrupt = { ...fields, id: id(this.threadId, generation, turnId, requestId) };
      const entry = { turnId, requestId, interrupt };
      this.#requests.set(id(turnId, requestId), entry);
      this.#interrupts.set(interrupt.id, entry);
    };
    let message: Message | undefined;
    switch (item.kind) {
      case "input":
      case "steer": {
        this.#turn = turnId;
        this.#inputs.add(turnId);
        const source = item.kind === "input" && originalId(turnId);
        message = { id: source || messageId, role: "user", content: item.text };
        break;
      }
      case "assistant":
        message = { id: messageId, role: "assistant", content: item.text };
        break;
      case "question":
        request(item.requestId, {
          reason: "input_required",
          message: item.question,
          responseSchema: { type: "string", minLength: 1 },
        });
        message = { id: messageId, role: "assistant", content: item.question };
        break;
      case "answer": {
        if (item.answer.kind === "text") message = { id: messageId, role: "user", content: item.answer.text };
        else if (!item.answer.allow) {
          // A denial settles the task before dispatch, so there won't be a
          // toolEnded entry. An approval alone never implies execution.
          const call = this.#requests.get(id(turnId, item.requestId))?.interrupt.toolCallId;
          if (call)
            message = { id: messageId, role: "tool", toolCallId: call, content: "denied", error: "denied" };
        }
        break;
      }
      case "toolProposed":
        if (item.approvalId)
          request(item.approvalId, {
            reason: "tool_call",
            message: item.summary,
            toolCallId: item.callId,
            metadata: serverTool,
            responseSchema: {
              type: "object",
              required: ["approved"],
              additionalProperties: false,
              properties: { approved: { type: "boolean" } },
            },
          });
        message = {
          id: messageId,
          role: "assistant",
          toolCalls: [
            {
              id: item.callId,
              type: "function",
              function: { name: item.tool, arguments: JSON.stringify({ summary: item.summary }) },
            },
          ],
        };
        break;
      case "toolStarted":
        if (item.processId) this.#processes.set(item.callId, item.processId);
        break;
      case "toolEnded":
        if (item.outcome === "unknown") this.#unknown.add(turnId);
        message = {
          id: messageId,
          role: "tool",
          toolCallId: item.callId,
          content: item.content.find((p) => p.kind === "text")?.text ?? item.outcome,
          ...(item.outcome === "succeeded" ? {} : { error: item.outcome }),
        };
        break;
      case "turnEnded":
        this.#ends.set(turnId, item.outcome);
        break;
    }
    if (message) this.#messages.push(message);
    return { cursor, turnId, item, message };
  }
}
