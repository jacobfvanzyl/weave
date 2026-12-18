import type { Thread } from "../native/thread.ts";
import { protocol } from "../native/protocol.ts";
import type { Body } from "../../protocol/thread/v2.ts";
import type { View } from "../native/types.ts";
import type { Job, Progress } from "./schedules.ts";

// Internal, unprivileged client. It can only submit this turn. It cannot
// answer a question, change resources or approve its own tool.
export async function submit(thread: Thread, job: Required<Job>): Promise<Progress> {
  const { id, thread: threadId, head, prompt } = job;
  const command: Body = {
    kind: "command",
    generation: head.generation,
    key: id,
    turnId: id,
    action: { kind: "submit", prompt: [{ kind: "text", text: prompt }] },
  };
  const rejected: Progress = { accepted: false, outcome: { kind: "failed", message: "Trigger refused" } };
  const request = { protocol, threadId, body: command };
  if (JSON.stringify(request).length > 128 * 1024) return rejected;
  const result: Progress = { accepted: job.accepted };
  let invalid = false,
    pending = false;
  let closed = false;
  const view: View = {
    attach(value) {
      this.attached = value;
    },
    send({ body }) {
      switch (body.kind) {
        case "accepted":
          result.accepted = body.key === id;
          break;
        case "resetRequired":
        case "rejected":
          invalid = true;
          break;
        case "state":
          closed = body.closed;
          pending = body.active === id || body.queued.some((item) => item.turnId === id);
          break;
        case "entry":
          if (body.item.kind === "turnEnded" && body.item.turnId === id) result.outcome = body.item.outcome;
      }
    },
  };
  const replay = () => thread.receive({ protocol, threadId, body: { kind: "attach", after: head } }, view);
  await replay();
  if (invalid) return rejected;
  if (!result.accepted) {
    if (closed && !result.outcome) return rejected;
    await thread.receive(request, view);
    if (!result.accepted) return rejected;
    await replay();
  }
  if (!pending && !result.outcome) result.outcome = { kind: "cancelled" };
  return result;
}
