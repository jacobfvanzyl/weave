// One grant names a connection, including reconnects. Only its verifier
// reaches SQLite. The public grant ID cannot authenticate a connection.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type {
  ComputeAction,
  ComputeGrant,
  ComputePolicy,
  ComputeResult,
} from "../../../protocol/thread/v2.ts";
import type { Database } from "../../compute/database.ts";
import { digest } from "../../compute/proposal.ts";
import { ProcessStore } from "../store.ts";
import { inaccessible } from "../contract.ts";
import { clientPrefix } from "../index.ts";

const identifier = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const grantId = z.string().regex(/^cg-[\w-]{22}$/);
const request = z.string().regex(/^mc-[A-Za-z0-9_-]{22}$/);
const verifier = z.string().regex(/^[a-f0-9]{64}$/);
const before = z.int().positive().nullish();
const policy = z
  .strictObject({
    computers: z.array(identifier).max(32),
    permissions: z
      .array(
        z.enum([
          "inspect",
          "logs",
          "run",
          "background",
          "stop",
          "terminal",
          "control",
          "readFiles",
          "editFiles",
        ]),
      )
      .max(9),
    treeAccess: z.enum(["none", "read", "write"]),
    expiresAt: z.int().positive().max(8640000000000000),
    maxSeconds: z.int().min(1).max(3600),
    maxConcurrent: z.int().min(1).max(64),
    maxRuns: z.int().min(1),
    budgetMicros: z.int().nonnegative(),
    automatic: z.boolean(),
    allowMetered: z.boolean(),
    trustShared: z.boolean(),
  })
  .refine(
    (p) =>
      new Set(p.computers).size === p.computers.length &&
      new Set(p.permissions).size === p.permissions.length &&
      (p.computers.length > 0 ||
        (p.permissions.length > 0 && p.permissions.every((p) => p === "readFiles" || p === "editFiles"))) &&
      (!p.permissions.includes("readFiles") || p.treeAccess !== "none") &&
      (!p.permissions.includes("editFiles") || p.treeAccess === "write") &&
      (!p.permissions.includes("run") || p.treeAccess === "write") &&
      (!p.permissions.includes("background") || p.permissions.includes("run")) &&
      (!p.permissions.includes("terminal") || p.treeAccess === "write") &&
      (!p.permissions.includes("control") || p.permissions.includes("terminal")) &&
      (!p.automatic || p.permissions.includes("run")),
  );
const name = z
  .string()
  .min(1)
  .max(80)
  .refine((s) => s === s.trim() && s.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(s));
const machine = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/)
  .refine((id) => !["fly-sprite", "sprite"].includes(id));
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const feature = z.string().regex(/^[a-zA-Z0-9_.+-]{1,64}$/);
export const registration = z.strictObject({
  id: machine,
  origin: z.string().min(1).max(512),
  publicKey,
  os: z.enum(["macos", "linux"]),
  arch: feature,
  tools: z.array(feature).max(64),
  hardware: z.array(feature).max(32),
});
export const ownerAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("lookup"), code: z.string().regex(/^[a-f0-9]{5}[- ]?[a-f0-9]{5}$/i) }),
  z.strictObject({ kind: z.literal("link"), request, name }),
  z.strictObject({ kind: z.literal("register"), registration }),
  z.strictObject({ kind: z.literal("computers") }),
  z.strictObject({ kind: z.literal("unregister"), id: machine, publicKey }),
  z.strictObject({ kind: z.literal("reconnect"), id: machine }),
  z.strictObject({
    kind: z.literal("connect"),
    name,
    project: identifier,
    request,
    policy,
  }),
  z.strictObject({
    kind: z.literal("issue"),
    name,
    project: identifier,
    fingerprint: verifier,
    policy,
  }),
  z.strictObject({ kind: z.literal("grants"), before }),
  z.strictObject({ kind: z.literal("grant"), id: grantId }),
  z.strictObject({ kind: z.literal("narrow"), id: grantId, version: z.int().positive(), policy }),
  z.strictObject({ kind: z.literal("revoke"), id: grantId }),
  z.strictObject({ kind: z.literal("approvals"), before }),
  z.strictObject({
    kind: z.literal("decide"),
    id: z.string().regex(/^wp-[\w-]{22}$/),
    approval: z.string().regex(/^[a-f0-9]{64}$/),
    allow: z.boolean(),
    allowControl: z.boolean().nullish(),
  }),
]) satisfies z.ZodType<ComputeAction>;

type Manage = Exclude<
  ComputeAction,
  {
    kind:
      | "approvals"
      | "decide"
      | "connect"
      | "register"
      | "computers"
      | "unregister"
      | "reconnect"
      | "lookup"
      | "link";
  }
>;
export type GrantScope = { id: string; name: string; tree: string };

// A personal link delegates use of the owner's existing installations.
// No per-link purchase authority. Only fixed resources and the existing
// monthly-capped provider can run without an additional reservation.
function personalPolicy(): ComputePolicy {
  return {
    computers: [],
    permissions: [
      "inspect",
      "logs",
      "run",
      "background",
      "stop",
      "terminal",
      "control",
      "readFiles",
      "editFiles",
    ],
    treeAccess: "write",
    expiresAt: 8640000000000000,
    maxSeconds: 3600,
    maxConcurrent: 64,
    maxRuns: Number.MAX_SAFE_INTEGER,
    budgetMicros: 0,
    automatic: true,
    allowMetered: true,
    trustShared: true,
  };
}

function subset(n: ComputePolicy, p: ComputePolicy) {
  const rank = { none: 0, read: 1, write: 2 };
  return (
    n.computers.every((c) => p.computers.includes(c)) &&
    n.permissions.every((c) => p.permissions.includes(c)) &&
    rank[n.treeAccess] <= rank[p.treeAccess] &&
    n.expiresAt <= p.expiresAt &&
    n.maxConcurrent <= p.maxConcurrent &&
    n.maxRuns <= p.maxRuns &&
    n.maxSeconds <= p.maxSeconds &&
    n.budgetMicros <= p.budgetMicros &&
    (!n.automatic || p.automatic) &&
    (!n.allowMetered || p.allowMetered) &&
    (!n.trustShared || p.trustShared)
  );
}
export function deny(): never {
  throw Error(inaccessible);
}

export class Ledger {
  readonly db: Database;
  readonly jobs: ProcessStore;
  readonly now: () => number;
  readonly projectName: (tree: string) => string;
  constructor(
    db: Database,
    now: () => number = Date.now,
    projectName: (tree: string) => string = (tree) => tree,
  ) {
    this.projectName = projectName;
    this.db = db;
    this.jobs = new ProcessStore(db);
    this.now = now;
    db.exec(
      "CREATE TABLE IF NOT EXISTS compute_grants(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,verifier TEXT UNIQUE NOT NULL,request TEXT NOT NULL,record TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS compute_reviews(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,subject TEXT NOT NULL,approval TEXT NOT NULL,version INTEGER NOT NULL,decision TEXT NOT NULL,expires INTEGER NOT NULL);" +
        "CREATE INDEX IF NOT EXISTS compute_waiting ON compute_reviews(decision,seq);",
    );
  }

  authenticate(verifier: string, redeemFor?: string) {
    const row = this.db.prepare("SELECT id FROM compute_grants WHERE verifier=?").get(verifier);
    if (!row) return deny();
    const grant = this.active(String(row.id));
    if (redeemFor !== undefined && grant.id !== redeemFor) return deny();
    // Only a validated authorization-code exchange completes the link.
    // Abandoning a browser or denying consent leaves no lasting authority.
    if (grant.signInUntil != null) {
      if (redeemFor !== grant.id || !grant.personal) return deny();
      delete grant.signInUntil;
      this.save(grant);
    }
    return grant;
  }
  read(id: string): ComputeGrant {
    const row = this.db.prepare("SELECT record FROM compute_grants WHERE id=?").get(id);
    if (!row) return deny();
    const g: ComputeGrant = JSON.parse(String(row.record));
    if (g.state === "active" && this.now() >= (g.signInUntil ?? g.policy.expiresAt)) g.state = "expired";
    return g;
  }
  active(id: string) {
    const g = this.read(id);
    return g.state === "active" ? g : deny();
  }
  occupied(id: string) {
    // An ambiguous receipt may still own a live lease. It never frees a
    // concurrency slot merely because the monitor has stopped polling.
    return Number(
      this.db
        .prepare(
          "SELECT count(*) AS n FROM processes WHERE caller=? AND approved=1 AND " +
            "(active=1 OR (json_extract(data,'$.info.state')='unknown' AND json_extract(data,'$.coldRelease.at') IS NULL))",
        )
        .get(clientPrefix + id)!.n,
    );
  }
  private visible(g: ComputeGrant) {
    return { ...g, active: this.occupied(g.id) };
  }
  save(g: ComputeGrant) {
    this.db.prepare("UPDATE compute_grants SET record=? WHERE id=?").run(JSON.stringify(g), g.id);
  }
  // Only the Dispatcher can supply the pending browser's verifier. Neither a
  // wildcard Project nor a caller-supplied policy can mint a personal link.
  link(action: Extract<ComputeAction, { kind: "link" }>, fingerprint: string) {
    ownerAction.parse(action);
    verifier.parse(fingerprint);
    return this.jobs.atomic(() =>
      this.create(
        action.name,
        fingerprint,
        personalPolicy(),
        { id: "", name: "All Projects", tree: "" },
        true,
      ),
    );
  }
  private create(
    name: string,
    fingerprint: string,
    policy: ComputePolicy,
    scope: GrantScope,
    personal = false,
  ): ComputeResult {
    const { id: project, tree } = scope;
    const hash = digest({ project, tree, name, policy, ...(personal ? { personal } : {}) });
    const prior = this.db.prepare("SELECT id,request FROM compute_grants WHERE verifier=?").get(fingerprint);
    if (prior) {
      if (prior.request !== hash) return deny();
      return { kind: "grant", grant: this.visible(this.read(String(prior.id))) };
    }
    const createdAt = this.now();
    if (policy.expiresAt <= createdAt) return deny();
    const grant: ComputeGrant = {
      id: "cg-" + randomBytes(16).toString("base64url"),
      name,
      ...(personal ? { personal, signInUntil: createdAt + 600_000 } : {}),
      project,
      projectName: scope.name,
      tree,
      version: 1,
      createdAt,
      state: "active",
      policy,
      admitted: 0,
      reservedMicros: 0,
      active: 0,
    };
    this.db
      .prepare("INSERT INTO compute_grants(id,verifier,request,record) VALUES(?,?,?,?)")
      .run(grant.id, fingerprint, hash, JSON.stringify(grant));
    return { kind: "grant", grant };
  }
  manage(action: Manage, scope?: GrantScope): ComputeResult {
    ownerAction.parse(action);
    return this.jobs.atomic<ComputeResult>(() => {
      if (action.kind === "grants") {
        const rows = this.db
          .prepare("SELECT seq,id FROM compute_grants WHERE seq<? ORDER BY seq DESC LIMIT 33")
          .all(action.before ?? Number.MAX_SAFE_INTEGER);
        return {
          kind: "grants",
          grants: rows.slice(0, 32).map((r) => this.visible(this.read(String(r.id)))),
          before: rows.length > 32 ? Number(rows[31].seq) : null,
        };
      }
      if (action.kind === "issue") {
        if (!scope || scope.id !== action.project || !scope.tree) return deny();
        return this.create(action.name, action.fingerprint, action.policy, scope);
      }
      const g = this.read(action.id);
      if (action.kind === "narrow") {
        if (g.personal) return deny(); // Unlink and create a scoped grant instead.
        if (g.version === action.version + 1 && digest(g.policy) === digest(action.policy))
          return { kind: "grant", grant: this.visible(g) };
        if (g.state !== "active" || g.version !== action.version || !subset(action.policy, g.policy))
          return deny();
        // Reapplying the same limits cannot invalidate a pending decision.
        if (digest(g.policy) === digest(action.policy)) return { kind: "grant", grant: this.visible(g) };
        g.policy = action.policy;
      } else if (action.kind === "revoke" && g.state !== "revoked") g.state = "revoked";
      else return { kind: "grant", grant: this.visible(g) };
      g.version++;
      this.save(g);
      this.db
        .prepare("UPDATE compute_reviews SET decision='withdrawn' WHERE subject=? AND decision='pending'")
        .run(g.id);
      return { kind: "grant", grant: this.visible(this.read(g.id)) };
    });
  }
}
