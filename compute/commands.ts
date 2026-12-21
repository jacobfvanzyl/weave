// One named launch for paired devices and OAuth callers. Explicit plans
// remain internal receipts. The grant authority can still suspend a launch.
import { z } from "zod";
import { commandOperations } from "./contract/operations.ts";
import type {
  CommandAction,
  CommandResult,
  ComputeGrant,
  ProcessAction,
  ProcessResult,
} from "./contract/wire.ts";
import type { ExternalAction, ExternalResult } from "./processes/grants/index.ts";
import type { Constraints } from "./processes/contract.ts";
import { commandInfo, computerOnly as local } from "./processes/commands.ts";

export interface CommandPort {
  scope: { id: string };
  person(action: ProcessAction, constraints?: Constraints, checkout?: string): Promise<ProcessResult>;
  external(id: string, action: ExternalAction, checkout?: string): Promise<ExternalResult>;
  currentRevision(checkout: string): Promise<number>;
}

const validators = new Map<string, (raw: unknown) => CommandAction>();
for (const [name, op] of Object.entries(commandOperations)) {
  const kind = name.slice("compute.".length);
  const schema = z.fromJSONSchema({ ...op.input, type: "object" });
  const required = new Set<string>(op.input.required);
  validators.set(kind, (raw) => {
    const { kind: _, ...fields } = raw as CommandAction;
    const args = Object.fromEntries(
      Object.entries(fields).filter(
        ([k, v]) => v != null || required.has(k) || !Object.hasOwn(op.input.properties, k),
      ),
    );
    schema.parse(args);
    return { kind, ...args } as CommandAction;
  });
}

export function parseCommand(raw: CommandAction): CommandAction {
  const parse = raw && validators.get(raw.kind);
  if (!parse || Array.isArray(raw)) throw Error("Invalid command action");
  const a = parse(raw);
  if (
    new TextEncoder().encode(JSON.stringify(a)).length > 12000 ||
    ("computer" in a && a.computer != null && !/^[a-zA-Z0-9_.-]{1,128}$/.test(a.computer)) ||
    ("id" in a && !/^wp-[\w-]{22}$/.test(a.id)) ||
    ("key" in a && a.key != null && (!a.key.trim() || a.key.length > 256 || !a.key.isWellFormed())) ||
    ("tree" in a && a.tree != null && (!a.tree || a.tree === local.id)) ||
    ("waitMs" in a && a.waitMs != null && (a.waitMs < 0 || a.waitMs > 10000)) ||
    ("revision" in a &&
      a.revision != null &&
      (!a.tree || !Number.isSafeInteger(a.revision) || a.revision < 1)) ||
    (a.kind === "exec" && (!a.command.trim() || !a.command.isWellFormed() || a.command.includes("\0"))) ||
    (a.kind === "input" && (!a.text || !a.text.isWellFormed()))
  )
    throw Error("Invalid command arguments");
  return a;
}

export function refused(message: string): CommandResult {
  return { kind: "refused", message };
}

type Action = Exclude<CommandAction, { kind: "inventory" | "attachments" | "detach" | "attach" }>;
const live = new Set(["queued", "starting", "running", "stopping", "publishing"]);

export async function command(
  service: CommandPort,
  action: Action,
  grant?: ComputeGrant,
  checkout = service.scope.id,
  starting?: () => void,
): Promise<CommandResult> {
  const call = (a: ProcessAction, constraints?: Constraints) =>
    grant
      ? service.external(
          grant.id,
          (constraints ? { ...a, requirements: constraints } : a) as ExternalAction,
          checkout,
        )
      : service.person(a, constraints, checkout);
  if (action.kind === "commands") {
    const result = await call({ kind: "list", before: action.before });
    if (result.kind !== "list") throw Error();
    return {
      kind: "commands",
      commands: result.processes
        .filter((p) => !action.computer || p.computer === action.computer)
        .map(commandInfo),
      before: result.before,
    };
  }
  let key: string | undefined;
  let id: string;
  let wait = 0;
  if (action.kind === "exec") {
    key = action.key ?? crypto.randomUUID();
    const args = action.pty ? { shell: "bash", script: action.command } : { command: action.command };
    const constraints: Constraints = { computer: action.computer };
    if (checkout === local.id) constraints.revision = 0;
    else if (action.revision != null) constraints.revision = action.revision;
    else if (grant?.personal) constraints.revision = await service.currentRevision(checkout);
    else if (grant && grant.policy.permissions.some((p) => p === "readFiles" || p === "editFiles"))
      return refused("Read weave_tree and pass its head.revision with this command.");
    const plan = await call({ kind: "plan", key, ...args }, constraints);
    if (plan.kind !== "plan") throw Error();
    id = plan.id;
    starting?.();
    const start = await call({ kind: "start", id, approval: plan.approval });
    if (start.kind === "waiting")
      return {
        kind: "waiting",
        id,
        message: "Review the request in Weave Home → Awaiting your approval or weave compute approvals.",
      };
    if (start.kind === "denied") return refused("The owner declined this command.");
    if (start.kind !== "status") throw Error();
    wait = action.waitMs ?? (action.pty ? 0 : 2500);
    if (!wait || (grant && !grant.policy.permissions.includes("inspect")))
      return {
        kind: "execution",
        key,
        info: commandInfo(start.process),
        output: [],
        next: 0,
        gap: false,
        screen: null,
      };
  } else {
    id = action.id;
    if (action.kind === "wait") wait = action.waitMs ?? 5000;
  }
  const until = Date.now() + wait;
  const observe = action.kind === "exec" || action.kind === "wait" || action.kind === "status";
  const query: ProcessAction = observe
    ? { kind: "inspect", id }
    : action.kind === "output"
      ? { ...action, kind: "logs" }
      : action;
  let reply = await call(query);
  // Waiting never owns execution. The durable alarm advances it even if the
  // transport disappears, and holds no client connection or caller secret.
  while (wait && reply.kind === "status" && live.has(reply.process.state) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, until - Date.now())));
    reply = await call(query);
  }
  if (
    (action.kind === "exec" || action.kind === "wait") &&
    (!grant || grant.policy.permissions.includes("logs"))
  )
    reply = await call({ kind: "logs", id });
  if (reply.kind !== "status" && reply.kind !== "logs") throw Error();
  const page = reply.kind === "logs" ? reply : { output: [], next: 0, gap: false, screen: null };
  return {
    kind: "execution",
    info: commandInfo(reply.process),
    ...(key ? { key } : {}),
    output: page.output,
    next: page.next,
    gap: page.gap,
    screen: page.screen,
  };
}
