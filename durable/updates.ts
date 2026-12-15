import type { EntryRecord } from "@earendil-works/pi-durable";
import type { Peer, Update } from "./legacy.ts";
const text = (text: string) => ({ type: "text", text });

// Only committed entries enter the Weave journal. A reconnect may replay the
// entire unfinished turn. Its entry and part IDs are stable across processes.
export function publish(
  entry: Pick<EntryRecord, "id" | "model"> & Partial<Pick<EntryRecord, "kind" | "data">>,
  peer: Pick<Peer, "update">,
) {
  if (entry.kind === "weave.steer") {
    const data = entry.data as { tag: number; text: string };
    peer.update({ steer: data.tag }, { sessionUpdate: "user_message_chunk", content: text(data.text) });
  }
  let part = 0;
  const send = (update: Update) => peer.update({ event: entry.id + "/" + part++ }, update);
  const message = (value: string) => send({ sessionUpdate: "agent_message_chunk", content: text(value) });
  for (const m of entry.model ?? []) {
    if (m.role === "assistant") {
      if (["aborted", "error"].includes(m.stopReason)) {
        message("[Interrupted model attempt. Partial output is incomplete.]\n");
      }
      for (const block of m.content) {
        if (block.type === "text") message(block.text);
        if (block.type === "toolCall") {
          send({
            sessionUpdate: "tool_call",
            toolCallId: block.id,
            title: block.name,
            status: "in_progress",
            kind: "other",
            rawInput: block.arguments,
          });
        }
      }
    }
    if (m.role === "toolResult") {
      send({
        sessionUpdate: "tool_call_update",
        toolCallId: m.toolCallId,
        status: m.isError ? "failed" : "completed",
        content: m.content.filter((b) => b.type === "text").map((content) => ({ type: "content", content })),
      });
    }
  }
}
