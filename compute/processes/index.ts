// One owner per ComputerPool, independent of every Thread, Session and view.
// Model arguments never choose a provider, caller, grant or Working Tree.
import { randomBytes } from "node:crypto";
import type { ProcessAction, ProcessInfo, ProcessResult, ResourceOption } from "../contract/wire.ts";
import { processChoices, selection } from "../engine/resources.ts";
import type { Operation, Resolve, Selection, Service } from "../contract/service.ts";
import type { ComputerPool, Policy } from "../engine/pool.ts";
import { program } from "../engine/commands.ts";
import { digest } from "../engine/proposal.ts";
import { checked, inaccessible, ProcessRequestError, validateLaunch } from "./contract.ts";
import { supports } from "../engine/placement.ts";
import type { ClientAction, Plan, ProcessClient, Constraints } from "./contract.ts";
import { ProcessStore, expired, planLifetime, type Job } from "./store.ts";
import { monitor, requestStop, type Context } from "./runner.ts";
import { control, list, person, type Access } from "./controls.ts";

export type Inventory = { options: readonly ResourceOption[]; defaults?: Selection };
type Origin = {
  checkout?: string;
  caller: string;
  threadId: string | null;
  inputNotice?: string;
  constraints?: Constraints;
};
type Identity = Pick<Operation, "key" | "name" | "args">;
export const clientPrefix = "client:";
const owner: Origin = { caller: person, threadId: null };

// The embedding authenticates the subject. The approval hook runs
// synchronously in the same transaction as the first launch intent.
export type Clients = {
  active(id: string): boolean;
  resources(id: string, checkout?: string): Inventory;
  label?(id: string): string;
  terminalControl?(id: string): boolean;
  permits?(id: string, action: ClientAction): boolean;
  restrict?(id: string, policy: Policy, observing: boolean): Policy;
  approved(id: string, plan: Readonly<Plan>, paired: boolean): boolean;
};

type Options = {
  pool: ComputerPool;
  policy(caller: string, atRevision?: number): Policy;
  resources?(checkout?: string): Inventory;
  clients?: Clients;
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

// The activity list is searchable. Keep arguments, paths, assignments and
// shell syntax in the private approval instead of copying them into titles.
function title(action: Launch, mode: string) {
  if (action.name) return action.name;
  const first = /^\s*(?:'([A-Za-z][\w.+-]{0,31})'|([A-Za-z][\w.+-]{0,31}))(?=\s|$)/.exec(
    action.command ?? action.script ?? "",
  );
  const tool = first?.[1] ?? first?.[2];
  if (mode === "terminal") return tool ? "Terminal · " + tool : "Terminal";
  return tool ?? (mode === "command" ? "Command" : "Background");
}
function launch(request: Resolve): Launch {
  const { args, key, name } = request;
  if (
    !key ||
    !["weave_shell", "weave_terminal"].includes(name) ||
    (name === "weave_shell" ? !args.command || "shell" in args : "command" in args || "background" in args) ||
    Object.keys(args).some((k) => !["command", "name", "shell", "script", "background"].includes(k))
  )
    throw Error(inaccessible);
  const action = checked({ kind: "plan", key, ...args } as Launch) as Launch;
  validateLaunch(action);
  return action;
}

function ownsPlan(job: Job, caller: string, approval: string, op?: Identity) {
  return (
    job.caller === caller &&
    job.plan.approval === approval &&
    (!op || (op.key === job.op.key && op.name === job.op.name && digest(op.args) === digest(job.op.args)))
  );
}

export class Processes implements Context, Access {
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

  service(caller: string, atRevision?: number, observing = false): Service {
    // The originating Thread may no longer exist. Fail closed for admission
    // and spending, while retaining a route to reconcile and publish.
    let policy: Policy;
    try {
      let original = this.#options.policy(caller, atRevision);
      if (caller.startsWith(clientPrefix) && this.#options.clients?.restrict)
        original = this.#options.clients.restrict(caller.slice(clientPrefix.length), original, observing);
      policy = caller.startsWith(clientPrefix)
        ? {
            resolve: (request) => (this.#active(caller) ? original.resolve(request) : null),
            current: (op) => this.#active(caller) && original.current(op),
          }
        : original;
    } catch {
      policy = { resolve: () => null, current: () => false };
    }
    return this.pool.service(caller, policy, true);
  }

  #active(caller: string) {
    try {
      return this.#options.clients?.active(caller.slice(clientPrefix.length)) === true;
    } catch {
      return false;
    }
  }

  // Preserve the storage keys of existing Threads and the paired owner.
  // An external controller cannot impersonate a Thread or receive Thread handoffs.
  protected thread(threadId: string) {
    if (typeof threadId !== "string" || !threadId || threadId === person || threadId.startsWith(clientPrefix))
      throw Error(inaccessible);
    return { caller: threadId, threadId };
  }

  accept(threadId: string, job: Job) {
    this.thread(threadId);
    if (threadId === job.caller) return this.service(job.caller).authorized(job.op) === true;
    return this.#options.canHandOff?.(threadId, job.info) === true;
  }

  allowed(caller: string, job: Job) {
    if (caller === person) return true;
    if (caller.startsWith(clientPrefix))
      return (
        caller === job.caller && this.service(caller, undefined, job.approved).authorized(job.op) === true
      );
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

  async #resources(caller: string, checkout?: string) {
    const inventory = caller.startsWith(clientPrefix)
      ? this.#options.clients?.resources(caller.slice(clientPrefix.length), checkout)
      : this.#options.resources?.(checkout);
    if (!inventory) throw Error(inaccessible);
    return processChoices(inventory.options, inventory.defaults);
  }

  protected async plan(
    { caller, threadId, inputNotice, constraints, checkout }: Origin,
    request: Resolve,
    pick?: Pick<Launch, "choice" | "expected">,
  ): Promise<Job> {
    const action = launch(request);
    const hash = digest(
      constraints ? [request, pick ?? null, constraints] : pick ? [request, pick] : request,
    );
    return this.#serial("plan-" + digest([caller, request.key]), async () => {
      const existing = this.store.prior(caller, action.key);
      if (existing) {
        if (checkout && existing.info.tree !== checkout) throw Error(inaccessible);
        if (!existing.approved && this.now() - existing.info.createdAt > planLifetime)
          throw new ProcessRequestError(expired);
        if (caller.startsWith(clientPrefix) && !this.allowed(caller, existing)) throw Error(inaccessible);
        if (existing.hash !== hash) throw new ProcessRequestError("Conflicting launch key");
        return existing;
      }
      // Exact retries above recover the original plan even after a change.
      // A client without an explicit choice can use only its own offered
      // default, never the paired owner's default or an arbitrary tree.
      if (pick || constraints || caller.startsWith(clientPrefix)) {
        const menu = await this.#resources(caller, checkout);
        const compatible = !constraints
          ? menu.options
          : menu.options.filter((o) => {
              const caps = o.computer && this.pool.capabilities(o.computer);
              return (
                caps &&
                supports(caps, constraints) &&
                (!constraints.trust || caps.trust === constraints.trust) &&
                (!constraints.computer || o.computer === constraints.computer) &&
                (!constraints.environment || o.environment === constraints.environment) &&
                (!constraints.profile || o.profile === constraints.profile)
              );
            });
        const selected = pick
          ? pick.choice
          : constraints && compatible.length === 1
            ? compatible[0].id
            : menu.selected;
        const option = compatible.find((o) => o.id === selected);
        if (request.tree != null || !option || (pick && pick.expected !== menu.revision))
          throw new ProcessRequestError(
            "Resource choice changed or unavailable. Review the current options.",
          );
        request = { ...request, ...selection(option) };
      }
      // A directory supplied by the authenticated transport is independent
      // of the registration's first checkout. Apply it after hashing the
      // original request so an accepted key survives an upgrade.
      if (checkout) {
        if (request.tree != null && request.tree !== checkout) throw Error(inaccessible);
        request = { ...request, tree: checkout };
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
      if (
        !target?.decision ||
        !target.placement ||
        !target.tree ||
        target.revision == null ||
        (constraints?.revision !== undefined && target.revision !== constraints.revision)
      )
        throw Error(inaccessible);
      const op: Operation = {
        service: "compute",
        key: action.key,
        name: request.name,
        args: request.args,
        target,
      };
      const mode = program(op)!.mode;
      const id = "wp-" + randomBytes(16).toString("base64url");
      const name = title(action, mode);
      const plan: Plan = {
        kind: "plan",
        id,
        approval: target.decision.reference,
        summary:
          name +
          " · " +
          service.describe(op) +
          (mode === "command" ? "" : " · Continues after closing the view, Session or Thread") +
          (mode !== "command" && inputNotice ? " · " + inputNotice : ""),
      };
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
          ...(caller.startsWith(clientPrefix) && this.#options.clients?.label
            ? { external: this.#options.clients.label(caller.slice(clientPrefix.length)) }
            : {}),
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
          controller:
            mode === "command"
              ? null
              : mode === "terminal" &&
                  caller.startsWith(clientPrefix) &&
                  this.#options.clients?.terminalControl?.(caller.slice(clientPrefix.length))
                ? caller
                : threadId,
          epoch: 0,
          detail: "",
        },
      };
      this.store.save(job);
      return job;
    });
  }

  protected async start(
    caller: string,
    id: string,
    approval: string,
    {
      first,
      cancellation,
      operation: op,
      paired = false,
    }: { first: boolean; cancellation?: string; operation?: Identity; paired?: boolean },
  ) {
    if (cancellation) {
      const prior = this.store.read(id, true);
      if (prior.info.mode === "command" && ownsPlan(prior, caller, approval, op)) this.#jobs.get(id)?.abort();
    }
    return this.#serial(id, async () => {
      const job = this.store.read(id, true);
      if (!ownsPlan(job, caller, approval, op)) throw Error(inaccessible);
      const external = caller.startsWith(clientPrefix);
      if (external && !this.allowed(caller, job)) throw Error(inaccessible);
      if (external && !job.approved && this.#options.clients?.restrict) {
        // Read the current revision before spending an approval. The pool
        // independently verifies it again at dispatch and attachment.
        const { tree, directory, environment, compute, placement, revision } = job.op.target;
        const selected = await this.#options.select(caller, {
          home: null,
          key: job.op.key,
          name: job.op.name,
          args: job.op.args,
          tree,
          directory,
          environment,
          compute,
          computer: placement?.computer,
          environmentVersion: placement?.environment.version,
        });
        if (!selected || selected.tree !== tree || selected.atRevision !== revision)
          throw Error(inaccessible);
      }
      if (!job.approved) {
        if (
          !first ||
          cancellation ||
          this.now() - job.info.createdAt > planLifetime ||
          this.service(caller).authorized(job.op) !== true
        )
          throw Error(inaccessible);
        const commit = () => {
          if (
            external &&
            this.#options.clients?.approved(caller.slice(clientPrefix.length), { ...job.plan }, paired) !==
              true
          )
            throw Error(inaccessible);
          job.approved = true;
          this.store.save(job);
        };
        if (external) this.store.atomic(commit);
        else commit();
        this.#schedule(0);
      }
      if (cancellation && job.info.mode === "command" && !job.receipt) {
        requestStop(job, cancellation);
        this.store.save(job);
        this.#schedule(0);
      }
      return job;
    });
  }

  protected async action(
    caller: string,
    action: Exclude<ProcessAction, { kind: "plan" | "start" | "resources" }>,
  ) {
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
      // A control can wait behind another control or the monitor. Check
      // again under each lock before an interrupt or a durable stop intent.
      const check = () => {
        if (
          caller.startsWith(clientPrefix) &&
          (action.kind === "stop" || action.kind === "input" || action.kind === "resize") &&
          this.#options.clients?.permits &&
          !this.#options.clients.permits(caller.slice(clientPrefix.length), action)
        )
          throw Error(inaccessible);
      };
      if (action.kind === "stop") {
        check();
        const job = this.store.read(action.id);
        if ((caller !== person && caller !== job.caller) || !this.allowed(caller, job))
          throw Error(inaccessible);
        if (!this.store.duplicate(caller, action.key, digest(action))) this.#jobs.get(action.id)?.abort();
      }
      const result = await this.#serial(action.id, () => {
        check();
        return control(this, caller, action);
      });
      if (action.kind === "stop" || action.kind === "extend") this.#schedule(0);
      return result;
    });
  }

  // Only the paired owner handler may resolve a queued external review.
  // The guest's bound request port has no access to this method.
  async approveClient(subject: string, id: string, approval: string) {
    await this.start(clientPrefix + subject, id, approval, { first: true, paired: true });
  }

  // Called by the authenticated directory only.
  person(raw: ProcessAction, constraints?: Constraints, checkout?: string): Promise<ProcessResult> {
    return this.#request({ ...owner, constraints, checkout }, raw);
  }

  // Bind once to the immutable, authenticated subject, never to an ID in
  // tool arguments. No provider, connection, grant or approval method is
  // reachable from the returned object.
  client(id: string, checkout?: string): ProcessClient {
    if (typeof id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(id)) throw Error(inaccessible);
    const caller = clientPrefix + id;
    if (this.#closed || !this.#active(caller)) throw Error(inaccessible);
    return {
      request: async (raw: ClientAction, constraints?: Constraints) => {
        const permitted = () =>
          !this.#closed &&
          this.#active(caller) &&
          (!this.#options.clients?.permits || this.#options.clients.permits(id, raw) === true);
        try {
          if (!permitted()) throw Error(inaccessible);
          const result = await this.#request({ caller, threadId: null, constraints, checkout }, raw);
          if (permitted()) return result;
        } catch (error) {
          if (error instanceof ProcessRequestError && !this.#closed && this.#active(caller))
            throw Error(error.message);
        }
        throw Error(inaccessible);
      },
    };
  }

  async #request(origin: Origin, raw: ProcessAction): Promise<ProcessResult> {
    const { caller } = origin;
    const action = checked(raw);
    if (caller !== person) {
      // Standalone embeddings without the grant checks keep their command-only port.
      // Only a reviewed Terminal can have an external input controller.
      const interactive =
        action.kind === "input" ||
        action.kind === "resize" ||
        (action.kind === "plan" && action.command == null);
      if (
        !["resources", "plan", "start", "list", "inspect", "logs", "stop", "input", "resize"].includes(
          action.kind,
        ) ||
        (interactive && (!this.#options.clients?.permits || !this.#options.clients.restrict)) ||
        (action.kind === "plan" && (action.tree != null || (action.command == null && !action.shell))) ||
        "project" in action
      )
        throw Error(inaccessible);
    }
    if (action.kind === "resources")
      return { kind: "resources", choices: await this.#resources(caller, origin.checkout) };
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
      return (await this.plan(origin, request, pick)).plan;
    }
    if (action.kind === "start") {
      const job = await this.start(caller, action.id, action.approval, { first: true });
      return { kind: "status", process: job.info };
    }
    return this.action(caller, action);
  }
}
