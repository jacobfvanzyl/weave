const text = (text) => ({ type: "text", text });

// Only committed entries enter the Weave journal. A reconnect may replay the
// entire unfinished turn. Its entry and part IDs are stable across processes.
export function publish(entry, peer) {
  if (entry.kind === "weave.steer") {
    peer.update(
      { steer: entry.data.tag },
      { sessionUpdate: "user_message_chunk", content: text(entry.data.text) },
    );
  }
  let part = 0;
  const send = (update) => peer.update({ event: entry.id + "/" + part++ }, update);
  const message = (value) => send({ sessionUpdate: "agent_message_chunk", content: text(value) });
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
