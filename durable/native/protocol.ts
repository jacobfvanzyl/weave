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
  (Omit<Command, "action"> & { action: unknown }) | Extract<Frame["body"], { kind: "manage" }>;
type Envelope = Omit<Frame, "body"> & { body: Exclude<Frame["body"], Command> | Incoming };
const actionSchema = compile({ $defs: schema.$defs, $ref: "#/$defs/Action" });
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function validate(frame: unknown, threadId: string, view: View) {
  if (
    !frame ||
    typeof frame !== "object" ||
    JSON.stringify(frame).length > 128 * 1024 ||
    !envelope.check(frame)
  )
    throw Error("Invalid envelope");
  const { body, threadId: target } = frame as Envelope;
  if (target !== threadId) throw Error("Invalid envelope");
  if (body.kind === "attach") {
    if (body.after && !id(body.after.generation)) throw Error("Invalid cursor");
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
    return a.prompt.length > 0 && a.prompt.every((p) => p.kind === "text" && id(p.text));
  if (a.kind === "answer") return id(a.requestId) && (a.answer.kind === "decision" || id(a.answer.text));
  return true;
}
// Object member order isn't significant in a typed command.
export function canonical(a: unknown) {
  return JSON.stringify(a, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export async function digest(c: Incoming) {
  const bytes = new TextEncoder().encode(
    canonical(c.kind === "manage" ? { change: c.change } : { turnId: c.turnId, action: c.action }),
  );
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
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
  if (message?.role === "assistant") {
    const text = visible(message);
    if (text) return { kind: "assistant", text };
  }
}
