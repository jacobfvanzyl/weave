// Adapt Pi's private tool, approval and cancellation protocol to the
// same plans, admission checks and control operations as paired clients.
import type { ProcessAction, ProcessInfo } from "../../protocol/thread/v2.ts";
import { commandInfo, computerOnly } from "../../compute/processes/commands.ts";
import { digest } from "../../compute/engine/proposal.ts";
import { checked, inaccessible } from "../../compute/processes/contract.ts";
import { Processes } from "../../compute/processes/index.ts";
import type { AgentRequest, Preview, ProcessPort } from "./processes.ts";
import type { Operation, Receipt, Resolve } from "./types.ts";

const failed = (text: string): Receipt => ({ state: "failed", text });

const controls = new Map([
  ["commands", "list"],
  ["status", "inspect"],
  ["wait", "inspect"],
  ["stop", "stop"],
  ["resize", "resize"],
  ["input", "input"],
  ["output", "logs"],
  ["extend", "extend"],
]);
function program(name: string, args: Resolve["args"]): Pick<Resolve, "name" | "args"> {
  if (name !== "weave_exec") return { name, args };
  if (
    typeof args.computer !== "string" ||
    typeof args.command !== "string" ||
    (args.pty != null && typeof args.pty !== "boolean") ||
    Object.keys(args).some((k) => !["computer", "command", "tree", "revision", "pty"].includes(k))
  )
    throw Error(inaccessible);
  return args.pty
    ? { name: "weave_terminal", args: { shell: "bash", script: args.command } }
    : { name: "weave_shell", args: { command: args.command } };
}
export function agentAction(op: Pick<Operation, "args" | "name">) {
  const { method, args = {} } = op.args;
  if (
    op.name !== "weave_api" ||
    typeof method !== "string" ||
    (!method.startsWith("process.") && !method.startsWith("compute.")) ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    "kind" in args
  )
    throw Error(inaccessible);
  if (method.startsWith("compute.")) {
    const kind = controls.get(method.slice(8));
    if (!kind) throw Error(inaccessible);
    const input = { ...args };
    if (method === "compute.wait" && "waitMs" in input) {
      if (
        typeof input.waitMs !== "number" ||
        !Number.isInteger(input.waitMs) ||
        input.waitMs < 0 ||
        input.waitMs > 10000
      )
        throw Error(inaccessible);
      delete input.waitMs;
    }
    if (kind === "list" && "computer" in input) {
      if (typeof input.computer !== "string") throw Error(inaccessible);
      delete input.computer;
    }
    return checked({ ...input, kind } as ProcessAction, true);
  }
  return checked({ ...args, kind: method.slice(8) } as ProcessAction, true);
}

function summary(action: ProcessAction, info?: ProcessInfo) {
  const description =
    "process." + action.kind + (info ? " · " + info.name + " · " + info.id + " · " + info.computer : "");
  if (action.kind === "extend")
    return (
      description +
      " · " +
      (action.hours ?? 0) +
      " hours · " +
      info?.hourMicros +
      " millionths per hour" +
      (action.keepAlive ? " · renew within the approved spending limit" : "")
    );
  return description;
}

export class NativeProcesses extends Processes implements ProcessPort {
  async #preview(origin: { caller: string; threadId: string }, request: Resolve): Promise<Preview> {
    const { threadId } = origin;
    if (!request.key) throw Error(inaccessible);
    if (request.name !== "weave_api") {
      const named = request.name === "weave_exec";
      if (
        named &&
        (request.computer !== request.args.computer ||
          (request.args.tree ?? computerOnly.id) !== request.tree)
      )
        throw Error(inaccessible);
      const { plan, info } = await this.plan(
        { ...origin, inputNotice: "Pi can send input until you take control" },
        named ? { ...request, ...program(request.name, request.args) } : request,
      );
      if (named && request.args.revision != null && request.args.revision !== info.revision)
        throw Error(inaccessible);
      return {
        id: plan.id,
        approval: plan.approval,
        summary: plan.summary,
        confirm: true,
        ...(info.tree !== computerOnly.id ? { tree: info.tree, revision: info.revision } : {}),
      };
    }
    const action = agentAction(request);
    const job = "id" in action ? this.store.read(action.id) : undefined;
    if (job && !this.allowed(threadId, job)) throw Error(inaccessible);
    const confirm = ["stop", "extend", "background"].includes(action.kind);
    if (confirm && job?.caller !== threadId) throw Error(inaccessible);
    if ("epoch" in action && (job?.info.controller !== threadId || action.epoch !== job.info.epoch))
      throw Error("Person controls input. Wait for a handoff.");
    const approval = digest([threadId, request.key, action, job?.plan.approval]);
    const title = summary(action, job?.info);
    return {
      ...(job ? { id: job.info.id } : {}),
      summary: String(request.args.method).startsWith("compute.")
        ? title.replace(/^process\.[^ ]+/, String(request.args.method))
        : title,
      confirm,
      approval,
    };
  }

  async agent(threadId: string, message: AgentRequest): Promise<Preview | Receipt> {
    const origin = this.thread(threadId);
    if (message.kind === "preview") return this.#preview(origin, message.request);
    const { operation: op, start, cancel } = message;
    const pinned = op.target.process;
    if (!pinned || op.service !== "processes") return failed(inaccessible);
    const approved = op.answer?.kind === "decision" && op.answer.allow;
    if (op.name === "weave_api") {
      const action = agentAction(op);
      const preview = await this.#preview(origin, {
        name: op.name,
        args: op.args,
        key: op.key,
        home: null,
      }).catch(() => null);
      if (!preview) return failed("Command access or input control changed");
      if (pinned.approval !== preview.approval || (preview.confirm && !approved) || cancel)
        return failed(inaccessible);
      if (
        action.kind === "plan" ||
        action.kind === "start" ||
        action.kind === "handoff" ||
        action.kind === "resources"
      )
        return failed(inaccessible);
      try {
        let result = await this.action(threadId, action);
        if (String(op.args.method).startsWith("compute.")) {
          const fields = op.args.args as Record<string, unknown> | undefined;
          if (op.args.method === "compute.wait") {
            const until = Date.now() + Number(fields?.waitMs ?? 3000);
            while (
              result.kind === "status" &&
              ["queued", "starting", "running", "stopping", "publishing"].includes(result.process.state) &&
              Date.now() < until
            ) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(until - Date.now(), 200)));
              result = await this.action(threadId, action);
            }
          }
          if (result.kind === "list")
            return {
              state: "succeeded",
              text: JSON.stringify({
                commands: result.processes
                  .filter((i) => !fields?.computer || fields.computer === i.computer)
                  .map(commandInfo),
                before: result.before,
              }),
            };
          if (result.kind !== "logs" && result.kind !== "status") return failed(inaccessible);
          const info = commandInfo(result.process);
          const page =
            result.kind === "logs"
              ? {
                  output: result.output.map(({ stream, data }) => ({
                    stream,
                    text: Buffer.from(data, "base64").toString("utf8"),
                  })),
                  gap: result.gap,
                  next: result.next,
                  screen: result.screen,
                }
              : {};
          return { state: "succeeded", text: JSON.stringify({ info, ...page }) };
        }
        const value =
          result.kind === "logs"
            ? {
                ...result,
                output: result.output.map(({ stream, data }) => ({
                  stream,
                  text: Buffer.from(data, "base64").toString("utf8"),
                })),
              }
            : result;
        return { state: "succeeded", text: JSON.stringify(value) };
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Input delivery unknown."))
          return { state: "unknown" };
        return failed("Command control unavailable. Check state, input control and budget.");
      }
    }
    if (!approved || !pinned.id) return failed(inaccessible);
    // The tool's named target is checked separately from the lowered shell
    // program. Do this before admission, including after a replay or move.
    if (op.name === "weave_exec") {
      const { info } = this.store.read(pinned.id, true);
      if (
        info.computer !== op.args.computer ||
        info.tree !== (op.args.tree ?? computerOnly.id) ||
        (op.args.revision != null && op.args.revision !== info.revision)
      )
        return failed(inaccessible);
    }
    let job;
    try {
      job = await this.start(threadId, pinned.id, pinned.approval, {
        first: start,
        cancellation: cancel ? "Originating turn stopped" : undefined,
        operation: { key: op.key, ...program(op.name, op.args) },
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== inaccessible) throw error;
      if (cancel) return { state: "cancelled" };
      return start ? failed("Original command approval unavailable") : { state: "unknown" };
    }
    if (job.info.state === "conflict") return { state: "unknown" };
    if (op.name === "weave_exec") {
      const info = commandInfo(job.info);
      if (job.receipt)
        return {
          ...job.receipt,
          text: JSON.stringify({ info, output: job.receipt.text }),
          revision: info.published ?? undefined,
        };
      if (
        !job.dispatched ||
        (job.info.mode === "command" && Date.now() - (job.info.startedAt ?? job.info.createdAt) < 2500)
      )
        return { state: "retry" };
      return { state: "succeeded", text: JSON.stringify({ info }) };
    }
    if (job.info.mode !== "command") {
      // Never report a launch when only an intent exists. A committed
      // offline ticket is itself an observable, independently stoppable job.
      if (!job.dispatched && !job.receipt) return { state: "retry" };
      if (job.info.state === "starting") return { state: "retry" };
      if (job.receipt && job.receipt.state !== "succeeded") return job.receipt;
      return { state: "succeeded", text: JSON.stringify(job.info) };
    }
    return job.receipt ?? { state: "retry" };
  }
}
