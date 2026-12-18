// One owner per ComputerPool, independent of every Thread, Session and view.
// Model arguments never choose a provider, caller, grant or Working Tree.
import { randomBytes } from "node:crypto";
import type { ProcessAction, ProcessInfo, ProcessResult, ResourceOption } from "../../protocol/thread/v2.ts";
import { processChoices, selection } from "../native/selection.ts";
import type { Operation, Receipt, Resolve, Selection, Service } from "../native/types.ts";
import type { ComputerPool, Policy } from "../compute/pool.ts";
import { program } from "../compute/commands.ts";
import { digest } from "../compute/proposal.ts";
import { agentAction, checked, inaccessible, validateLaunch } from "./contract.ts";
import type { AgentRequest, Plan, Preview, ProcessPort } from "./contract.ts";
import { ProcessStore, expired, planLifetime, type Job } from "./store.ts";
import { monitor, requestStop, type Context } from "./runner.ts";
import { control, list, person, type Access } from "./controls.ts";

type Options = {
  pool: ComputerPool;
  policy(caller: string, atRevision?: number): Policy;
  resources?(): { options: readonly ResourceOption[]; defaults?: Selection };
  // Resolve personal defaults or a Thread's binding even without a home.
  select(caller: string, request: Resolve): Selected | null | Promise<Selected | null>;
  // Optional access for a different, explicitly chosen Thread.
  canHandOff?(threadId: string, process: ProcessInfo): boolean;
  now?: () => number;
  pollMs?: number;
};
// An asynchronous selection may observe a revision on another authority.
// Keep that observation local to one proposal, even with concurrent plans.
type Selected = Selection & { atRevision?: number };
type Launch = Extract<ProcessAction, { kind: "plan" }>;
const failed = (text: string): Receipt => ({ state: "failed", text });
function launch(request: Resolve): Launch {
  const { args, key, name } = request;
  if (
    !key ||
    !["weave_shell", "weave_terminal"].includes(name) ||
    (name === "weave_shell" ? !args.command || "shell" in args : "command" in args || "background" in args) ||
    Object.keys(args).some((k) => !["command", "name", "shell", "background"].includes(k))
  )
    throw Error(inaccessible);
  const action = checked({ kind: "plan", key, ...args } as Launch) as Launch;
  validateLaunch(action);
  return action;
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

function ownsPlan(job: Job, caller: string, approval: string, op?: Operation) {
  return (
    job.caller === caller &&
    job.plan.approval === approval &&
    (!op || (op.key === job.op.key && op.name === job.op.name && digest(op.args) === digest(job.op.args)))
  );
}

export class Processes implements Context, Access, ProcessPort {
  readonly store: ProcessStore;
  readonly pool: ComputerPool;
  readonly now: () => number;
  readonly #options: Options;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #jobs = new Map<string, AbortController>();
  #timer?: NodeJS.Timeout;
  #closed = false;

  constructor(options: Options) {
    this.#options = options;
    this.pool = options.pool;
    this.store = new ProcessStore(this.pool.database);
    this.now = options.now ?? Date.now;
    this.#schedule(0);
  }

  service(caller: string, atRevision?: number): Service {
    // The originating Thread may no longer exist. Fail closed for admission
    // and spending, while retaining a route to reconcile and publish.
    let policy: Policy;
    try {
      policy = this.#options.policy(caller, atRevision);
    } catch {
      policy = { resolve: () => null, current: () => false };
    }
    return this.pool.service(caller, policy, true);
  }

  accept(threadId: string, job: Job) {
    if (threadId === job.caller) return this.service(job.caller).authorized(job.op) === true;
    return this.#options.canHandOff?.(threadId, job.info) === true;
  }

  allowed(caller: string, job: Job) {
    if (caller === person) return true;
    return (caller === job.caller || caller === job.info.controller) && this.accept(caller, job);
  }

  #serial<T>(id: string, task: () => Promise<T>) {
    if (this.#closed) throw Error(inaccessible);
    const previous = this.#locks.get(id) ?? Promise.resolve();
    const result = previous.then(task);
    const release = () => {
      if (this.#locks.get(id) === done) this.#locks.delete(id);
    };
    const done = result.then(release, release);
    this.#locks.set(id, done);
    return result;
  }

  #schedule(delay: number) {
    if (this.#closed || this.#options.pollMs === 0) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      // A slow Computer must not prevent other launches or expirations.
      void this.tick().catch(() => {});
      this.#schedule(this.#options.pollMs ?? 250);
    }, delay).unref();
  }

  async tick() {
    if (this.#closed) return;
    await Promise.all(
      this.store.active(this.now()).map(async (id) => {
        if (this.#jobs.has(id)) return;
        const abort = new AbortController();
        this.#jobs.set(id, abort);
        try {
          await this.#serial(id, () => monitor(this, id, abort.signal));
        } finally {
          this.#jobs.delete(id);
        }
      }),
    );
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    await Promise.all(this.#locks.values());
  }

  async #resources() {
    const inventory = this.#options.resources?.();
    if (!inventory) throw Error(inaccessible);
    return processChoices(inventory.options, inventory.defaults);
  }

  async #plan(caller: string, request: Resolve, pick?: Pick<Launch, "choice" | "expected">): Promise<Job> {
    const action = launch(request);
    const hash = digest(pick ? [request, pick] : request);
    return this.#serial("plan-" + digest([caller, request.key]), async () => {
      const existing = this.store.prior(caller, action.key);
      if (existing) {
        if (!existing.approved && this.now() - existing.info.createdAt > planLifetime) throw Error(expired);
        if (existing.hash !== hash) throw Error("Conflicting launch key");
        return existing;
      }
      // Exact retries above recover the original plan even after a change.
      if (pick) {
        const menu = await this.#resources();
        const option = menu.options.find((o) => o.id === pick.choice);
        if (request.tree != null || !option || pick.expected !== menu.revision)
          throw Error("Resource choice changed or unavailable. Review the current options.");
        request = { ...request, ...selection(option) };
      }
      const resolved = await this.#options.select(caller, request);
      if (!resolved || (request.tree && resolved.tree !== request.tree)) throw Error(inaccessible);
      // Selection can supply defaults and restrict a grant. It cannot
      // redirect a field that was already chosen, even by clearing it.
      const { atRevision, ...resource } = resolved;
      const binding = { ...request, ...resource };
      for (const k of ["directory", "environment", "compute", "environmentVersion", "computer"] as const)
        if (request[k] != null && binding[k] !== request[k]) throw Error(inaccessible);
      const service = this.service(caller, atRevision);
      const target = service.resolve(binding);
      if (!target?.decision || !target.placement || !target.tree || target.revision == null)
        throw Error(inaccessible);
      const op: Operation = {
        service: "compute",
        callId: action.key,
        key: action.key,
        name: request.name,
        args: request.args,
        target,
        task: 1 as Operation["task"],
      };
      const mode = program(op)!.mode;
      const id = "wp-" + randomBytes(16).toString("base64url");
      const name =
        action.name ?? (mode === "command" ? "Command" : mode === "background" ? "Background" : "Terminal");
      const plan: Plan = {
        kind: "plan",
        id,
        approval: target.decision.reference,
        summary:
          name +
          " · " +
          service.describe(op) +
          (mode === "command" ? "" : " · Continues after closing the view, Session or Thread") +
          (mode !== "command" && caller !== person ? " · Pi can send input until you take control" : ""),
      };
      const threadId = caller === person ? null : caller;
      const job: Job = {
        caller,
        hash,
        plan,
        op,
        approved: false,
        info: {
          id,
          name,
          threadId,
          mode,
          state: "queued",
          createdAt: this.now(),
          startedAt: null,
          published: null,
          input: mode !== "command",
          ...(mode === "terminal" ? { columns: 100, rows: 30 } : {}),
          computer: target.placement.computer,
          tree: target.tree,
          directory: target.directory ?? "",
          environment: target.placement.environment.id + "@" + target.placement.environment.version,
          revision: target.revision,
          exitCode: null,
          deadline: null,
          warningAt: null,
          keepAlive: false,
          costMicros: 0,
          hourMicros: target.decision.hourMicros ?? null,
          maxCostMicros: target.decision.maxCostMicros ?? null,
          controller: mode === "command" ? null : threadId,
          epoch: 0,
          detail: "",
        },
      };
      this.store.save(job);
      return job;
    });
  }

  async #start(
    caller: string,
    id: string,
    approval: string,
    first: boolean,
    cancel: boolean,
    op?: Operation,
  ) {
    if (cancel) {
      const prior = this.store.read(id, true);
      if (prior.info.mode === "command" && ownsPlan(prior, caller, approval, op)) this.#jobs.get(id)?.abort();
    }
    return this.#serial(id, async () => {
      const job = this.store.read(id, true);
      if (!ownsPlan(job, caller, approval, op)) throw Error(inaccessible);
      if (!job.approved) {
        if (
          !first ||
          cancel ||
          this.now() - job.info.createdAt > planLifetime ||
          this.service(caller).authorized(job.op) !== true
        )
          throw Error(inaccessible);
        job.approved = true;
        this.store.save(job);
        this.#schedule(0);
      }
      if (cancel && job.info.mode === "command" && !job.receipt) {
        requestStop(job, "Originating turn stopped");
        this.store.save(job);
        this.#schedule(0);
      }
      return job;
    });
  }

  async #action(caller: string, action: Exclude<ProcessAction, { kind: "plan" | "start" | "resources" }>) {
    if (action.kind === "list") return list(this, caller, action.before);
    if (!("key" in action)) {
      // The monitor persists starting and publishing before it waits for a
      // transfer. Readers can use that committed state and the log cursor
      // immediately. A live Terminal snapshot still orders with input.
      if (action.kind === "logs" && action.screen) {
        const { info } = this.store.read(action.id);
        if (info.mode === "terminal" && info.state === "running")
          return this.#serial(action.id, () => control(this, caller, action));
      }
      return control(this, caller, action);
    }
    // Control keys belong to the caller across all Processes. Serialize
    // retries before interrupting even a launch on a different Computer.
    return this.#serial("control-" + digest([caller, action.key]), async () => {
      if (action.kind === "stop") {
        const job = this.store.read(action.id);
        if ((caller !== person && caller !== job.caller) || !this.allowed(caller, job))
          throw Error(inaccessible);
        if (!this.store.duplicate(caller, action.key, digest(action))) this.#jobs.get(action.id)?.abort();
      }
      const result = await this.#serial(action.id, () => control(this, caller, action));
      if (action.kind === "stop" || action.kind === "extend") this.#schedule(0);
      return result;
    });
  }

  async person(raw: ProcessAction): Promise<ProcessResult> {
    const action = checked(raw);
    if (action.kind === "resources") return { kind: "resources", choices: await this.#resources() };
    if (action.kind === "plan") {
      const { key, tree, choice, expected, kind: _, ...args } = action;
      const request = {
        home: null,
        key,
        tree,
        name: action.command == null ? "weave_terminal" : "weave_shell",
        args,
      };
      const pick = choice != null || expected != null ? { choice, expected } : undefined;
      return (await this.#plan(person, request, pick)).plan;
    }
    if (action.kind === "start") {
      const job = await this.#start(person, action.id, action.approval, true, false);
      return { kind: "status", process: job.info };
    }
    return this.#action(person, action);
  }

  async #preview(threadId: string, request: Resolve): Promise<Preview> {
    if (!request.key) throw Error(inaccessible);
    if (request.name !== "weave_api") {
      const { plan, info } = await this.#plan(threadId, request);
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
    if (!threadId || threadId === person) throw Error(inaccessible);
    if (message.kind === "preview") return this.#preview(threadId, message.request);
    const { operation: op, start, cancel } = message;
    const pinned = op.target.process;
    if (!pinned || op.service !== "processes") return failed(inaccessible);
    const approved = op.answer?.kind === "decision" && op.answer.allow;
    if (op.name === "weave_api") {
      const action = agentAction(op);
      const preview = await this.#preview(threadId, {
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
        const result = await this.#action(threadId, action);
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
    let job: Job;
    try {
      job = await this.#start(threadId, pinned.id, pinned.approval, start, cancel, op);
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
