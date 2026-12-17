// Browser entry point for paired devices. Transport and authentication
// stay with the Dispatcher. No HTTP bearer, model keys or tool execution.
import type { Action, Body } from "../../protocol/thread/v2.ts";
import { control, nativeCommand, trusted } from "./control.ts";
import { commandFor, parseInput } from "./input.ts";
import { Transcript } from "./transcript.ts";
export type { Change, Request } from "./transcript.ts";

export class PairedAgent extends Transcript {
  // Return a complete, retryable receipt key and command before any I/O.
  // A new interaction runs through the same parser as a remote HttpAgent.
  prepare(
    action: Action,
    turnId: string,
    runId: string = crypto.randomUUID(),
  ): Extract<Body, { kind: "command" }> {
    const threadId = this.threadId;
    const generation = this.state.head.generation;
    const input = {
      threadId,
      runId,
      tools: [],
      context: [],
      messages: [],
      state: { weave: { head: { generation } } },
    };
    if (action.kind === "answer") {
      const request = this.pending;
      if (!request || request.requestId !== action.requestId || request.turnId !== turnId)
        throw Error("The original request is no longer pending.");
      const payload =
        action.answer.kind === "decision" ? { approved: action.answer.allow } : action.answer.text;
      const resume = [{ interruptId: request.interrupt.id, status: "resolved", payload }];
      return commandFor(this, parseInput({ ...input, resume }), trusted);
    }
    const send = (command: unknown) => {
      const prepared = nativeCommand(
        control.parse({ threadId, key: runId, generation, turnId, action: command }),
        trusted,
      );
      if (!prepared) throw Error("Unavailable Thread control.");
      return prepared;
    };
    if (action.kind === "cancel") return send(action);
    // File bytes travel only over the authenticated owner connection.
    // Keep their opaque references intact, including on exact-key retries.
    if (action.prompt.some((p) => p.kind === "attachment")) {
      if (
        this.state.application ||
        !turnId ||
        !runId ||
        action.prompt.some((p) => p.kind === "attachment" && (!p.id || !p.mediaType))
      )
        throw Error("Attachments unavailable.");
      return { kind: "command", generation, key: runId, turnId, action };
    }
    const [part] = action.prompt;
    if (action.prompt.length !== 1 || part?.kind !== "text") throw Error("Expected one text prompt.");
    if (action.kind === "steer") return send({ kind: "steer", text: part.text });
    if (this.state.active) return send({ kind: "queue", text: part.text });
    const messages = [{ id: turnId, role: "user", content: part.text }];
    return commandFor(this, parseInput({ ...input, messages }), trusted);
  }
}
