import { createHash } from "node:crypto";
import type {
  CommandResult,
  ComputeAction,
  ComputeGrant,
  ComputeResult,
  ComputeReview,
  ProcessAction,
  ProcessResult,
  ProcessMode,
  ResourceChoices,
  ResourceOption,
} from "../../../protocol/thread/v2.ts";
import type { Availability } from "../../../protocol/compute/policy.ts";
import type { ComputerPool } from "../../compute/pool.ts";
import type { Operation } from "../../../protocol/compute/service.ts";
import { checked, inaccessible, requirements, type ClientAction, type Plan } from "../contract.ts";
import { clientPrefix, type Clients, type Inventory, type Processes } from "../index.ts";
import { planLifetime, type Job } from "../store.ts";
import { Ledger, deny, ownerAction } from "./ledger.ts";
import { selection } from "../../compute/resources.ts";

export type Decision = Extract<ComputeAction, { kind: "decide" }>;
type Placement = Pick<
  ComputeReview,
  | "project"
  | "tree"
  | "directory"
  | "revision"
  | "computer"
  | "profile"
  | "environment"
  | "limitMs"
  | "costMicros"
  | "billing"
  | "monthlyLimitMicros"
  | "shared"
> & { mode: ProcessMode; availability: Availability; requiresApproval: boolean };
type Choice = ResourceOption & { capabilities: ReturnType<ComputerPool["capabilities"]> };
export type ExternalResult =
  | Exclude<ProcessResult, { kind: "plan" | "resources" }>
  | (Plan & { placement: Placement })
  | { kind: "resources"; choices: Omit<ResourceChoices, "options"> & { options: Choice[] } }
  | { kind: "waiting" | "denied"; id: string };
export type ExternalAction = ClientAction & { requirements?: unknown };

// Only the Dispatcher sees the connection secret. No model parameter,
// session label or paired device credential can select a caller.
export function verifier(authorization: unknown) {
  if (typeof authorization !== "string" || !/^Bearer weave_compute_[\w-]{43}$/.test(authorization))
    return deny();
  return createHash("sha256").update(authorization.slice(7), "ascii").digest("hex");
}

function mayExecute(g: ComputeGrant, background: boolean, terminal = false) {
  const { treeAccess, permissions } = g.policy;
  return (
    treeAccess === "write" &&
    permissions.includes(terminal ? "terminal" : "run") &&
    (!background || permissions.includes("background"))
  );
}

function permits(g: ComputeGrant, action: ClientAction) {
  const { permissions } = g.policy;
  switch (action.kind) {
    case "resources":
    case "list":
    case "inspect":
      return permissions.includes("inspect");
    case "logs":
      return permissions.includes("logs") && !action.screen;
    case "stop":
      return permissions.includes("stop");
    case "input":
    case "resize":
      return permissions.includes("control") && mayExecute(g, false, true);
    case "plan":
      return mayExecute(g, !!action.background, action.shell != null);
    case "start":
      return mayExecute(g, false) || mayExecute(g, false, true);
    default:
      return false;
  }
}

function matches(g: ComputeGrant, op: Operation, observing = false) {
  const { tree, placement, decision } = op.target;
  const { computers, trustShared, allowMetered, maxSeconds } = g.policy;
  const client = decision?.client;
  if (!client || !tree || !placement) return false;
  if (!g.personal && (tree !== g.tree || !computers.includes(placement.computer))) return false;
  if (observing) return true;
  return (
    (op.name === "weave_shell" || op.name === "weave_terminal") &&
    client.version === g.version &&
    mayExecute(g, op.args.background === true, op.name === "weave_terminal") &&
    (!client.shared || trustShared) &&
    (client.billing !== "metered" || allowMetered) &&
    (!g.personal || client.billing !== "metered" || (client.monthlyLimitMicros ?? 0) > 0) &&
    !!decision.limitMs &&
    decision.limitMs <= maxSeconds * 1000 &&
    decision.warmMs === 0
  );
}

// The same database owns grant versions, quota, reviews and Processes.
// No external call or alarm is required to expire or revoke authority.
export class ComputeGrants extends Ledger {
  // Status is per connection. Never reveal another caller's Process or
  // claim that an offline checkout (including folder sync) is up to date.
  publications(grant: ComputeGrant) {
    if (!grant.policy.permissions.includes("inspect")) return undefined;
    const jobs = this.db
      .prepare(
        "SELECT id FROM processes WHERE caller=? AND approved=1 AND " +
          "(active=1 OR (json_extract(data,'$.info.state') IN ('unknown','conflict','publishing') " +
          "AND json_extract(data,'$.coldRelease.at') IS NULL)) ORDER BY seq DESC LIMIT 65",
      )
      .all(clientPrefix + grant.id);
    const pending = [];
    for (const row of jobs.slice(0, 64)) {
      const job = this.jobs.read(String(row.id));
      if (job.info.tree !== grant.tree || !matches(grant, job.op, true)) continue;
      const { id, state, computer, revision, exitCode, published } = job.info;
      pending.push({ id, state, computer, revision, exitCode, published });
    }
    return { pending, more: jobs.length > 64 };
  }

  hooks(inventory: (checkout?: string) => Inventory): Clients {
    return {
      active: (id) => this.read(id).state === "active",
      label: (id) => this.active(id).name,
      terminalControl: (id) => this.active(id).policy.permissions.includes("control"),
      permits: (id, action) => permits(this.active(id), action),
      resources: (id, checkout) => {
        const g = this.active(id);
        // Offer only concrete authorized installations. Never combine the
        // owner's automatic default with a different Project or Computer.
        const options = inventory(checkout).options.filter(
          (o) =>
            o.tree &&
            o.computer &&
            (g.personal || (o.tree === g.tree && g.policy.computers.includes(o.computer))),
        );
        return { options, defaults: options.length === 1 ? selection(options[0]) : undefined };
      },
      restrict: (id, inner, observing) => ({
        resolve: (r) => {
          const g = this.active(id);
          const p = g.policy;
          if (
            !mayExecute(g, r.args.background === true, r.name === "weave_terminal") ||
            !r.tree ||
            (!g.personal && r.tree !== g.tree) ||
            (r.name !== "weave_shell" && r.name !== "weave_terminal") ||
            !r.computer ||
            (!g.personal && !p.computers.includes(r.computer)) ||
            g.admitted >= p.maxRuns
          )
            return null;
          const needs = inner.resolve(r);
          if (!needs || needs.tree !== r.tree) return null;
          return {
            ...needs,
            computers: (g.personal ? [r.computer] : p.computers).filter(
              (c) => !needs.computers || needs.computers.includes(c),
            ),
            maxCostMicros: Math.min(needs.maxCostMicros ?? 0, Math.max(0, p.budgetMicros - g.reservedMicros)),
            warmMs: 0,
            client: {
              version: g.version,
              maxSeconds: p.maxSeconds,
              trustShared: p.trustShared,
              allowMetered: p.allowMetered,
            },
          };
        },
        current: (op) => matches(this.active(id), op, observing) && inner.current(op),
      }),
      approved: (id, plan, paired) => this.reserve(id, plan, paired),
    };
  }

  // Validate scope and action before considering a Project handover.
  validate(id: string, raw: unknown) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return deny();
    const { requirements: limits, ...rest } = raw as ExternalAction;
    const action = checked(rest as ProcessAction) as ClientAction;
    if (limits !== undefined && action.kind !== "plan") return deny();
    const constraints = limits === undefined ? undefined : requirements.parse(limits);
    const grant = this.active(id);
    if (
      !permits(grant, action) ||
      // A file-capable agent must carry the selected position through
      // placement. Never silently run on a newer save.
      (action.kind === "plan" &&
        grant.policy.permissions.some((p) => p === "readFiles" || p === "editFiles") &&
        constraints?.revision === undefined) ||
      "project" in action ||
      "tree" in action ||
      (action.kind === "plan" &&
        (action.shell != null
          ? action.command != null || action.background != null || !/^(bash|sh|zsh)$/.test(action.shell)
          : typeof action.command !== "string" || !action.command.isWellFormed())) ||
      (action.kind === "input" && (!action.text.isWellFormed() || !action.text.length))
    )
      return deny();
    if ("id" in action) {
      const job = this.jobs.read(action.id, action.kind === "start");
      if (
        job.caller !== clientPrefix + id ||
        !matches(grant, job.op, job.approved) ||
        ((action.kind === "input" || action.kind === "resize") && job.op.name !== "weave_terminal") ||
        (action.kind === "start" &&
          !mayExecute(grant, job.op.args.background === true, job.op.name === "weave_terminal")) ||
        (action.kind === "start" && action.approval !== job.plan.approval)
      )
        return deny();
    }
    return { grant, action, constraints };
  }

  async request(jobs: Processes, id: string, raw: unknown, checkout?: string): Promise<ExternalResult> {
    try {
      const { grant: g, action, constraints } = this.validate(id, raw);
      if (
        action.kind === "start" &&
        (!g.policy.automatic || this.jobs.read(action.id, true).op.name === "weave_terminal")
      ) {
        const answer = this.jobs.atomic(() => {
          const job = this.jobs.read(action.id, true);
          if (job.approved) return;
          const review = this.review(g, job, action.approval);
          if (!jobs.allowed(job.caller, job)) return deny();
          const prior = this.pending(action.id);
          if (prior) {
            if (prior.decision === "denied") return "denied";
            if (prior.decision !== "pending") return deny();
          } else {
            this.checkQuota(g, job);
            this.db
              .prepare(
                "INSERT INTO compute_reviews(id,subject,approval,version,decision,expires) VALUES(?,?,?,?,'pending',?)",
              )
              .run(action.id, g.id, review.approval, g.version, review.expiresAt);
          }
          return "waiting";
        });
        if (answer) return { kind: answer, id: action.id };
      }
      const result = await jobs.client(id, checkout).request(action, constraints);
      if (this.active(id).version !== g.version) return deny();
      if (result.kind === "resources") {
        const options = result.choices.options.map((o) => ({
          ...o,
          capabilities: o.computer ? jobs.pool.capabilities(o.computer) : null,
          online: !!o.computer && jobs.pool.online(o.computer),
        }));
        return { ...result, choices: { ...result.choices, options } };
      }
      if (result.kind === "plan") {
        const { info: m, op } = this.jobs.read(result.id, true);
        const { decision, placement: target } = op.target;
        if (!decision?.client || !decision.limitMs || !target) return deny();
        const placement: Placement = {
          project: g.personal ? m.tree : g.project,
          tree: m.tree,
          directory: m.directory,
          revision: m.revision,
          computer: m.computer,
          profile: target.profile.id,
          environment: m.environment,
          mode: m.mode,
          limitMs: decision.limitMs,
          costMicros: decision.costMicros,
          billing: decision.client.billing,
          monthlyLimitMicros: decision.client.monthlyLimitMicros ?? null,
          shared: decision.client.shared,
          availability: decision.availability,
          requiresApproval: !g.policy.automatic || m.mode === "terminal",
        };
        return { ...result, placement };
      }
      return result;
    } catch {
      throw Error(inaccessible);
    }
  }

  reviewStatus(g: ComputeGrant, job: Job): CommandResult {
    const { id } = job.info;
    const row = this.pending(id);
    if (
      !g.policy.permissions.includes("inspect") ||
      !row ||
      row.subject !== g.id ||
      row.version !== g.version ||
      job.caller !== clientPrefix + g.id
    )
      return deny();
    if (row.decision === "denied") return { kind: "refused", message: "The owner declined this command." };
    if (row.decision !== "pending" || Number(row.expires) <= this.now()) return deny();
    return { kind: "waiting", id, message: "Waiting for the owner in Weave Home → Awaiting your approval." };
  }

  private pending(id: string) {
    return this.db.prepare("SELECT * FROM compute_reviews WHERE id=?").get(id);
  }
  private review(g: ComputeGrant, job: Job, approval: string): ComputeReview {
    const { op, info } = job;
    const { decision, placement } = op.target;
    const expiresAt = Math.min(info.createdAt + planLifetime, g.policy.expiresAt);
    if (
      job.caller !== clientPrefix + g.id ||
      job.approved ||
      job.plan.approval !== approval ||
      !matches(g, op) ||
      !decision?.client ||
      !placement ||
      decision.reference !== approval ||
      this.now() >= expiresAt ||
      (op.name === "weave_terminal" ? typeof op.args.shell !== "string" : typeof op.args.command !== "string")
    )
      return deny();
    const { billing, monthlyLimitMicros, shared } = decision.client;
    return {
      id: info.id,
      approval,
      grant: g.id,
      version: g.version,
      name: g.name,
      project: g.personal ? info.tree : g.project,
      projectName: g.personal ? this.projectName(info.tree) : g.projectName,
      tree: info.tree,
      directory: info.directory,
      revision: info.revision,
      computer: placement.computer,
      environment: info.environment,
      profile: placement.profile.id,
      command:
        op.name === "weave_terminal"
          ? String(op.args.script ?? "/bin/" + op.args.shell)
          : String(op.args.command),
      ...(op.name === "weave_terminal" ? { terminalControl: info.controller === job.caller } : {}),
      background: op.args.background === true,
      limitMs: decision.limitMs!,
      costMicros: decision.costMicros,
      billing,
      monthlyLimitMicros: monthlyLimitMicros ?? null,
      shared,
      createdAt: info.createdAt,
      expiresAt,
    };
  }
  approvals(action: Extract<ComputeAction, { kind: "approvals" }>): ComputeResult {
    ownerAction.parse(action);
    const rows = this.db
      .prepare(
        "SELECT seq,id,subject,approval FROM compute_reviews WHERE decision='pending' AND expires>? AND seq<? ORDER BY seq DESC LIMIT 7",
      )
      .all(this.now(), action.before ?? Number.MAX_SAFE_INTEGER);
    const approvals = rows
      .slice(0, 6)
      .map((row) =>
        this.review(
          this.active(String(row.subject)),
          this.jobs.read(String(row.id), true),
          String(row.approval),
        ),
      );
    return { kind: "approvals", approvals, before: rows.length > 6 ? Number(rows[5].seq) : null };
  }
  // An exact replay of a recorded decision is only an acknowledgement.
  // A deny (including a race with an allow) never needs a provider.
  decide(action: Decision): ComputeGrant | null {
    ownerAction.parse(action);
    return this.jobs.atomic(() => {
      const row = this.pending(action.id);
      if (!row || row.approval !== action.approval) return deny();
      if (row.decision === (action.allow ? "approved" : "denied")) return null;
      if (row.decision !== "pending") return deny();
      const g = this.active(String(row.subject));
      const review = this.review(g, this.jobs.read(action.id, true), action.approval);
      // An older client can deny any proposal. A generic "approve once"
      // cannot delegate keyboard control over a persistent shell.
      if ((action.allowControl === true) !== (action.allow && review.terminalControl === true)) return deny();
      if (action.allow)
        return g.personal
          ? { ...g, project: review.project, projectName: review.projectName, tree: review.tree }
          : g;
      this.db.prepare("UPDATE compute_reviews SET decision='denied' WHERE id=?").run(action.id);
      return null;
    });
  }

  private checkQuota(g: ComputeGrant, job: Job) {
    const { maxConcurrent, maxRuns, budgetMicros } = g.policy;
    const cost = job.op.target.decision!.costMicros;
    if (
      g.admitted >= maxRuns ||
      this.occupied(g.id) >= maxConcurrent ||
      !Number.isSafeInteger(cost) ||
      cost < 0 ||
      cost > budgetMicros - g.reservedMicros
    )
      return deny();
    return cost;
  }
  // Called inside the synchronous first-admission transaction. A failed
  // Process write must roll back both the decision and the reservation.
  private reserve(id: string, plan: Readonly<Plan>, paired: boolean) {
    const g = this.active(id);
    const job = this.jobs.read(plan.id, true);
    this.review(g, job, plan.approval);
    const cost = this.checkQuota(g, job);
    // One Terminal can execute many commands. Never infer consent from automatic runs.
    if (g.policy.automatic && job.op.name !== "weave_terminal") {
      if (paired || this.pending(plan.id)) return deny();
    } else if (
      !paired ||
      this.db
        .prepare(
          "UPDATE compute_reviews SET decision='approved' WHERE id=? AND subject=? AND approval=? AND version=? AND decision='pending' AND expires>?",
        )
        .run(plan.id, id, plan.approval, g.version, this.now()).changes !== 1
    )
      return deny();
    g.admitted++;
    g.reservedMicros += cost;
    this.save(g);
    return true;
  }
}
