// The Dispatcher admits one private worktree per link and helper identity.
// Upload and round-trip proofs use separate domains. Only the personal
// MCP link can choose a command. The local helper never gets an OAuth key.
import { z } from "zod";
import { leaseRequest, leases, type LeasePort, type UploadAck } from "./upload-lease.ts";
import type { CloudProject, CommandResult } from "../../protocol/thread/v2.ts";
import type { Sql } from "../native/types.ts";
import { publication, worktreeRun, type Publisher, type Permit } from "../mcp/worktree.ts";
import { importRequest, applyPage, importBase } from "./replica/import.ts";
import { applyPacked } from "./replica/packed.ts";
import { BadPage, binaryPage, transferBody, transferReply } from "./replica/wire.ts";
import { sha, same } from "./replica/store.ts";
import { projectId, type projects } from "./projects.ts";
import { transferPost, proof, syncRequest, filePage, type ProjectStore } from "./project-files.ts";
import { idleMs, inFlightMs, progress, tracking } from "./worktree-progress.ts";
import type { ReplicaProgress } from "./replica/progress.ts";

export const worktreeRoute = "/mcp/worktree";
const open = z.strictObject({ kind: z.literal("open"), project: projectId.nullable() });
const runPage = z.strictObject({ project: projectId, request: z.unknown(), progress: progress.optional() });
const report = z.strictObject({ kind: z.literal("report") });
const step = z
  .strictObject({
    kind: z.literal("command"),
    base: importBase,
    observe: z.boolean(),
    discard: z.literal(true).optional(),
  })
  .refine((s) => !s.discard || s.observe);
const transfer = z.strictObject({
  project: projectId,
  request: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("head") }),
    importRequest.options[0],
    proof,
    ...syncRequest.options,
  ]),
});
const headers = { "Cache-Control": "private, no-store" };
const refused = (status: number) => new Response(null, { status, headers });

export type WorktreeCommand = {
  who: Permit;
  computer: string;
  command: string;
  key: string;
  revision: number;
  observe: boolean;
  discard?: true;
};
export type WorktreeResult =
  (CommandResult & { copy?: ReplicaProgress }) | { kind: "absent" } | { kind: "discarded" };
type Port = {
  upload?: LeasePort;
  allowed(who: Permit): Promise<boolean>;
  initialize(project: CloudProject): Promise<void>;
  store(tree: string, who: Permit): ProjectStore;
  command(project: CloudProject, run: WorktreeCommand): Promise<WorktreeResult>;
};

export function worktrees(sql: Sql, registry: ReturnType<typeof projects>, port: Port) {
  sql(
    "CREATE TABLE IF NOT EXISTS worktree_requests (request TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL, label TEXT NOT NULL, expires INTEGER NOT NULL, base TEXT)",
  );
  // Retain a small tombstone across expiry. A renewal cannot change the
  // command, link or input revision, even after losing the launch reply.
  sql(
    "CREATE TABLE IF NOT EXISTS worktree_runs (request TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL, label TEXT NOT NULL, expires INTEGER NOT NULL, digest TEXT NOT NULL, computer TEXT NOT NULL, script TEXT, pin TEXT)",
  );
  const tracker = tracking(sql);
  const direct = port.upload && leases(sql, port.upload);
  // Only an internal Tree receipt can renew a direct transfer. No client
  // report or lease request has access to this method.
  function acknowledge({ lease, kind, value, progress }: UploadAck) {
    const { owner: id, version, run, request, project, expires, grantExpires } = lease;
    const now = Date.now();
    if (!direct || direct.revoked(id) || grantExpires <= now || expires + inFlightMs <= now) return false;
    const table = run ? "worktree_runs" : "worktree_requests";
    const [row] = sql(
      `SELECT expires FROM ${table} WHERE request=? AND owner=? AND version=?`,
      request,
      id,
      version,
    );
    if (!row || Number(row.expires) < expires) return false;
    tracker.record(
      { request, run, who: { id, version, expiresAt: expires } },
      project,
      { kind },
      value,
      progress,
    );
    return true;
  }
  async function status(who: Publisher, request: string) {
    if (!(await port.allowed({ ...who, expiresAt: Date.now() + idleMs }))) throw Error("Forbidden");
    return tracker.read(who, request);
  }
  async function authorize(who: Publisher, raw: unknown) {
    const input = z.union([worktreeRun, publication]).parse(raw);
    const { request, name } = input;
    const expiresAt = Date.now() + idleMs;
    if (!(await port.allowed({ ...who, expiresAt }))) throw Error("Forbidden");
    tracker.cleanup();
    sql("DELETE FROM worktree_requests WHERE expires<=?", Date.now() - 86_400_000);
    sql(
      "UPDATE worktree_runs SET script=NULL WHERE expires<=? AND script IS NOT NULL",
      Date.now() - inFlightMs,
    );
    if ("command" in input) {
      const { command, computer } = input;
      const digest = sha(JSON.stringify([computer, command]));
      const [row] = sql("SELECT * FROM worktree_runs WHERE request=?", request);
      if (row) {
        if (row.owner !== who.id || row.version !== who.version || row.digest !== digest)
          throw Error("Forbidden");
        sql(
          "UPDATE worktree_runs SET expires=max(expires,?), script=? WHERE request=?",
          expiresAt,
          command,
          request,
        );
      } else {
        sql(
          "INSERT INTO worktree_runs VALUES(?,?,?,?,?,?,?,?,NULL)",
          request,
          who.id,
          who.version,
          name ?? "Worktree",
          expiresAt,
          digest,
          computer,
          command,
        );
      }
      return {
        kind: "authorized",
        request,
        computer,
        expiresAt,
        next: `Run \`weave projects run . --request ${request}\` at the original checkout root. It runs this command once and brings published changes back. Resume the same request after interruption. Never submit a second command via weave_exec.`,
      };
    }
    const [prior] = sql("SELECT * FROM worktree_requests WHERE request=?", request);
    if (prior) {
      if (prior.owner !== who.id || prior.version !== who.version) throw Error("Forbidden");
      sql("UPDATE worktree_requests SET expires=max(expires,?) WHERE request=?", expiresAt, request);
    } else {
      sql(
        "INSERT INTO worktree_requests(request,owner,version,label,expires) VALUES(?,?,?,?,?)",
        request,
        who.id,
        who.version,
        name ?? "Worktree",
        expiresAt,
      );
    }
    return {
      kind: "authorized",
      request,
      expiresAt,
      next:
        "Run `weave projects publish . --request " +
        request +
        "` in the original checkout. Use the returned tree and revision in weave_exec. For an interrupted upload, reuse this request.",
    };
  }

  async function handle(req: Request) {
    const run = !!transferPost(req, "WeaveRun");
    if (!run && !transferPost(req, "WeaveWorktree")) return refused(404);
    const auth = req.headers.get("Authorization")!.slice(run ? "WeaveRun ".length : "WeaveWorktree ".length);
    if (!/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(auth)) return refused(403);
    const request = sha((run ? "run " : "") + new URL(req.url).origin + " " + auth);
    const [row] = sql(
      run
        ? "SELECT * FROM worktree_runs WHERE request=? AND expires>?"
        : "SELECT * FROM worktree_requests WHERE request=? AND expires>?",
      request,
      Date.now(),
    );
    if (!row) return refused(403);
    const who: Permit = {
      id: String(row.owner),
      version: Number(row.version),
      expiresAt: Number(row.expires),
    };
    // A fresh nonce authorizes each capture. The stable half stays out of
    // tool results, project names, database records and request URLs.
    const identity = sha(who.id + " " + auth.slice(0, 64));
    try {
      const body = await req.arrayBuffer();
      if (body.byteLength !== Number(req.headers.get("Content-Length"))) return refused(400);
      if (direct?.revoked(who.id) || !(await port.allowed(who))) return refused(403);
      const input = transferBody(req, new Uint8Array(body));
      const opening = open.safeParse(input);
      const page = opening.success ? null : runPage.parse(input);
      // Only an admitted operation gets time to finish. The grant/version
      // checks still run before commit and reply. Persist an extension only
      // for an actual new transfer receipt or an accepted, active job.
      const lease = page && leaseRequest.safeParse(page.request);
      if (page && !lease?.success) who.expiresAt = Math.max(who.expiresAt, Date.now() + inFlightMs);
      const expected = page?.project ?? opening.data?.project;
      const project = await registry.worktree(
        identity,
        String(row.label),
        expected === null,
        port.initialize,
      );
      if (!project || (expected !== null && project.id !== expected)) return refused(403);
      const store = port.store(project.id, who);
      if (expected === null && !(await port.allowed(who))) return refused(403);
      const ctx = { who, request, run };
      if (page?.progress) {
        const action = (page.request as { kind?: unknown } | null)?.kind;
        if (
          typeof action === "string" &&
          ["pack", "stage", "seal", "publish", "part", "reusePart", "readPack", "readFiles"].includes(action)
        )
          tracker.receiving(ctx, project.id, page.progress);
      }
      let value: unknown;
      if (!page) {
        const base = await store.current();
        if (!run)
          sql(
            "UPDATE worktree_requests SET base=? WHERE request=? AND base IS NULL",
            base.revisionId,
            request,
          );
        // Only the negotiated binary protocol piggybacks a manifest.
        // Keep the original JSON reply shape for all other clients.
        // Revision 1 alone never proves emptiness on an interrupted open.
        const first =
          direct &&
          store.stagePack &&
          req.headers.get("Accept") === binaryPage &&
          expected === null &&
          base.revision === 1
            ? await store.manifest({ base, cursor: null, limit: 1 })
            : undefined;
        const empty = first?.files.length === 0 && first.next === null;
        value = {
          project: project.id,
          base,
          ...(run ? { computer: row.computer } : {}),
          ...(empty && { empty: true }),
        };
      } else if (lease?.success) {
        const { base, operation } = lease.data;
        if (
          !direct ||
          !store.stagePack ||
          (!run && (row.base !== base.revisionId || operation !== "sync-" + request))
        )
          return refused(403);
        if (!same(await store.current(), base)) return refused(409);
        const result = await direct.issue(new URL(req.url).origin, ctx, project.id, lease.data);
        return result ? transferReply(req, result) : refused(403);
      } else if (report.safeParse(page.request).success) {
        if (!page.progress) return refused(400);
        value = true;
      } else if (run) {
        if ((page.request as { kind?: unknown } | null)?.kind === "command") {
          const { base, observe, discard } = step.parse(page.request);
          const pin = JSON.stringify(base);
          if (row.pin === null && !observe) {
            if (!same(await store.current(), base)) return refused(409);
            sql("UPDATE worktree_runs SET pin=? WHERE request=? AND pin IS NULL", pin, request);
          }
          const [current] = sql("SELECT pin FROM worktree_runs WHERE request=?", request);
          if (!current?.pin && observe && !discard) return transferReply(req, { kind: "absent" });
          if ((!discard && current?.pin !== pin) || typeof row.script !== "string") return refused(409);
          value = await port.command(project, {
            who,
            computer: String(row.computer),
            command: row.script,
            revision: base.revision,
            key: "worktree-" + sha("command " + auth),
            observe,
            ...(discard ? { discard } : {}),
          });
        } else {
          value = await filePage(store, page.request, true);
        }
      } else {
        const action = transfer.parse({ project: page.project, request: page.request }).request;
        if (!row.base || ("operation" in action && action.operation !== "sync-" + request))
          return refused(403);
        // After a lost acknowledgement the caller can prove the old
        // publication even if a newer head exists when it reauthorizes.
        if (action.kind === "proof") {
          const { base, operation, token } = action;
          value = await store.proof({ base, operation, token });
        } else if (action.kind === "head") {
          value = await store.current();
        } else {
          if (row.base !== action.base.revisionId) return refused(409);
          value =
            action.kind === "pack" || action.kind === "probePack" || action.kind === "seal"
              ? await applyPacked(store, action)
              : await applyPage(store, action);
        }
      }
      if (!(await port.allowed(who)) || direct?.revoked(who.id)) return refused(403);
      if (page) tracker.record(ctx, project.id, page.request, value, page.progress);
      return transferReply(
        req,
        value,
        page?.request,
        page
          ? undefined
          : {
              progress: true,
              packed: !!store.stagePack,
              reuse: !!store.stagePack,
              ...(direct && store.stagePack && { upload: 1 }),
            },
      );
    } catch (e) {
      return refused(e instanceof z.ZodError || e instanceof BadPage || e instanceof SyntaxError ? 400 : 503);
    }
  }
  return { authorize, status, handle, acknowledge, unlink: direct?.unlink };
}
