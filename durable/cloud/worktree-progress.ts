// Only observations belong here. A helper's counters, a repeated receipt and
// a status lookup can neither authorize a page nor extend the idle deadline.
import { z } from "zod";
import type { Sql } from "../native/types.ts";
import type { Permit, Publisher } from "../mcp/worktree.ts";
import { sha } from "./replica/store.ts";
import type { WorktreeResult } from "./worktree.ts";
import type { ReplicaProgress } from "./replica/progress.ts";

export const idleMs = 15 * 60_000;
// A request admitted before expiry may finish inside the helper's 90s
// request timeout. New requests still check the persisted deadline first.
export const inFlightMs = 90_000;

const count = z.int().min(0).max(262144);
const size = z
  .int()
  .min(0)
  .max(64 * 2 ** 30);
export const progress = z
  .strictObject({
    phase: z.enum([
      "preparing",
      "upload",
      "seal",
      "publish",
      "published",
      "download",
      "reconcile",
      "applied",
      "blocked",
    ]),
    completedFiles: count,
    completedBytes: size,
    totalFiles: count.nullable(),
    totalBytes: size.nullable(),
    resumedFiles: count,
    resumedBytes: size,
    bytesPerSecond: z.int().nonnegative().nullable(),
    etaSeconds: z.int().nonnegative().nullable(),
  })
  .refine(
    (v) =>
      v.resumedBytes <= v.completedBytes &&
      v.resumedFiles <= v.completedFiles &&
      (v.totalBytes == null || v.totalBytes >= v.completedBytes) &&
      (v.totalFiles == null || v.totalFiles >= v.completedFiles),
  );
type Progress = z.infer<typeof progress>;
type Phase = { phase: string; command?: object; transfer?: Progress | ReplicaProgress };
type Observation = { event: Phase; receipt?: string; active?: boolean };
type Context = { who: Permit; request: string; run: boolean };

function observe(action: unknown, reply: unknown, report?: Progress): Observation | undefined {
  if (!action) return;
  // Called only after the strict schema for this operation and the
  // repository have both accepted it. Persist no paths, script or content.
  const { kind } = action as { kind: string };
  const answer = reply as Record<string, unknown> | null;
  if (kind === "command") {
    const result = reply as WorktreeResult;
    if (result.kind === "execution") {
      const { id, state, revision, published, exitCode } = result.info;
      const active = ["queued", "starting", "running", "stopping", "publishing"].includes(state);
      return {
        event: {
          phase: result.copy?.phase ?? (active ? state : published != null ? "reconcile" : "blocked"),
          ...(result.copy && { transfer: result.copy }),
          command: { id, state, revision, published, exitCode },
        },
        active,
        receipt: active ? undefined : JSON.stringify(["exit", id, state, published, exitCode]),
      };
    }
    if (result.kind === "absent") return;
    return { event: { phase: result.kind === "waiting" ? "review" : result.kind } };
  }
  if (kind === "report") return report && { event: { phase: report.phase, transfer: report } };
  let receipt: string;
  let phase: string;
  switch (kind) {
    case "probePack":
      if (!answer?.pack) return;
      receipt = "pack:" + answer.pack;
      phase = "upload";
      break;
    case "stage":
    case "pack":
    case "part":
    case "reusePart":
    case "seal":
      receipt =
        (kind === "reusePart" ? "part" : kind) + ":" + (answer?.token ?? answer?.part ?? answer?.pack);
      phase = kind === "seal" ? "seal" : "upload";
      break;
    case "readFiles":
    case "readPack":
    case "manifest":
    case "browsePage":
      // Normalize key order. A different JSON spelling of the same read
      // cannot turn a repeated status check into a fresh receipt.
      receipt = sha(
        JSON.stringify(action, [
          "kind",
          "base",
          "revision",
          "revisionId",
          "cursor",
          "path",
          "requests",
          "id",
          "offset",
          "length",
        ]),
      );
      phase = kind.startsWith("read") ? "download" : "reconcile";
      break;
    case "publish":
      if (answer?.kind !== "published") return { event: { phase: "blocked" } };
      receipt = sha(JSON.stringify(answer.head));
      phase = "published";
      break;
    default:
      return;
  }
  return { event: { phase, ...(report ? { transfer: report } : {}) }, receipt };
}

function key(request: string, run: boolean, who: Publisher) {
  return sha(JSON.stringify([request, run, who.id, who.version]));
}

export function tracking(sql: Sql) {
  sql(`CREATE TABLE IF NOT EXISTS worktree_progress (
    id TEXT PRIMARY KEY, updated INTEGER NOT NULL, project TEXT NOT NULL, event TEXT NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS worktree_acks (
    id TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(id,receipt))`);

  function cleanup() {
    const before = Date.now() - 86400_000;
    sql("DELETE FROM worktree_acks WHERE id IN (SELECT id FROM worktree_progress WHERE updated<?)", before);
    sql("DELETE FROM worktree_progress WHERE updated<?", before);
  }
  function record(ctx: Context, project: string, action: unknown, value: unknown, report?: Progress) {
    const seen = observe(action, value, report);
    if (!seen) return;
    const { request, run, who } = ctx;
    const id = key(request, run, who);
    const { event, active, receipt } = seen;
    const now = Date.now();
    if (
      receipt &&
      !sql("INSERT OR IGNORE INTO worktree_acks VALUES(?,?) RETURNING id", id, sha(receipt)).length
    )
      return;
    if (active || receipt) {
      const table = run ? "worktree_runs" : "worktree_requests";
      sql(
        `UPDATE ${table} SET expires=max(expires,?) WHERE request=? AND owner=? AND version=?`,
        now + idleMs,
        request,
        who.id,
        who.version,
      );
    }
    const [old] = sql("SELECT event FROM worktree_progress WHERE id=?", id);
    const prior: Phase | undefined = old && JSON.parse(String(old.event));
    if (prior?.command && !event.command) event.command = prior.command;
    // A later receipt may carry a snapshot taken when an earlier page
    // was sent. Renew its own deadline without moving the display back.
    if (prior?.phase === event.phase && prior.transfer) {
      const prev = prior.transfer;
      const next = event.transfer;
      if (
        !next ||
        (event.phase === "upload" &&
          prev.phase === "upload" &&
          next.phase === "upload" &&
          prev.totalFiles === next.totalFiles &&
          prev.totalBytes === next.totalBytes &&
          (prev.completedBytes > next.completedBytes || prev.completedFiles > next.completedFiles))
      ) {
        event.transfer = prev;
      }
    }
    sql("INSERT OR REPLACE INTO worktree_progress VALUES(?,?,?,?)", id, now, project, JSON.stringify(event));
  }

  function read(who: Publisher, request: string) {
    const [auth] = sql(
      `SELECT expires, 1 AS run FROM worktree_runs WHERE request=? AND owner=? AND version=?
       UNION ALL SELECT expires, 0 AS run FROM worktree_requests WHERE request=? AND owner=? AND version=?
       ORDER BY run DESC LIMIT 1`,
      request,
      who.id,
      who.version,
      request,
      who.id,
      who.version,
    );
    if (!auth) throw Error("Forbidden");
    const run = auth.run === 1;
    const [row] = sql("SELECT * FROM worktree_progress WHERE id=?", key(request, run, who));
    const event: Phase = row ? JSON.parse(String(row.event)) : { phase: "preparing" };
    return {
      kind: "worktreeStatus",
      request,
      mode: run ? "run" : "publish",
      project: row?.project ?? null,
      expiresAt: Number(auth.expires),
      expired: Date.now() >= Number(auth.expires),
      updatedAt: row?.updated ?? null,
      ...event,
    };
  }
  // A local acknowledgement comes with the next request. Make it visible
  // before the next slow RPC, without touching the renewal clock.
  function receiving(ctx: Context, project: string, report: Progress) {
    if (["upload", "seal", "publish", "download"].includes(report.phase))
      record(ctx, project, { kind: "report" }, true, report);
  }
  return { cleanup, record, read, receiving };
}
