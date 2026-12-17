import type { RunAgentInput } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import type { Action, Answer, Body } from "../../protocol/thread/v2.ts";
import { submittedTurn, type Transcript } from "./transcript.ts";

type Command = Extract<Body, { kind: "command" }>;
export type Access = { submit: boolean; question: boolean; approve: boolean };
export class InputError extends Error {}

const identifier = (s: string) => s.length > 0 && s.length <= 512;
const invalid = (message: string): never => {
  throw new InputError(message);
};

export function parseInput(raw: unknown): RunAgentInput {
  const parsed = RunAgentInputSchema.safeParse(raw);
  if (!parsed.success) return invalid("Invalid run input");
  const { threadId, runId, tools, parentRunId, protocolVersion } = parsed.data;
  if (!identifier(threadId) || !identifier(runId) || parentRunId !== undefined)
    return invalid("Expected a Thread and an independent run ID");
  if (protocolVersion !== undefined && !/^1\.\d+$/.test(protocolVersion))
    return invalid("Unsupported protocol version");
  if (tools.length) return invalid("Client tools require an approved Binding");
  return parsed.data;
}

// The authenticated caller and current native view are supplied by the
// transport. Client-supplied history, state and forwarded properties have
// no authority. Only the final new user message or a bound answer enters Pi.
export function commandFor(view: Transcript, input: RunAgentInput, access: Access): Command {
  const { threadId, runId, messages, resume } = input;
  if (threadId !== view.threadId) return invalid("Wrong Thread");
  const generation = view.state.head.generation;
  const expected: unknown = input.state?.weave?.head?.generation;
  if (expected !== undefined && generation !== expected) return invalid("Stale Thread generation");
  const command = (turnId: string, key: string, action: Action): Command => ({
    kind: "command",
    generation,
    key,
    turnId,
    action,
  });
  if (resume?.length) {
    if (resume.length !== 1) return invalid("Expected one pending request");
    const [{ interruptId, status, payload }] = resume;
    const request = view.request(interruptId);
    if (!request) return invalid("Unknown interrupt");
    // The receipt check at the authority must also run after a lost reply.
    // A retry with a different AG-UI run ID still answers the same request.
    const { turnId, requestId, interrupt } = request;
    let answer: Answer;
    if (interrupt.reason === "tool_call") {
      if (!access.approve) return invalid("Owner approval required");
      if (status === "cancelled" && payload === undefined) answer = { kind: "decision", allow: false };
      else if (
        status === "resolved" &&
        payload &&
        typeof payload === "object" &&
        typeof payload.approved === "boolean" &&
        Object.keys(payload).length === 1
      )
        answer = { kind: "decision", allow: payload.approved };
      else return invalid("Expected an approval decision");
    } else {
      if (!access.question) return invalid("Question access required");
      if (status !== "resolved" || typeof payload !== "string" || !payload)
        return invalid("Expected a text answer or explicit turn cancellation");
      answer = { kind: "text", text: payload };
    }
    return command(turnId, "ag-ui/answer/" + interruptId, { kind: "answer", requestId, answer });
  }
  if (!access.submit) return invalid("Submit access required");
  const last = messages.at(-1);
  if (last?.role !== "user" || !identifier(last.id) || last.id.startsWith("weave/"))
    return invalid("Expected a new user message");
  const text =
    typeof last.content === "string"
      ? last.content
      : last.content
          .map((part) => (part.type === "text" ? part.text : invalid("Only text prompts are supported")))
          .join("");
  if (!text) return invalid("Empty prompt");
  const turnId = submittedTurn(runId, last.id);
  if (view.pending && !view.known(turnId)) return invalid("Answer the pending request first");
  if (!view.known(turnId) && view.messages.some((m) => m.id === last.id))
    return invalid("Message ID already used");
  return command(turnId, "ag-ui/submit/" + runId, { kind: "submit", prompt: [{ kind: "text", text }] });
}
