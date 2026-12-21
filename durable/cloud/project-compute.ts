import { TransferPending } from "../../compute/engine/receipts.ts";
import { attachments, type Checkpoint, type Mount } from "./attachments.ts";
import { command, parseCommand, refused } from "../../compute/commands.ts";
import type { CommandAction, CommandResult } from "../../protocol/thread/v2.ts";
import { local } from "./scope.ts";
import { Fly, personal, type Scope } from "./fly.ts";
import { projectId } from "./projects.ts";
import { checked } from "../../compute/processes/contract.ts";
import { digest } from "../../compute/engine/proposal.ts";
import type { Receipt } from "../native/types.ts";
import type { AgentRequest, Preview } from "../native/processes.ts";
import type { ProcessAction, ComputeAction, ComputeResult } from "../../protocol/thread/v2.ts";
import { ComputeGrants } from "../../compute/processes/grants/index.ts";
import { clientPrefix } from "../../compute/processes/index.ts";
import { ownerAction } from "../../compute/processes/grants/ledger.ts";
import type { FileIdentity } from "../mcp/files.ts";
import { mayPublish, mayRun, type Permit } from "../mcp/worktree.ts";
import type { WorktreeCommand, WorktreeResult } from "./worktree.ts";
import type { Computers } from "./machines.ts";
import { database } from "../../compute/cloud.ts";

// A single Fly grant and scheduler cover all Projects. Each tree keeps a
// separate disk root. Release an idle manager before changing stores.
export class ProjectCompute {
  private fly: Fly;
  private storage: DurableObjectStorage;
  private grants: ComputeGrants;
  private open: (scope: Scope) => Fly;
  private calls = 0;
  private changing = false;
  private submitting = new Set<string>();

  private machines?: Computers;
  constructor(
    storage: DurableObjectStorage,
    open: (scope: Scope, grants: ComputeGrants) => Fly,
    machines?: Computers,
  ) {
    this.machines = machines;
    this.storage = storage;
    this.grants = new ComputeGrants(database(storage), Date.now, (tree) => this.stored(tree).name);
    this.open = (scope) => open(scope, this.grants);
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS fly_scopes (id TEXT PRIMARY KEY, name TEXT NOT NULL, selected INTEGER NOT NULL)",
    );
    storage.sql.exec("CREATE TABLE IF NOT EXISTS discarded_worktree_keys (key TEXT PRIMARY KEY)");
    const [record] = storage.sql
      .exec<{ id: string; name: string }>("SELECT id,name FROM fly_scopes WHERE selected=1")
      .toArray();
    this.fly = this.open(record ?? personal);
  }

  private stored(id: string) {
    if (id === personal.id) return personal;
    if (id === local.id) return local;
    return this.storage.sql
      .exec<{ id: string; name: string }>("SELECT id,name FROM fly_scopes WHERE id=?", projectId.parse(id))
      .one();
  }

  private async run<T>(scope: Scope | undefined, work: (fly: Fly) => Promise<T>, computer?: string) {
    if (this.changing) throw Error("Computer changing");
    // A permanent Computer has its own durable checkout per tree. Its
    // directory must never depend on the currently selected Sprite disk.
    if (scope && computer && computer !== "fly-sprite") {
      if (!this.machines?.list().some((row) => row.registration.id === computer && !row.revoked))
        throw Error("Unknown Computer");
      this.storage.sql.exec("INSERT OR IGNORE INTO fly_scopes VALUES(?,?,0)", scope.id, scope.name);
      scope = undefined;
    }
    if (scope && scope.id !== this.fly.scope.id) {
      if (this.calls) throw Error("Computer busy");
      this.changing = true;
      try {
        const rebind = await this.fly.releaseScope(scope);
        this.storage.transactionSync(() => {
          rebind?.();
          this.storage.sql.exec("UPDATE fly_scopes SET selected=0 WHERE selected=1");
          this.storage.sql.exec(
            "INSERT INTO fly_scopes VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET selected=1",
            scope.id,
            scope.name,
          );
        });
        this.fly = this.open(scope);
      } catch (error) {
        // If idle handover closed a manager but its transaction rolled back,
        // rebuild from the still-selected durable route.
        if (!this.calls && this.fly.released) this.fly = this.open(this.fly.scope);
        throw error;
      } finally {
        this.changing = false;
      }
    }
    this.calls++;
    try {
      return await work(this.fly);
    } finally {
      this.calls--;
    }
  }

  // The grant ledger remains available even while a Computer is offline,
  // handing over a Project, or waiting for a publication to finish.
  async manage(raw: ComputeAction, scope?: Scope, verifier?: string): Promise<ComputeResult> {
    const action = ownerAction.parse(raw);
    if (
      action.kind === "computers" ||
      action.kind === "register" ||
      action.kind === "unregister" ||
      action.kind === "reconnect"
    ) {
      if (!this.machines) throw Error("Registration unavailable");
      if (action.kind === "register") await this.machines.register(action.registration);
      if (action.kind === "unregister") this.machines.disconnect(action.id, action.publicKey);
      if (action.kind === "reconnect") this.machines.disconnect(action.id);
      return { kind: "computers", computers: this.machines.list() };
    }
    // A browser request may only be bound by the paired Dispatcher.
    if (action.kind === "connect" || action.kind === "lookup") throw Error("Unknown pending connection");
    if (action.kind === "link") {
      if (!verifier || scope) throw Error("Unknown pending connection");
      return this.grants.link(action, verifier);
    }
    if (action.kind === "approvals") return this.grants.approvals(action);
    if (action.kind !== "decide") return this.grants.manage(action, scope && { ...scope, tree: scope.id });
    const g = this.grants.decide(action);
    if (g) {
      const { info } = this.grants.jobs.read(action.id, true);
      await this.run(this.stored(info.tree), (fly) => fly.approve(g.id, action, info.tree), info.computer);
    }
    return { kind: "decision", id: action.id, allow: action.allow };
  }

  access(verifier: string, redeemFor?: string) {
    return this.grants.authenticate(verifier, redeemFor);
  }

  canPublish(who: Permit) {
    return this.uploadDeadline(who) !== null;
  }

  uploadDeadline(who: Permit) {
    if (who.expiresAt <= Date.now()) return null;
    try {
      const grant = this.grants.active(who.id);
      return grant.version === who.version && mayPublish(grant)
        ? (grant.signInUntil ?? grant.policy.expiresAt)
        : null;
    } catch {
      return null;
    }
  }

  // Deliberately outside run(). File access cannot switch the active
  // Project, take a lease or trigger the Computer's recovery path.
  fileScope(who: FileIdentity, status: boolean) {
    const grant = this.grants.active(who.id);
    if (
      grant.version !== who.version ||
      (grant.personal ? !who.projectName : grant.tree !== who.tree || grant.project !== who.tree)
    )
      throw Error("Permission changed");
    const g = grant.personal
      ? { ...grant, tree: who.tree, project: who.tree, projectName: who.projectName! }
      : grant;
    return { grant: g, publications: status ? this.grants.publications(g) : undefined };
  }

  async external(verifier: string, raw: unknown, selected?: Scope) {
    const g = this.grants.authenticate(verifier);
    const { action, constraints } = this.grants.validate(g.id, raw);
    let scope: Scope;
    if (!g.personal) {
      if (selected) throw Error("Fixed Project");
      scope = { id: g.project, name: g.projectName };
    } else if ("id" in action) {
      // The validated Process owns its target. No mutable connection default,
      // including when another session has switched the active checkout.
      if (selected) throw Error("Fixed Process");
      scope = this.stored(this.grants.jobs.read(action.id, action.kind === "start").info.tree);
    } else {
      if (!selected) throw Error("Choose a Project");
      scope = selected;
      if (action.kind === "plan") {
        const prior = this.grants.jobs.prior(clientPrefix + g.id, action.key);
        if (prior && prior.info.tree !== scope.id) throw Error("Conflicting Project");
      }
    }
    const result = await this.run(
      action.kind === "plan" || action.kind === "start" || action.kind === "resources" ? scope : undefined,
      (fly) => fly.external(g.id, constraints ? { ...action, requirements: constraints } : action, scope.id),
    );
    if (this.grants.active(g.id).version !== g.version) throw Error("Permission changed");
    return result;
  }

  private mounting = false;
  private async attachment(
    action: Mount,
    selected: Scope | undefined,
    caller: string,
    current: () => boolean,
  ): Promise<CommandResult | Checkpoint> {
    const catalog = attachments(database(this.storage));
    if (action.kind === "attachments")
      return { kind: "attachments", attachments: catalog.list((id) => this.stored(id), action.computer) };
    if (!selected || this.mounting || this.calls || this.changing)
      return refused("Computer busy. Retry the same attachment request.");
    const { computer, tree } = action;
    const request = catalog.begin(caller, action);
    if (request.receipt) return request.receipt;
    if (catalog.active(computer, tree))
      return refused("This attachment has active work or unconfirmed edits.");
    if (action.kind === "detach") return request.finish({ kind: "detached", computer, tree });
    this.mounting = true;
    try {
      const revision = await this.run(
        selected,
        (fly) => fly.sync(computer, request.id, request.pin, action.revision ?? undefined, current, tree),
        computer,
      );
      if (!current()) throw Error();
      return request.finish({
        kind: "attached",
        attachment: { computer, tree, name: selected.name, revision, explicit: true, busy: false },
      });
    } catch (error) {
      if (error instanceof TransferPending && current()) return request.checkpoint(error.remaining);
      throw error;
    } finally {
      this.mounting = false;
    }
  }

  private async withProgress(result: CommandResult): Promise<WorktreeResult> {
    if (
      result.kind === "execution" &&
      (result.info.state === "starting" || result.info.state === "publishing")
    ) {
      // A missing lease or a failure in observation must not drop a
      // command receipt. The next status can refresh these counters.
      const copy = await this.fly
        .copyProgress(result.info.id, result.info.state === "starting" ? "install" : "capture")
        .catch(() => undefined);
      if (copy) return { ...result, copy };
    }
    return result;
  }

  // Only the Dispatcher can construct this request. Resolve the saved
  // caller and launch key here so a retry can observe a finished command
  // without reattaching a Computer or depending on its availability.
  async worktreeCommand(scope: Scope, run: WorktreeCommand): Promise<WorktreeResult> {
    const { who, computer, command, key, revision, observe } = run;
    if (!this.canPublish(who) || !mayRun(this.grants.active(who.id))) throw Error("Forbidden");
    const prior = this.grants.jobs.prior(clientPrefix + who.id, key);
    if (
      prior &&
      (prior.info.tree !== scope.id ||
        prior.info.computer !== computer ||
        prior.info.revision !== revision ||
        prior.op.args.command !== command)
    )
      throw Error("Wrong launch");
    // Serialize the no-job decision with admission at the job authority.
    // A delayed RPC must never start after a successful discard, including
    // across an eviction. An accepted job always keeps its original key.
    if (run.discard) {
      if (prior || this.submitting.has(key))
        return refused(
          "Compute already accepted this request or is processing it. Resume the original request.",
        );
      this.storage.sql.exec("INSERT OR IGNORE INTO discarded_worktree_keys VALUES(?)", key);
      return { kind: "discarded" };
    }
    if (this.storage.sql.exec("SELECT 1 FROM discarded_worktree_keys WHERE key=?", key).toArray().length)
      return { kind: "discarded" };
    if (prior?.approved || (prior && observe && !this.grants.active(who.id).policy.automatic)) {
      const result = await this.command({ kind: "wait", id: prior.info.id, waitMs: 5000 }, undefined, who);
      if (result.kind === "attachmentProgress") throw Error();
      return this.withProgress(result);
    }
    if (this.submitting.has(key)) return refused("Launch in progress. Resume the same request.");
    if (observe) return { kind: "absent" };
    this.submitting.add(key);
    try {
      const result = await this.command(
        {
          kind: "exec",
          computer,
          command,
          key,
          tree: scope.id,
          revision,
          pty: false,
          waitMs: 5000,
        },
        scope,
        who,
      );
      if (result.kind === "attachmentProgress") throw Error();
      return this.withProgress(result);
    } finally {
      this.submitting.delete(key);
    }
  }

  async command(
    raw: CommandAction,
    selected?: Scope,
    verifier?: string | Permit,
  ): Promise<CommandResult | Checkpoint> {
    let submitted = false;
    try {
      const action = parseCommand(raw);
      const g =
        typeof verifier === "object"
          ? this.grants.active(verifier.id)
          : verifier !== undefined
            ? this.grants.authenticate(verifier)
            : undefined;
      const current = () =>
        typeof verifier === "object"
          ? this.canPublish(verifier)
          : !g || this.grants.active(g.id).version === g.version;
      if (!current()) throw Error();
      const canSee = (computer: string) => !g || g.personal || g.policy.computers.includes(computer);
      const restricted = g && !g.personal;
      if (action.kind === "inventory") {
        if (g && !g.policy.permissions.includes("inspect")) throw Error();
        const computers = (await this.fly.inventory()).filter((c) => canSee(c.id));
        if (!current()) throw Error();
        return { kind: "inventory", computers };
      }
      if ("computer" in action && action.computer && !canSee(action.computer)) throw Error();
      if (action.kind === "attachments" || action.kind === "attach" || action.kind === "detach") {
        if (restricted || ("tree" in action && selected?.id !== action.tree)) throw Error();
        return await this.attachment(action, selected, g?.id ?? "person", current);
      }
      let scope: Scope | undefined;
      let computer: string | undefined;
      if (action.kind === "exec") {
        if (restricted && (!action.tree || action.tree !== g.tree))
          return refused("Choose the Working Tree allowed by this connection.");
        if (selected?.id !== (action.tree ?? undefined)) throw Error();
        scope = selected ?? local;
        computer = action.computer;
        const prior = action.key
          ? this.grants.jobs.prior(g ? clientPrefix + g.id : "person", action.key)
          : undefined;
        if (prior && prior.info.tree !== scope.id)
          return refused("This key already belongs to a different Working Tree.");
        if (prior && g?.personal && action.tree && action.revision == null)
          action.revision = prior.info.revision;
        if (!prior?.approved && this.fly.attaching(action.computer))
          return refused("The selected Computer is attaching a Working Tree. Wait for it to finish.");
        if (!prior && !(await this.fly.inventory()).some((c) => c.id === action.computer && c.available))
          return refused("The named Computer is offline or unavailable. No other Computer was selected.");
      } else if ("id" in action) {
        const job = this.grants.jobs.read(action.id, true);
        if (g && job.caller !== clientPrefix + g.id) throw Error();
        if (!job.approved && g && (action.kind === "status" || action.kind === "wait"))
          return this.grants.reviewStatus(g, job);
        if (!job.approved || (restricted && g.tree !== job.info.tree)) throw Error();
        computer = job.info.computer;
        scope = this.stored(job.info.tree);
      }
      if (!current()) throw Error();
      const checkout = scope?.id ?? (restricted ? g.tree : undefined);
      const result = await this.run(
        // Existing commands have an immutable provider receipt. Reading a
        // previous log must never switch the currently attached Sprite.
        action.kind === "exec" ? scope : undefined,
        (fly) =>
          command(fly, action, g, checkout, () => {
            submitted = true;
          }),
        computer,
      );
      if (!current()) throw Error();
      return result;
    } catch {
      // A paired client can discard its retry key on a definitive refusal.
      // A lost acknowledgement after dispatch must keep that key instead.
      if (submitted && verifier === undefined) throw Error("Command receipt unavailable");
      return refused(
        "Command unavailable. Check the Computer, Working Tree, permissions and original key. Retry an uncertain launch with the same key.",
      );
    }
  }

  async owner(method: string, data: unknown) {
    // Hold the current Project binding across the provider's cold-state
    // lookup. Reject overlapping dispatch, sync, alarms and reassignment.
    if (method === "compute/release-unknown") {
      if (this.changing || this.calls || this.mounting) throw Error("Computer busy");
      this.changing = true;
      try {
        return await this.fly.owner(method, data);
      } finally {
        this.changing = false;
      }
    }
    return this.run(undefined, (fly) => fly.owner(method, data));
  }
  alarm() {
    return this.run(undefined, (fly) => fly.alarm());
  }
  async person(raw: ProcessAction, project?: Scope) {
    const action = checked(raw);
    let scope: Scope | undefined;
    if (action.kind === "resources" || action.kind === "plan") {
      scope = project ?? personal;
      if (action.kind === "plan" && action.tree != null && action.tree !== scope.id)
        throw Error("Conflicting Project");
    } else if (action.kind === "start") {
      const id = await this.run(undefined, (fly) => fly.plannedTree(action.id));
      if (!id || (project && project.id !== id)) throw Error("Unknown Process");
      scope = this.stored(id);
    }
    return this.run(scope, (fly) => fly.person(action));
  }
  // The Dispatcher supplies the Thread and its Project. Discovery cannot
  // grant a different tree or bypass a saved Files only selection.
  private async treeTool(
    id: string,
    message: AgentRequest,
    scope: Scope,
  ): Promise<Preview | Receipt | Checkpoint> {
    const { name, args, key } = message.kind === "preview" ? message.request : message.operation;
    const lookup = name === "weave_computers" || name === "weave_attachments";
    const computer = args.computer;
    const prior = message.kind === "execute" ? message.operation.target.process : undefined;
    const offered = message.kind === "preview" ? message.request.offered : prior?.offered;
    const tree = prior?.tree ?? scope.id;
    if (!offered || !key || !id || id === "person" || tree !== scope.id) throw Error();
    const allowed = () => typeof computer === "string" && offered.includes(computer) && args.tree === tree;
    if (!lookup && !allowed()) throw Error();
    const list = await this.fly.inventory();
    const target = list.find((c) => c.id === computer);
    if (!lookup && (!target || (name === "weave_attach" && !target.available))) throw Error();
    const revision =
      prior?.revision ??
      (name === "weave_attach"
        ? await this.run(
            scope,
            (fly) => fly.currentRevision(tree),
            typeof computer === "string" ? computer : undefined,
          )
        : undefined);
    if (args.revision != null && args.revision !== revision) throw Error();
    const approval = digest(["mount", id, key, name, args, tree, offered, revision ?? null]);
    if (message.kind === "preview") {
      const summary = lookup
        ? "List authorized Computers and attachments"
        : (name === "weave_attach" ? "Attach " : "Detach ") +
          scope.name +
          " · " +
          computer +
          (revision ? " · revision " + revision : "") +
          (target?.limitCents && name === "weave_attach"
            ? " · wakes managed Computer · $" + (target.limitCents / 100).toFixed(2) + " monthly limit"
            : "");
      return { confirm: !lookup, summary, offered, tree, approval, ...(revision ? { revision } : {}) };
    }
    const { answer, service } = message.operation;
    if (
      message.cancel ||
      service !== "processes" ||
      prior?.approval !== approval ||
      (!lookup && (answer?.kind !== "decision" || !answer.allow))
    )
      return { state: "failed", text: "Attachment not authorized" };
    if (lookup) {
      const result =
        name === "weave_computers"
          ? { tree, computers: list.filter((c) => offered.includes(c.id)) }
          : {
              attachments: attachments(database(this.storage))
                .list((k) => this.stored(k))
                .filter((a) => a.tree === tree && offered.includes(a.computer)),
            };
      return { state: "succeeded", text: JSON.stringify(result) };
    }
    if (typeof computer !== "string") throw Error();
    const action: Mount =
      name === "weave_attach"
        ? { kind: "attach", computer, tree, key, revision }
        : { kind: "detach", computer, tree, key };
    const result = await this.attachment(action, scope, id, allowed);
    if (result.kind === "attachmentProgress") return result;
    return { state: result.kind === "refused" ? "failed" : "succeeded", text: JSON.stringify(result) };
  }

  async agent(id: string, request: AgentRequest, project?: Scope): Promise<Preview | Receipt | Checkpoint> {
    let scope = project ?? personal;
    let target: string | undefined;
    const { name, args } = request.kind === "preview" ? request.request : request.operation;
    if (["weave_computers", "weave_attachments", "weave_attach", "weave_detach"].includes(name))
      return this.treeTool(id, request, scope);
    if (request.kind === "preview" && name === "weave_exec") {
      const r = request.request;
      const computer = args.computer;
      if (
        typeof computer !== "string" ||
        r.computer !== computer ||
        !r.offered?.includes(computer) ||
        (args.tree != null && (r.tree !== scope.id || args.tree !== scope.id)) ||
        !(await this.fly.inventory()).some((c) => c.id === computer && c.available)
      )
        throw Error("Computer unavailable");
      target = computer;
      if (args.tree == null) {
        if (args.revision != null) throw Error("No Working Tree");
        scope = local;
        request = {
          kind: "preview",
          request: { home: null, name, args: r.args, key: r.key, tree: local.id, computer },
        };
      }
    } else {
      const handle =
        request.kind === "execute"
          ? request.operation.target.process?.id
          : name === "weave_api" && args.args && typeof args.args === "object" && !Array.isArray(args.args)
            ? args.args.id
            : undefined;
      if (typeof handle === "string") {
        const job = this.grants.jobs.read(handle, true);
        if (job.caller !== id && job.info.controller !== id) throw Error("Command unavailable");
        scope = this.stored(job.info.tree);
        target = job.info.computer;
      } else if (name === "weave_api") {
        scope = this.fly.scope;
      }
    }
    return this.run(name === "weave_api" ? undefined : scope, (fly) => fly.agent(id, request), target);
  }
}
