// Public Weave operations, independent of the app, transport and Pi.
// Each consumer supplies its own trusted caller. Arguments never select a role.
import type { Cursor, Body, Item } from "../thread/v2.ts";

const string = { type: "string", minLength: 1 } as const;
const boolean = { type: "boolean" } as const;
const threadId = { ...string, pattern: "^wt-[A-Za-z0-9_-]{22}$" };
const after = {
  type: "object",
  properties: {
    generation: string,
    entryId: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  required: ["generation", "entryId"],
  additionalProperties: false,
} as const;
type Field = typeof string | typeof boolean | typeof after;
type Outputs = {
  identity:
    | { caller: "person"; dispatcherId: string; device: { id: string; name: string } | null }
    | { caller: "agent"; threadId: string; turnId?: string; home: string | null };
  created: { key: string; threadId: string };
  managed: { accepted: true; threadId: string; key: string; generation: string };
  threadIds: { threadIds: string[] };
  snapshot: {
    threadId: string;
    state: Extract<Body, { kind: "state" }>;
    lastAssistant: string | null;
    request: Extract<Item, { kind: "question" | "toolProposed" }> | null;
  };
  stream: Extract<Body, { kind: "state" | "entry" }>;
  receipt: { accepted: true; threadId: string; turnId: string; generation: string; key: string };
};
function operation<
  const R extends keyof Outputs,
  const P extends Record<string, Field>,
  const O extends (keyof P)[] = [],
>(
  description: string,
  access: "self" | "read" | "command" | "decision" | "owner",
  output: R,
  properties: P,
  optional?: O,
) {
  const required = Object.keys(properties).filter((k) => !optional?.includes(k)) as Exclude<
    keyof P,
    O[number]
  >[];
  return {
    description,
    access,
    output,
    input: { type: "object", properties, required, additionalProperties: false },
  };
}

const key = { ...string, description: "Unique command key. Reuse with identical arguments on retry." };
const generation = {
  ...string,
  description: "Only act on this incarnation of the Thread. Pin it when retrying.",
};
export const operations = {
  whoami: operation("Identify the authenticated caller and its context.", "self", "identity", {}),
  "thread.list": operation("List native Threads in scope.", "self", "threadIds", {}),
  "thread.create": operation("Create a Thread without a home or compute.", "command", "created", { key }),
  "thread.setHome": operation(
    "Assign or move the home Session.",
    "owner",
    "managed",
    { threadId, sessionId: string, key, generation },
    ["generation"],
  ),
  "thread.detachHome": operation(
    "Detach the home without stopping work.",
    "owner",
    "managed",
    { threadId, key, generation },
    ["generation"],
  ),
  "thread.close": operation(
    "Stop work permanently. History stays readable.",
    "owner",
    "managed",
    { threadId, key, generation },
    ["generation"],
  ),
  "thread.inspect": operation("Read the live state and pending request.", "read", "snapshot", { threadId }),
  "thread.events": operation(
    "Replay public entries and state as JSON lines. Follow stays attached.",
    "read",
    "stream",
    { threadId, after, follow: boolean },
    ["after", "follow"],
  ),
  "thread.prompt": operation(
    "Queue text. The key also identifies the new turn.",
    "command",
    "receipt",
    { threadId, text: string, key, generation },
    ["generation"],
  ),
  "thread.steer": operation(
    "Add guidance to one active turn.",
    "command",
    "receipt",
    { threadId, turnId: string, text: string, key, generation },
    ["generation"],
  ),
  "thread.cancel": operation(
    "Stop one turn.",
    "command",
    "receipt",
    { threadId, turnId: string, key, generation },
    ["generation"],
  ),
  "thread.answer": operation(
    "Answer a pending question.",
    "decision",
    "receipt",
    { threadId, turnId: string, requestId: string, text: string, key, generation },
    ["generation"],
  ),
  "thread.decide": operation(
    "Allow or deny a specific proposal on its original target.",
    "decision",
    "receipt",
    { threadId, turnId: string, requestId: string, allow: boolean, key, generation },
    ["generation"],
  ),
};

export type Method = keyof typeof operations;
/** A stream yields one result per event. */
export type Output<M extends Method> = Outputs[(typeof operations)[M]["output"]];
type ValueOf<F> = F extends typeof after ? Cursor : F extends typeof boolean ? boolean : string;
type Input<M extends Method> = (typeof operations)[M]["input"];
type Fields<M extends Method> = { [K in keyof Input<M>["properties"]]: ValueOf<Input<M>["properties"][K]> };
export type Args<M extends Method> = Partial<Fields<M>> &
  Pick<Fields<M>, Input<M>["required"][number] & keyof Fields<M>>;
export type Call = { [M in Method]: { method: M; args: Args<M> } }[Method];

export const childMethods = [
  "thread.list",
  "thread.create",
  "thread.inspect",
  "thread.prompt",
  "thread.cancel",
] as const;
// A delegated mutation must never infer a generation from whichever
// incarnation happens to reply at execution time.
type ChildMethod = (typeof childMethods)[number];
export type ChildCall = {
  [M in ChildMethod]: { method: M; args: Required<Args<M>> };
}[ChildMethod];
export function catalog(caller: "person" | "agent" | "parent") {
  return (Object.keys(operations) as Method[])
    .filter(
      (name) =>
        caller === "person" ||
        operations[name].access === "self" ||
        (caller === "parent" && childMethods.some((m) => m === name)),
    )
    .map((name) => {
      const op = operations[name];
      if (caller === "parent" && (name === "thread.prompt" || name === "thread.cancel")) {
        return { name, ...op, input: { ...op.input, required: Object.keys(op.input.properties) } };
      }
      return { name, ...op };
    });
}
