// A delegated call uses the same admission path as a device, with a much
// smaller set of commands. No parent or child receives the owner's channel.
import type { ChildCall, Output } from "../../protocol/api/operations.ts";
import type { Item } from "../../protocol/thread/v2.ts";
import type { Thread } from "./thread.ts";
import type { Receipt, Snapshot, View } from "./types.ts";
import { protocol } from "./protocol.ts";

export const success = (value: unknown): Receipt => ({ state: "succeeded", text: JSON.stringify(value) });
export const unavailable = (): Receipt => ({ state: "failed", text: "Child unavailable" });

export type ChildOperation = Exclude<ChildCall, { method: "thread.list" | "thread.create" }>;

export async function control(thread: Thread, call: ChildOperation): Promise<Receipt> {
  const { threadId } = call.args;
  let state: Snapshot | undefined;
  let pending: { id: string; item: Extract<Item, { kind: "question" | "toolProposed" }> } | undefined;
  let lastAssistant: string | null = null;
  let response: Receipt | undefined;
  const view: View = {
    attach(value) {
      this.attached = value;
    },
    send({ body }) {
      if (body.kind === "state") state = body;
      if (body.kind === "entry") {
        const item = body.item;
        if (item.kind === "question") pending = { id: item.requestId, item };
        if (item.kind === "toolProposed" && item.approvalId) pending = { id: item.approvalId, item };
        if (item.kind === "assistant") lastAssistant = item.text;
      }
      if (body.kind === "rejected") response = { state: "failed", text: body.reason };
      if (body.kind === "accepted" && call.method !== "thread.inspect") {
        const turnId = call.method === "thread.prompt" ? call.args.key : call.args.turnId;
        response = success({
          threadId,
          key: body.key,
          accepted: true,
          turnId,
          generation: call.args.generation,
        } satisfies Output<"thread.prompt">);
      }
    },
  };
  if (call.method === "thread.inspect") {
    await thread.receive({ protocol, threadId, body: { kind: "attach" } }, view);
    if (!state) return unavailable();
    const snapshot: Output<"thread.inspect"> = {
      threadId,
      state,
      request: pending && pending.id === state.pending ? pending.item : null,
      lastAssistant,
    };
    return success(snapshot);
  }
  // A pinned generation allows admission without reading a transcript.
  view.attach(true);
  const action =
    call.method === "thread.prompt"
      ? { kind: "submit", prompt: [{ kind: "text", text: call.args.text }] }
      : { kind: "cancel" };
  const turnId = call.method === "thread.prompt" ? call.args.key : call.args.turnId;
  await thread.receive(
    {
      protocol,
      threadId,
      body: { kind: "command", action, turnId, key: call.args.key, generation: call.args.generation },
    },
    view,
  );
  return response ?? unavailable();
}
