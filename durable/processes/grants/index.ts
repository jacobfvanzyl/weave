import { createHash } from "node:crypto";
import type {
  ComputeAction,
  ComputeGrant,
  ComputeResult,
  ComputeReview,
  ProcessAction,
  ProcessResult,
} from "../../../protocol/thread/v2.ts";
import type { Operation } from "../../../protocol/compute/service.ts";
import { checked, inaccessible, type ClientAction, type Plan } from "../contract.ts";
import { clientPrefix, type Clients, type Inventory, type Processes } from "../index.ts";
import { planLifetime, type Job } from "../store.ts";
import { Ledger, deny, ownerAction } from "./ledger.ts";
import { selection } from "../../compute/resources.ts";

export type Decision = Extract<ComputeAction, { kind: "decide" }>;
export type ExternalResult = ProcessResult | { kind: "waiting" | "denied"; id: string };

// Only the Dispatcher sees the connection secret. No model parameter,
// session label or paired device credential can select a caller.
export function verifier(authorization: unknown) {
  if (typeof authorization !== "string" || !/^Bearer weave_compute_[\w-]{43}$/.test(authorization))
    return deny();
  return createHash("sha256").update(authorization.slice(7), "ascii").digest("hex");
}

function mayExecute(g: ComputeGrant, background: boolean) {
  const { treeAccess, permissions } = g.policy;
  return (
    treeAccess === "write" &&
    permissions.includes("run") &&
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
    case "plan":
      return mayExecute(g, !!action.background);
    case "start":
      return mayExecute(g, false);
    default:
      return false;
  }
}

function matches(g: ComputeGrant, op: Operation, observing = false) {
  const { tree, placement, decision } = op.target;
  const { computers, trustShared, allowMetered, maxSeconds } = g.policy;
  const client = decision?.client;
  if (!client || tree !== g.tree || !placement || !computers.includes(placement.computer)) return false;
  if (observing) return true;
  return (
    op.name === "weave_shell" &&
    client.version === g.version &&
    mayExecute(g, op.args.background === true) &&
    (!client.shared || trustShared) &&
    (client.billing !== "metered" || allowMetered) &&
    !!decision.limitMs &&
    decision.limitMs <= maxSeconds * 1000 &&
    decision.warmMs === 0
  );
}

// The same database owns grant versions, quota, reviews and Processes.
// No external call or alarm is required to expire or revoke authority.
export class ComputeGrants extends Ledger {
  hooks(inventory: () => Inventory): Clients {
    return {
      active: (id) => this.read(id).state === "active",
      label: (id) => this.active(id).name,
      permits: (id, action) => permits(this.active(id), action),
      resources: (id) => {
        const g = this.active(id);
        // Offer only concrete authorized installations. Never combine the
        // owner's automatic default with a different Project or Computer.
        const options = inventory().options.filter(
          (o) => o.tree === g.tree && o.computer && g.policy.computers.includes(o.computer),
        );
        return { options, defaults: options.length === 1 ? selection(options[0]) : undefined };
      },
      restrict: (id, inner, observing) => ({
        resolve: (r) => {
          const g = this.active(id);
          const p = g.policy;
          if (
            !mayExecute(g, r.args.background === true) ||
            r.tree !== g.tree ||
            r.name !== "weave_shell" ||
            !r.computer ||
            !p.computers.includes(r.computer) ||
            g.admitted >= p.maxRuns
          )
            return null;
          const needs = inner.resolve(r);
          if (!needs || needs.tree !== g.tree) return null;
          return {
            ...needs,
            computers: p.computers.filter((c) => !needs.computers || needs.computers.includes(c)),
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
    const action = checked(raw as ProcessAction) as ClientAction;
    const grant = this.active(id);
    if (
      !permits(grant, action) ||
      "project" in action ||
      "tree" in action ||
      "shell" in action ||
      (action.kind === "plan" && (typeof action.command !== "string" || !action.command.isWellFormed()))
    )
      return deny();
    if ("id" in action) {
      const job = this.jobs.read(action.id, action.kind === "start");
      if (
        job.caller !== clientPrefix + id ||
        !matches(grant, job.op, job.approved) ||
        (action.kind === "start" && action.approval !== job.plan.approval)
      )
        return deny();
    }
    return { grant, action };
  }

  async request(jobs: Processes, id: string, raw: unknown): Promise<ExternalResult> {
    try {
      const { grant: g, action } = this.validate(id, raw);
      if (action.kind === "start" && !g.policy.automatic) {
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
      const result = await jobs.client(id).request(action);
      if (this.active(id).version !== g.version) return deny();
      return result;
    } catch {
      throw Error(inaccessible);
    }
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
      typeof op.args.command !== "string"
    )
      return deny();
    const { billing, monthlyLimitMicros, shared } = decision.client;
    return {
      id: info.id,
      approval,
      grant: g.id,
      version: g.version,
      name: g.name,
      project: g.project,
      projectName: g.projectName,
      tree: g.tree,
      directory: info.directory,
      revision: info.revision,
      computer: placement.computer,
      environment: info.environment,
      profile: placement.profile.id,
      command: op.args.command,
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
      this.review(g, this.jobs.read(action.id, true), action.approval);
      if (action.allow) return g;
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
    if (g.policy.automatic) {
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
