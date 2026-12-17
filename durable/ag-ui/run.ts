import { EventType as E, type AGUIEvent } from "@ag-ui/core";
import { serverTool, type Batch, type Change, type Transcript } from "./transcript.ts";

function live({ message, item }: Change): AGUIEvent[] {
  if (!message) return [];
  const messageId = message.id;
  if (message.role === "tool") {
    return [
      {
        type: E.TOOL_CALL_RESULT,
        messageId,
        role: "tool",
        toolCallId: message.toolCallId,
        content: message.content,
        metadata: {
          ...serverTool,
          "weave:outcome": item.kind === "toolEnded" ? item.outcome : message.content,
        },
      },
    ];
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    const [{ id: toolCallId, function: fn }] = message.toolCalls;
    return [
      {
        type: E.TOOL_CALL_START,
        toolCallId,
        toolCallName: fn.name,
        parentMessageId: messageId,
        metadata: serverTool,
      },
      { type: E.TOOL_CALL_ARGS, toolCallId, delta: fn.arguments },
      { type: E.TOOL_CALL_END, toolCallId, metadata: serverTool },
    ];
  }
  if (item.kind !== "assistant" && item.kind !== "question") return [];
  const delta = item.kind === "question" ? item.question : item.text;
  return delta
    ? [
        { type: E.TEXT_MESSAGE_START, messageId, role: "assistant" },
        { type: E.TEXT_MESSAGE_CONTENT, messageId, delta },
        { type: E.TEXT_MESSAGE_END, messageId },
      ]
    : [];
}

export const failure = (code: string, message: string): AGUIEvent => ({ type: E.RUN_ERROR, code, message });

// A run is a finite observer. Nothing here dispatches a native command, even
// when consuming a complete replay of tool calls after a transport failure.
export class Run {
  readonly view: Transcript;
  readonly turnId: string;
  readonly runId: string;
  #done = false;
  #started = false;
  #observed = false;
  #resuming?: string;

  constructor(view: Transcript, runId: string, turnId: string, resuming?: string) {
    this.view = view;
    this.runId = runId;
    this.turnId = turnId;
    this.#resuming = resuming;
  }

  get done() {
    return this.#done;
  }

  #snapshot(): AGUIEvent {
    return { type: E.MESSAGES_SNAPSHOT, messages: this.view.messages };
  }

  start(): AGUIEvent[] {
    if (this.#started) throw Error("Run already started");
    this.#started = true;
    return [
      {
        type: E.RUN_STARTED,
        threadId: this.view.threadId,
        runId: this.runId,
        metadata: { "weave:turn": this.turnId },
      },
      this.#snapshot(),
      ...this.#state(),
    ];
  }

  update({ changes }: Batch): AGUIEvent[] {
    if (!this.#started) throw Error("Start the run first");
    if (this.done) return [];
    const events: AGUIEvent[] = [];
    let snapshot = false;
    for (const c of changes) {
      if (c.turnId === this.turnId) events.push(...live(c));
      if (c.message && (c.turnId !== this.turnId || c.message.role === "user")) snapshot = true;
    }
    if (snapshot) events.push(this.#snapshot());
    return [...events, ...this.#state()];
  }

  #state(): AGUIEvent[] {
    const { view, turnId, runId } = this;
    const { threadId, pending } = view;
    const state: AGUIEvent = { type: E.STATE_SNAPSHOT, snapshot: view.snapshot };
    const terminal = (event: AGUIEvent): AGUIEvent[] => {
      this.#done = true;
      return [state, event];
    };
    const outcome = view.outcome(turnId);
    if (outcome) {
      if (view.uncertain(turnId))
        return terminal(failure("unknown", "Operation outcome unknown. Check the original receipt."));
      if (outcome.kind !== "completed")
        return terminal(
          failure(outcome.kind, outcome.kind === "failed" ? outcome.message : "Turn " + outcome.kind),
        );
      return terminal({ type: E.RUN_FINISHED, threadId, runId, outcome: { type: "success" } });
    }
    if (pending?.turnId === turnId && pending.interrupt.id !== this.#resuming)
      return terminal({
        type: E.RUN_FINISHED,
        threadId,
        runId,
        outcome: { type: "interrupt", interrupts: [pending.interrupt] },
      });
    if (view.known(turnId)) this.#observed = true;
    else if (this.#observed || view.state.closed) return terminal(failure("cancelled", "Turn withdrawn"));
    return [state];
  }
}

// A read-only connect replaces the view without manufacturing another input
// or claiming an active turn is finished.
export function history(view: Transcript, runId: string): AGUIEvent[] {
  const { threadId, pending } = view;
  return [
    { type: E.RUN_STARTED, threadId, runId, metadata: { "weave:history": true } },
    { type: E.MESSAGES_SNAPSHOT, messages: view.messages },
    { type: E.STATE_SNAPSHOT, snapshot: view.snapshot },
    {
      type: E.RUN_FINISHED,
      threadId,
      runId,
      outcome: pending ? { type: "interrupt", interrupts: [pending.interrupt] } : { type: "success" },
    },
  ];
}
