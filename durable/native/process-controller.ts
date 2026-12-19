// Adapt Pi's private tool, approval and cancellation protocol to the
// same plans, admission checks and control operations as paired clients.
import type { ProcessAction, ProcessInfo } from "../../protocol/thread/v2.ts";
import { digest } from "../compute/proposal.ts";
import { checked, inaccessible } from "../processes/contract.ts";
import { Processes } from "../processes/index.ts";
import type { AgentRequest, Preview, ProcessPort } from "./processes.ts";
import type { Operation, Receipt, Resolve } from "./types.ts";

const failed = (text: string): Receipt => ({ state: "failed", text });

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
      const { plan, info } = await this.plan(
        { ...origin, inputNotice: "Pi can send input until you take control" },
        request,
      );
      return {
        id: plan.id,
        approval: plan.approval,
        summary: plan.summary,
        confirm: true,
        tree: info.tree,
        revision: info.revision,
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
    return { ...(job ? { id: job.info.id } : {}), summary: summary(action, job?.info), confirm, approval };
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
      if (!preview) return failed("Process access or input control changed");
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
        const result = await this.action(threadId, action);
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
        return failed("Process control unavailable. Check state, input control and budget.");
      }
    }
    if (!approved || !pinned.id) return failed(inaccessible);
    let job;
    try {
      job = await this.start(threadId, pinned.id, pinned.approval, {
        first: start,
        cancellation: cancel ? "Originating turn stopped" : undefined,
        operation: op,
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== inaccessible) throw error;
      if (cancel) return { state: "cancelled" };
      return start ? failed("Original Process approval unavailable") : { state: "unknown" };
    }
    if (job.info.state === "conflict") return { state: "unknown" };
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
