// The OAuth library needs text/JSON KV with TTL and prefix pagination.
// Keep that subset on the personal Dispatcher's existing SQLite store so
// authorization-code consumption and refresh see the latest write.
import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "../native/types.ts";
import type { ComputeAction, ComputeResult } from "../../protocol/thread/v2.ts";

type Put = { expiration?: number; expirationTtl?: number; metadata?: unknown };
type List = { prefix?: string; cursor?: string; limit?: number };
type Connect = Extract<ComputeAction, { kind: "connect" | "link" }>;
type Issue = Extract<ComputeAction, { kind: "issue" | "link" }>;
const now = () => Math.floor(Date.now() / 1000);
const forever = Number.MAX_SAFE_INTEGER;
export const week = 7 * 86400;
export const requestId = (handle: string) =>
  "mc-" + createHash("sha256").update(handle).digest("base64url").slice(0, 22);
export const linkCode = (handle: string) => {
  const digits = createHash("sha256")
    .update("link:" + handle)
    .digest("hex")
    .slice(0, 10)
    .toUpperCase();
  return digits.slice(0, 5) + "-" + digits.slice(5);
};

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
    sql(
      "CREATE TABLE IF NOT EXISTS mcp_codes (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, callback TEXT NOT NULL)",
    );
    sql(
      "CREATE TABLE IF NOT EXISTS mcp_linked_clients (grant_id TEXT PRIMARY KEY, client_key TEXT NOT NULL)",
    );
  }

  // Only a successful, authenticated personal code exchange can retain
  // a registration through inactivity. Anonymous clients still age out.
  retain(grant: string, clientId: string) {
    const key = "client:" + clientId;
    this.sql("INSERT OR IGNORE INTO mcp_linked_clients VALUES(?,?)", grant, key);
    this.sql("UPDATE mcp_oauth SET expires=? WHERE key=? AND expires>?", forever, key, now());
  }
  unlink(grant: string) {
    this.sql("DELETE FROM mcp_linked_clients WHERE grant_id=?", grant);
    this.sql(
      "DELETE FROM mcp_oauth WHERE key GLOB ? OR key GLOB ?",
      "grant:" + grant + ":*",
      "token:" + grant + ":*",
    );
    // Two installations of one public OAuth client may share its registration.
    this.sql(
      "UPDATE mcp_oauth SET expires=? WHERE key GLOB 'client:*' AND expires=? AND key NOT IN (SELECT client_key FROM mcp_linked_clients)",
      now() + week,
      forever,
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
    const group = key.split(":")[0];
    const retained =
      group === "client" &&
      this.sql("SELECT 1 FROM mcp_linked_clients WHERE client_key=? LIMIT 1", key).length;
    const expires = retained
      ? forever
      : (options.expiration ??
        (options.expirationTtl !== undefined
          ? time + options.expirationTtl
          : group === "grant"
            ? forever
            : time + 31 * 86400));
    this.sql("DELETE FROM mcp_oauth WHERE expires<=?", time);
    // Bound anonymous registrations and consent transactions separately.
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
    const keys = rows.slice(0, take).map((r) => ({
      name: String(r.key),
      expiration: Number(r.expires),
      metadata: JSON.parse(String(r.metadata)),
    }));
    return { keys, list_complete: rows.length <= take, cursor: keys.at(-1)?.name ?? "" };
  }

  // The displayed ID is correlation only. A paired device binds a fresh
  // grant. The browser must independently prove its original consent cookie.
  pending(handle: string, name: string, callback: string) {
    const id = requestId(handle);
    this.sql("DELETE FROM mcp_connections WHERE expires<=?", now());
    this.sql("DELETE FROM mcp_codes WHERE id NOT IN (SELECT id FROM mcp_connections)");
    this.sql("INSERT INTO mcp_codes VALUES(?,?,?,?)", id, linkCode(handle), name, callback);
    this.sql(
      "INSERT INTO mcp_connections(id,verifier,expires) VALUES(?,?,?)",
      id,
      randomBytes(32).toString("hex"),
      now() + 600,
    );
    return id;
  }
  lookup(input: string): ComputeResult {
    const digits = input.replace(/[- ]/, "").toUpperCase();
    const [row] = this.sql(
      "SELECT id,name,callback,expires FROM mcp_codes JOIN mcp_connections USING(id) WHERE code=? AND expires>? AND grant_id IS NULL",
      digits.slice(0, 5) + "-" + digits.slice(5),
      now(),
    );
    if (!row) throw Error("MCP connection unavailable");
    return {
      kind: "linkRequest",
      request: String(row.id),
      name: String(row.name),
      callback: String(row.callback),
      expiresAt: Number(row.expires) * 1000,
    };
  }
  find(id: string) {
    const row = this.sql(
      "SELECT verifier,grant_id FROM mcp_connections WHERE id=? AND expires>?",
      id,
      now(),
    )[0];
    return row && { verifier: String(row.verifier), grant: row.grant_id ? String(row.grant_id) : null };
  }
  async link(action: Connect, issue: (input: Issue, verifier?: string) => Promise<ComputeResult>) {
    const { request, name } = action;
    const row = this.find(request);
    if (!row) throw Error("MCP connection expired");
    const result =
      action.kind === "link"
        ? await issue(action, row.verifier)
        : await issue({
            kind: "issue",
            name,
            project: action.project,
            policy: action.policy,
            fingerprint: row.verifier,
          });
    if (
      result.kind !== "grant" ||
      !!result.grant.personal !== (action.kind === "link") ||
      result.grant.state !== "active" ||
      this.find(request)?.verifier !== row.verifier
    )
      throw Error("MCP connection unavailable");
    this.sql("UPDATE mcp_connections SET grant_id=? WHERE id=?", result.grant.id, request);
    return result;
  }
  finish(handle: string) {
    this.sql("DELETE FROM mcp_connections WHERE id=?", requestId(handle));
    this.sql("DELETE FROM mcp_codes WHERE id=?", requestId(handle));
  }
}
