import { z } from "zod";
import type { Body } from "../../protocol/thread/v2.ts";
import type { Access } from "./input.ts";

const id = z.string().min(1).max(4096);
const text = z
  .string()
  .min(1)
  .max(96 * 1024);
export const control = z.strictObject({
  threadId: id,
  generation: id,
  key: id,
  turnId: id,
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("queue"), text }),
    z.strictObject({ kind: z.literal("steer"), text }),
    z.strictObject({ kind: z.literal("cancel") }),
  ]),
});
export type Control = z.infer<typeof control>;
export type Receipt = Extract<Body, { kind: "accepted" | "rejected" }>;
export type Rights = Access & { steer: boolean; cancel: boolean };
export const trusted: Rights = { submit: true, question: true, approve: true, steer: true, cancel: true };

export function nativeCommand(
  { key, turnId, generation, action }: Control,
  access: Rights,
): Extract<Body, { kind: "command" }> | undefined {
  if (!access[action.kind === "queue" ? "submit" : action.kind]) return;
  return {
    kind: "command",
    generation,
    key: "ag-ui/control/" + key,
    turnId,
    action:
      action.kind === "cancel"
        ? { kind: "cancel" }
        : {
            kind: action.kind === "queue" ? "submit" : "steer",
            prompt: [{ kind: "text", text: action.text }],
          },
  };
}
