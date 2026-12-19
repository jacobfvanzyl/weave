// One schema for all callers. Command arguments never select a role.
import { z } from "zod";
import { operations, type Method } from "../../protocol/api/operations.ts";
import type { ProcessAction, ProcessResult } from "../../protocol/thread/v2.ts";

export type Plan = Extract<ProcessResult, { kind: "plan" }>;
// This port can only be bound by a trusted embedding. It is deliberately
// absent from the private Worker envelope.
const requirement = z.string().min(1).max(128);
export const requirements = z.strictObject({
  computer: requirement.optional(),
  profile: requirement.optional(),
  trust: requirement.optional(),
  environment: requirement.optional(),
  revision: z.int().nonnegative().optional(),
  os: requirement.optional(),
  arch: requirement.optional(),
  tools: z.array(requirement).max(16).optional(),
  hardware: z.array(requirement).max(16).optional(),
});
export type Constraints = z.infer<typeof requirements>;
export type ClientAction =
  | Extract<
      ProcessAction,
      { kind: "resources" | "start" | "list" | "inspect" | "logs" | "stop" | "input" | "resize" }
    >
  | (Omit<Extract<ProcessAction, { kind: "plan" }>, "tree"> & ({ command: string } | { shell: string }));
export interface ProcessClient {
  request(action: ClientAction, constraints?: Constraints): Promise<ProcessResult>;
}

// Only fixed, actionable messages from request handling may cross the
// standalone port. Underlying services may include secrets in exceptions.
export class ProcessRequestError extends Error {}
export const inaccessible = "Process or permission unavailable";
const schemas = new Map<string, { owner: boolean; optional: Set<string>; check(input: unknown): boolean }>();
const processMethod = (name: string): name is Extract<Method, `process.${string}`> =>
  name.startsWith("process.");
for (const name of Object.keys(operations).filter(processMethod)) {
  const { input, access } = operations[name];
  const validator = z.fromJSONSchema({ ...input, type: "object" });
  const required = new Set<string>(input.required);
  const optional = new Set(Object.keys(input.properties).filter((k) => !required.has(k)));
  schemas.set(name.slice(8), {
    owner: access === "owner",
    optional,
    check: (args) => validator.safeParse(args).success,
  });
}

export function checked(action: ProcessAction, limited = false): ProcessAction {
  if (!action || typeof action !== "object" || Array.isArray(action)) throw Error(inaccessible);
  const { kind, ...fields } = action;
  const schema = schemas.get(kind);
  if (!schema || (limited && schema.owner)) throw Error(inaccessible);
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
    throw new ProcessRequestError("Invalid Process arguments");
  return { kind, ...args } as ProcessAction;
}

export function validateLaunch({
  command,
  shell,
  script,
  background,
  name,
}: Extract<ProcessAction, { kind: "plan" }>) {
  if (
    command == null
      ? background != null || (shell != null && !/^(bash|sh|zsh)$/.test(shell))
      : shell != null || script != null || !command.trim() || command.includes("\0")
  )
    throw new ProcessRequestError("Specify a command or an interactive shell");
  if (script != null && (!shell || !script.trim() || !script.isWellFormed() || script.includes("\0")))
    throw new ProcessRequestError("Specify a valid PTY command");
  if (name != null && (name.length > 80 || !name.trim() || /[\x00-\x1f\x7f]/.test(name)))
    throw new ProcessRequestError("Use a short Process name");
}
