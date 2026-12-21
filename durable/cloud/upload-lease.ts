// A lease is a short-lived routing capability for immutable staging only.
// The helper still supplies its private request proof. The edge authenticates
// the destination before a body or a caller-selected name can reach a Tree.
import { Buffer } from "node:buffer";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Permit } from "../mcp/worktree.ts";
import type { Sql } from "../native/types.ts";
import { importBase } from "./replica/import.ts";
import { hash, sha } from "./replica/store.ts";
import { projectId } from "./projects.ts";
import { inFlightMs, progress } from "./worktree-progress.ts";

const lifetime = 120_000;
export const uploadType = "application/vnd.weave.upload-v1";
export const uploadHeader = "Weave-Upload";
export const leaseRequest = z.strictObject({
  kind: z.literal("lease"),
  base: importBase,
  operation: z.string().regex(/^sync-[a-f0-9]{64}$/),
});
const scope = leaseRequest.extend({
  project: projectId,
  request: hash,
  run: z.boolean(),
  owner: z.string().min(1).max(128),
  version: z.int().positive(),
  expires: z.int().positive(),
  grantExpires: z.int().positive(),
});
export type Lease = z.infer<typeof scope>;
export type UploadAck = {
  lease: Lease;
  kind: "part" | "stage" | "pack";
  value: { part: string } | { token: string } | { pack: string };
  progress?: z.infer<typeof progress>;
};

function signature(secret: string, origin: string, data: string) {
  const key = Buffer.from(secret, "base64url");
  if (key.length !== 32) throw Error("Unavailable");
  const derived = hkdfSync("sha256", key, origin, "weave/worktree/stage/v1", 32);
  return createHmac("sha256", derived).update(data).digest();
}

export function verifyLease(req: Request, secret: string): Lease | null {
  const raw = req.headers.get(uploadHeader);
  const origin = new URL(req.url).origin;
  if (!raw || raw.length > 2048 || !/^[\w-]+\.[\da-f]{64}$/.test(raw)) return null;
  const [data, tag] = raw.split(".");
  if (!timingSafeEqual(Buffer.from(tag, "hex"), signature(secret, origin, data))) return null;
  const lease = scope.parse(JSON.parse(Buffer.from(data, "base64url").toString()));
  if (lease.expires <= Date.now() || lease.expires > lease.grantExpires) return null;
  const auth = req.headers.get("Authorization") ?? "";
  const prefix = lease.run ? "WeaveRun " : "WeaveWorktree ";
  const proof = auth.slice(prefix.length);
  if (!auth.startsWith(prefix) || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(proof)) return null;
  return lease.request === sha((lease.run ? "run " : "") + origin + " " + proof) ? lease : null;
}

export type LeasePort = {
  secret: string;
  deadline(who: Permit): Promise<number | null>;
  fence(project: string, owner: string, through: number): Promise<void>;
};

export function leases(sql: Sql, port: LeasePort) {
  sql(
    "CREATE TABLE IF NOT EXISTS upload_destinations (owner TEXT, project TEXT, expires INTEGER, PRIMARY KEY(owner,project))",
  );
  sql("CREATE TABLE IF NOT EXISTS upload_unlinked (owner TEXT PRIMARY KEY)");
  const revoked = (owner: string) => sql("SELECT 1 FROM upload_unlinked WHERE owner=?", owner).length > 0;

  async function issue(
    origin: string,
    ctx: { who: Permit; request: string; run: boolean },
    project: string,
    action: z.infer<typeof leaseRequest>,
  ) {
    const { who, request, run } = ctx;
    const grantExpires = await port.deadline(who);
    const now = Date.now();
    if (!grantExpires || revoked(who.id)) return null;
    const expires = Math.min(grantExpires, who.expiresAt, now + lifetime);
    if (expires <= now) return null;
    const lease = scope.parse({
      ...action,
      request,
      run,
      project,
      owner: who.id,
      version: who.version,
      expires,
      grantExpires,
    });
    const data = Buffer.from(JSON.stringify(lease)).toString("base64url");
    // No await between the revocation check and registration. An unlink
    // either sees this destination or prevents issuance altogether.
    sql("DELETE FROM upload_destinations WHERE expires<=?", now);
    sql(
      "INSERT INTO upload_destinations VALUES(?,?,?) ON CONFLICT(owner,project) DO UPDATE SET expires=max(expires,excluded.expires)",
      who.id,
      project,
      expires + inFlightMs,
    );
    return {
      ticket: data + "." + signature(port.secret, origin, data).toString("hex"),
      validMs: expires - now,
    };
  }

  // Only personal grants can stage and they cannot be narrowed. Fence
  // receipt delivery synchronously before starting the owner's revoke RPC.
  // Keep the destinations for an identical retry if a Tree is unavailable.
  async function unlink(owner: string) {
    sql("INSERT OR IGNORE INTO upload_unlinked VALUES(?)", owner);
    const live = sql(
      "SELECT project,expires FROM upload_destinations WHERE owner=? AND expires>?",
      owner,
      Date.now(),
    );
    await Promise.all(live.map((r) => port.fence(String(r.project), owner, Number(r.expires))));
    sql("DELETE FROM upload_destinations WHERE owner=?", owner);
  }
  return { issue, unlink, revoked };
}
