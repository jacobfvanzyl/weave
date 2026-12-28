import type { Cursor, ToolOutcome, TurnOutcome } from "../../protocol/thread/v2.ts";
import type { Batch, Change } from "../ag-ui/transcript.ts";

type Entry = { cursor: Cursor; turnId: string };
export type Message = Entry & {
  role: "you" | "steer" | "question" | "answer" | "agent" | "incomplete" | "notice";
  text: string;
};
export type Tool = Entry & {
  kind: "tool";
  name: string;
  summary: string;
  status: "waiting" | "pending" | "running" | "denied" | "interrupted" | ToolOutcome;
  decision?: "allowed" | "denied";
  edit?: { cursor: Cursor; path: string };
};
export type Activity = Tool | (Entry & { kind: "progress"; text: string });

const outcome = (end: TurnOutcome) => {
  switch (end.kind) {
    case "completed":
      return "";
    case "cancelled":
      return "Stopped";
    case "failed":
      return end.message;
    case "interrupted":
      return "Interrupted";
  }
};

// Derived from complete AG-UI Transcript batches. The projection is disposable
// and contains no private tool payloads, transport handles or UI components.
export class History {
  messages: Message[] = [];
  activity: Activity[] = [];
  progress = "";
  #tools = new Map<string, Tool>();
  #requests = new Map<string, Tool>();
  #latest = new Map<string, string>();
  #candidate?: Change;
  #head?: Cursor;

  apply({ changes, state }: Batch) {
    if (
      state.head.generation !== this.#head?.generation ||
      changes[0]?.cursor.entryId <= this.#head.entryId ||
      state.head.entryId < this.#head.entryId
    ) {
      this.messages = [];
      this.activity = [];
      this.#candidate = undefined;
      this.#tools.clear();
      this.#requests.clear();
      this.#latest.clear();
    }
    this.#head = state.head;
    for (const change of changes) {
      const { item, turnId, cursor } = change;
      const message = (role: Message["role"], text: string) => {
        // Never show an earlier update as a reply to a newer question or steer.
        this.#latest.delete(turnId);
        this.messages.push({ role, text, turnId, cursor });
      };
      // Only the assistant entry directly before the boundary can be a
      // reply. Never promote a transient snapshot or an earlier tool update.
      const previous = this.#candidate;
      if (previous?.item.kind === "assistant") {
        const entry = { cursor: previous.cursor, turnId: previous.turnId, text: previous.item.text };
        const end = turnId === previous.turnId && item.kind === "turnEnded" ? item.outcome : undefined;
        if (end?.kind === "completed") this.messages.push({ role: "agent", ...entry });
        else if (end?.kind === "failed") this.messages.push({ role: "incomplete", ...entry });
        else this.activity.push({ kind: "progress", ...entry });
        this.#candidate = undefined;
      }
      switch (item.kind) {
        case "input":
        case "steer":
          message(
            item.kind === "input" ? "you" : "steer",
            [item.text, ...(item.attachments ?? []).map((file) => "Attached · " + file.name)].join("\n"),
          );
          break;
        case "question":
          message("question", item.question);
          break;
        case "answer": {
          if (item.answer.kind === "text") message("answer", item.answer.text);
          else {
            const tool = this.#requests.get(item.requestId);
            if (tool && tool.turnId === turnId) {
              tool.decision = item.answer.allow ? "allowed" : "denied";
              tool.status = item.answer.allow ? "pending" : "denied";
            }
            this.#requests.delete(item.requestId);
          }
          break;
        }
        case "assistant":
          this.#candidate = change;
          this.#latest.set(turnId, item.text);
          break;
        case "toolProposed": {
          const tool: Tool = {
            kind: "tool",
            cursor,
            turnId,
            name: item.tool,
            summary: item.summary,
            status: item.approvalId ? "waiting" : "pending",
          };
          this.#tools.set(item.callId, tool);
          if (item.approvalId) this.#requests.set(item.approvalId, tool);
          this.activity.push(tool);
          break;
        }
        case "toolStarted":
        case "toolEnded": {
          const tool = this.#tools.get(item.callId);
          if (!tool || tool.turnId !== turnId) break;
          if (item.kind === "toolStarted") tool.status = "running";
          else {
            tool.status = item.outcome;
            if (item.edit) tool.edit = { path: item.edit, cursor };
            this.#tools.delete(item.callId);
            if (item.outcome === "unknown")
              message("notice", "Operation outcome unknown. Check Activity before trying again.");
          }
          break;
        }
        case "turnEnded": {
          this.#latest.delete(turnId);
          for (const [id, tool] of this.#tools) {
            if (tool.turnId !== turnId) continue;
            if (tool.decision !== "denied") tool.status = "interrupted";
            this.#tools.delete(id);
          }
          for (const [id, tool] of this.#requests) if (tool.turnId === turnId) this.#requests.delete(id);
          const text = outcome(item.outcome);
          if (text) message("notice", text);
          break;
        }
      }
    }
    this.progress = state.active ? state.partial || this.#latest.get(state.active) || "" : "";
  }
}
