import { fingerprint } from "../../compute/canonical.ts";
import { compile } from "@earendil-works/pi-schema";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { Frame, Item, Protocol, Action, Queued } from "../../protocol/thread/v2.ts";
import schema from "../../protocol/thread/thread.v2.schema.json" with { type: "json" };
import type { Command, View } from "./types.ts";

export const protocol: Protocol = "weave.thread.v2";
// Validate the envelope before admission. An invalid action gets a keyed
// rejection, so leave its contents to validCommand below.
const envelope = compile({ ...schema, $defs: { ...schema.$defs, Action: {} } });
export type Incoming =
  | (Omit<Command, "action"> & { action: unknown })
  | Extract<Frame["body"], { kind: "manage" }>;
type Envelope = Omit<Frame, "body"> & { body: Exclude<Frame["body"], Command> | Incoming };
const actionSchema = compile({ $defs: schema.$defs, $ref: "#/$defs/Action" });
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function validate(frame: unknown, threadId: string, view: View, maxFrame = 128 * 1024) {
  if (
    !frame ||
    typeof frame !== "object" ||
    JSON.stringify(frame).length > maxFrame ||
    !envelope.check(frame)
  )
    throw Error("Invalid envelope");
  const { body, threadId: target } = frame as Envelope;
  if (target !== threadId) throw Error("Invalid envelope");
  if (body.kind === "attach") {
    if (body.after && !id(body.after.generation)) throw Error("Invalid cursor");
    return body;
  }
  if (body.kind === "resource") {
    if (!view.attached || !view.owner || !id(body.key) || body.key.length > 128)
      throw Error("Expected attached owner");
    return body;
  }
  if ((body.kind !== "command" && body.kind !== "manage") || !view.attached || !id(body.key))
    throw Error("Expected attached command");
  return body;
}
export function validCommand(c: Extract<Incoming, { kind: "command" }>): c is Command {
  if (!id(c.turnId) || !actionSchema.check(c.action)) return false;
  const a = c.action as Action;
  if (a.kind === "submit" || a.kind === "steer")
    return (
      a.prompt.length > 0 &&
      a.prompt.every((p) => (p.kind === "text" ? id(p.text) : id(p.id) && id(p.mediaType)))
    );
  if (a.kind === "answer") return id(a.requestId) && (a.answer.kind === "decision" || id(a.answer.text));
  return true;
}
export async function digest(c: Incoming) {
  return fingerprint(c.kind === "manage" ? { change: c.change } : { turnId: c.turnId, action: c.action });
}

export function visible(message?: { content: readonly { type: string; text?: string }[] }) {
  return (
    message?.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("") ?? ""
  );
}

// Pi entries are private. Only these fields belong on the wire, including
// during catch-up. In particular never send raw tool arguments or thinking.
export function project(entry: EntryRecord): Item | undefined {
  if (entry.kind === "weave.event") return entry.data as Item;
  const message = entry.model?.[0];
  if (entry.kind === "weave.input" && typeof message?.content === "string")
    return { ...(entry.data as Queued), text: message.content };
  if (entry.kind === "weave.input" && message?.role === "user" && typeof message.content !== "string") {
    const { kind, text, attachments, turnId } = entry.data as Extract<Item, { kind: "input" | "steer" }>;
    return { kind, text, turnId, attachments };
  }
  if (message?.role === "assistant") {
    const text = visible(message);
    if (text) return { kind: "assistant", text };
  }
}
