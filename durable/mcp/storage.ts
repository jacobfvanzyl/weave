// The OAuth library needs text/JSON KV with TTL and prefix pagination.
// Keep that subset on the personal Dispatcher's existing SQLite store so
// authorization-code consumption and refresh see the latest write.
import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "../native/types.ts";
import type { ComputeAction, ComputeResult } from "../../protocol/thread/v2.ts";

type Put = { expiration?: number; expirationTtl?: number; metadata?: unknown };
type List = { prefix?: string; cursor?: string; limit?: number };
type Issue = Extract<ComputeAction, { kind: "issue" }>;
export type Connect = Extract<ComputeAction, { kind: "connect" }>;
const now = () => Math.floor(Date.now() / 1000);
export const requestId = (handle: string) =>
  "mc-" + createHash("sha256").update(handle).digest("base64url").slice(0, 22);

export class OAuthStore {
  private sql: Sql;
  constructor(sql: Sql) {
    this.sql = sql;
    sql(
      "CREATE TABLE IF NOT EXISTS mcp_oauth (key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT, expires INTEGER NOT NULL)",
    );
    sql("CREATE INDEX IF NOT EXISTS mcp_expiry ON mcp_oauth(expires)");
    sql(
      "CREATE TABLE IF NOT EXISTS mcp_connections (id TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL, grant_id TEXT)",
    );
  }

  async get(key: string, options?: { type?: string } | string) {
    const row = this.sql("SELECT value FROM mcp_oauth WHERE key=? AND expires>?", key, now())[0];
    if (!row) return null;
    const type = typeof options === "string" ? options : options?.type;
    if (type && type !== "text" && type !== "json") throw Error("Unexpected OAuth storage type");
    return type === "json" ? JSON.parse(String(row.value)) : String(row.value);
  }
  async put(key: string, value: string, options: Put = {}) {
    if (typeof value !== "string" || value.length > 65536 || key.length > 2048)
      throw Error("OAuth record too large");
    const time = now();
    const expires = options.expiration ?? time + (options.expirationTtl ?? 31 * 86400);
    this.sql("DELETE FROM mcp_oauth WHERE expires<=?", time);
    // Bound anonymous registrations and consent transactions separately.
    const group = key.split(":")[0];
    if (group === "client" || group === "transaction") {
      const count = this.sql(
        "SELECT count(*) AS n FROM mcp_oauth WHERE key GLOB ? AND key<>?",
        group + ":*",
        key,
      )[0];
      if (Number(count.n) >= 256) throw Error("Too many authorization requests");
    }
    this.sql(
      "INSERT INTO mcp_oauth VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,metadata=excluded.metadata,expires=excluded.expires",
      key,
      value,
      JSON.stringify(options.metadata ?? null),
      expires,
    );
  }
  async delete(key: string) {
    this.sql("DELETE FROM mcp_oauth WHERE key=?", key);
  }
  async list({ prefix = "", cursor = "", limit = 1000 }: List = {}) {
    const take = Math.min(256, limit);
    const rows = this.sql(
      "SELECT key,expires,metadata FROM mcp_oauth WHERE key>? AND substr(key,1,length(?))=? AND expires>? ORDER BY key LIMIT ?",
      cursor,
      prefix,
      prefix,
      now(),
      take + 1,
    );
    const keys = rows
      .slice(0, take)
      .map((r) => ({
        name: String(r.key),
        expiration: Number(r.expires),
        metadata: JSON.parse(String(r.metadata)),
      }));
    return { keys, list_complete: rows.length <= take, cursor: keys.at(-1)?.name ?? "" };
  }

  // The displayed ID is correlation only. A paired device binds a fresh
  // grant. The browser must independently prove its original consent cookie.
  pending(handle: string) {
    const id = requestId(handle);
    this.sql("DELETE FROM mcp_connections WHERE expires<=?", now());
    this.sql(
      "INSERT INTO mcp_connections(id,verifier,expires) VALUES(?,?,?)",
      id,
      randomBytes(32).toString("hex"),
      now() + 600,
    );
    return id;
  }
  find(id: string) {
    const row = this.sql(
      "SELECT verifier,grant_id FROM mcp_connections WHERE id=? AND expires>?",
      id,
      now(),
    )[0];
    return row && { verifier: String(row.verifier), grant: row.grant_id ? String(row.grant_id) : null };
  }
  async link(action: Connect, issue: (input: Issue) => Promise<ComputeResult>) {
    const { request, name, project, policy } = action;
    const row = this.find(request);
    if (!row) throw Error("MCP connection expired");
    const result = await issue({ kind: "issue", name, project, policy, fingerprint: row.verifier });
    if (
      result.kind !== "grant" ||
      result.grant.state !== "active" ||
      this.find(request)?.verifier !== row.verifier
    )
      throw Error("MCP connection unavailable");
    this.sql("UPDATE mcp_connections SET grant_id=? WHERE id=?", result.grant.id, request);
    return result;
  }
  finish(handle: string) {
    this.sql("DELETE FROM mcp_connections WHERE id=?", requestId(handle));
  }
}
