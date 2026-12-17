// Common to workerd, the local Pi authority and the Node Process service.
// The directory supplies the person role. Pi can only use the Thread port.
import { compile } from "@earendil-works/pi-schema";
import { catalog } from "../../protocol/api/operations.ts";
import type { ProcessAction, ProcessResult } from "../../protocol/thread/v2.ts";
import type { Operation, Receipt, Resolve } from "../native/types.ts";

export type Plan = Extract<ProcessResult, { kind: "plan" }>;
export type Preview = {
  summary: string;
  approval: string;
  id?: string;
  tree?: string;
  revision?: number;
  confirm: boolean;
};
export type AgentRequest =
  | { kind: "preview"; request: Resolve }
  | { kind: "execute"; operation: Operation; start: boolean; cancel: boolean };
export interface ProcessPort {
  person(action: ProcessAction): Promise<ProcessResult>;
  agent(threadId: string, request: AgentRequest): Promise<Preview | Receipt>;
}
export type Envelope =
  { role: "person"; action: ProcessAction } | { role: "agent"; threadId: string; request: AgentRequest };

export const inaccessible = "Process or permission unavailable";
const schemas = new Map<string, { owner: boolean; optional: Set<string>; check(input: unknown): boolean }>();
for (const { name, access, input } of catalog("person")) {
  if (!name.startsWith("process.")) continue;
  const validator = compile(input);
  const required = new Set<string>(input.required);
  const optional = new Set(Object.keys(input.properties).filter((k) => !required.has(k)));
  schemas.set(name.slice(8), { owner: access === "owner", optional, check: (args) => validator.check(args) });
}

export function checked(action: ProcessAction, agent = false): ProcessAction {
  if (!action || typeof action !== "object" || Array.isArray(action)) throw Error(inaccessible);
  const { kind, ...fields } = action;
  const schema = schemas.get(kind);
  if (!schema || (agent && schema.owner)) throw Error(inaccessible);
  // Rust may encode an absent option as null. Reject even null values for
  // unrecognised arguments, in particular any caller or authority field.
  const args = Object.fromEntries(
    Object.entries(fields).filter(([k, value]) => value != null || !schema.optional.has(k)),
  );
  if (!schema.check(args)) throw Error(inaccessible);
  if (
    ("key" in args && String(args.key).length > 256) ||
    ("id" in args && !/^wp-[\w-]{22}$/.test(String(args.id))) ||
    new TextEncoder().encode(JSON.stringify(args)).length > 12000
  )
    throw Error("Invalid Process arguments");
  return { kind, ...args } as ProcessAction;
}

export function agentAction(op: Pick<Operation, "args" | "name">) {
  const { method, args = {} } = op.args;
  if (
    op.name !== "weave_api" ||
    typeof method !== "string" ||
    !method.startsWith("process.") ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    "kind" in args
  )
    throw Error(inaccessible);
  return checked({ ...args, kind: method.slice(8) } as ProcessAction, true);
}
export function validateLaunch({
  command,
  shell,
  background,
  name,
}: Extract<ProcessAction, { kind: "plan" }>) {
  if (
    command == null
      ? background != null || (shell != null && !/^(bash|sh|zsh)$/.test(shell))
      : shell != null || !command.trim() || command.includes("\0")
  )
    throw Error("Specify a command or an interactive shell");
  if (name != null && (name.length > 80 || !name.trim() || /[\x00-\x1f\x7f]/.test(name)))
    throw Error("Use a short Process name");
}
