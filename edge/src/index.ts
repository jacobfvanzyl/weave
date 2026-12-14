import { DurableObject } from "cloudflare:workers";
import { decode, read, recipient, seal, utf8 } from "./receipt";

const lifetime = 72 * 3600_000;
const routePattern = /^[a-f0-9]{40}$/;
const response = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(request, _env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const local = url.protocol === "http:" && url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !local) return response(400);
    if (url.search || request.headers.has("content-encoding")) return response(400);
    if (url.pathname === "/v1/collect") {
      if (
        request.method !== "GET" ||
        request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
        request.headers.has("origin")
      )
        return response(400);
    } else if (/^\/hooks\/[a-f0-9]{40}$/.test(url.pathname)) {
      if (request.method !== "POST") return response(405);
    } else return response(404);
    try {
      // One deployment belongs to one Dispatcher. A sender can never allocate objects.
      return await ctx.exports.Mailbox.getByName("dispatcher").fetch(request);
    } catch {
      return response(503);
    }
  },
} satisfies ExportedHandler<Env>;

type Owner = { signing: string; recipient: string; revoked: number };
type Session = { nonce: string; deadline: number } | { session: string; sent: string[]; notified?: boolean };
type Route = { route: string; version: string };
type Ack = { id: string; result: "accepted" | "rejected" | "retry" };
type Auth = { signing: string; recipient: string; signature: string; proof?: string };

export class Mailbox extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private receiving = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner (
        id INTEGER PRIMARY KEY CHECK(id = 1), signing TEXT, recipient TEXT, revoked INTEGER, session TEXT
      );
      CREATE TABLE IF NOT EXISTS consumed (digest TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS routes (route TEXT PRIMARY KEY, version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS queue (
        id TEXT PRIMARY KEY, received INTEGER NOT NULL, ready INTEGER NOT NULL, bytes INTEGER NOT NULL, envelope TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS expiry ON queue(received);
      CREATE INDEX IF NOT EXISTS pending ON queue(ready);
      CREATE TABLE IF NOT EXISTS totals (
        id INTEGER PRIMARY KEY, expired INTEGER DEFAULT 0, rejected INTEGER DEFAULT 0,
        retries INTEGER DEFAULT 0, overloaded INTEGER DEFAULT 0,
        pending INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0
      );
      INSERT OR IGNORE INTO totals(id) VALUES (1);
      CREATE TRIGGER IF NOT EXISTS enqueued AFTER INSERT ON queue BEGIN
        UPDATE totals SET pending=pending+1, bytes=bytes+NEW.bytes;
      END;
      CREATE TRIGGER IF NOT EXISTS dequeued AFTER DELETE ON queue BEGIN
        UPDATE totals SET pending=pending-1, bytes=bytes-OLD.bytes;
      END;
      CREATE TABLE IF NOT EXISTS limits (bucket TEXT PRIMARY KEY, minute INTEGER, count INTEGER);
    `);
  }

  private owner() {
    return this.sql.exec<Owner & { session: string }>("SELECT * FROM owner").toArray()[0];
  }

  // Only existing routes get a bucket. Rotation removes the old buckets.
  private permit(bucket: string, max: number) {
    const minute = Math.floor(Date.now() / 60_000);
    const n = this.sql
      .exec<{ count: number }>(
        `INSERT INTO limits VALUES (?,?,1) ON CONFLICT(bucket) DO UPDATE
         SET minute=excluded.minute, count=CASE WHEN minute=excluded.minute THEN count+1 ELSE 1 END
         RETURNING count`,
        bucket,
        minute,
      )
      .one().count;
    return n <= max;
  }

  private overloaded() {
    this.sql.exec("UPDATE totals SET overloaded=overloaded+1");
    return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  }

  private expire(now: number) {
    // rowsWritten includes the trigger updating the queue totals.
    const deleted = this.sql.exec("DELETE FROM queue WHERE received<=? RETURNING id", now - lifetime);
    const count = deleted.toArray().length;
    if (count) this.sql.exec("UPDATE totals SET expired=expired+?", count);
  }

  private stats() {
    return this.sql
      .exec(
        `SELECT expired,rejected,retries,overloaded,pending,bytes,
                (SELECT min(received) FROM queue) oldest FROM totals`,
      )
      .one();
  }

  async alarm() {
    const now = Date.now();
    this.expire(now);
    const { oldest } = this.stats();
    let next = typeof oldest === "number" ? oldest + lifetime : Infinity;
    for (const peer of this.ctx.getWebSockets()) {
      const state = peer.deserializeAttachment() as Session;
      if ("nonce" in state) {
        if (state.deadline <= now) peer.close(1008, "authentication expired");
        else next = Math.min(next, state.deadline);
      }
    }
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
  }

  private route(name: string) {
    return this.sql.exec<{ version: string }>("SELECT version FROM routes WHERE route=?", name).toArray()[0]
      ?.version;
  }

  async fetch(req: Request) {
    const path = new URL(req.url).pathname;
    if (path === "/v1/collect") {
      if (!this.permit("collect", 30) || this.ctx.getWebSockets().length >= 16) return this.overloaded();
      const alarm = await this.ctx.storage.getAlarm();
      const deadline = Date.now() + 15_000;
      if (alarm === null || alarm > deadline) await this.ctx.storage.setAlarm(deadline);
      const pair = new WebSocketPair();
      const ws = pair[1];
      const nonce = crypto.randomUUID();
      this.ctx.acceptWebSocket(ws);
      ws.serializeAttachment({ nonce, deadline });
      ws.send(JSON.stringify({ type: "challenge", nonce }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const route = path.slice(7);
    const version = this.route(route);
    const owner = this.owner();
    if (!version || !owner || owner.revoked) return response(404);
    if (!this.permit("all", 600) || !this.permit(route, 120)) return this.overloaded();
    // Bound the transient memory for streaming and encrypting POSTs separately
    // from the durable queue. Keep capacity for collection during a burst.
    if (this.receiving >= 16) return this.overloaded();
    this.receiving++;
    try {
      return await this.enqueue(req, route, version, owner);
    } finally {
      this.receiving--;
    }
  }

  private async enqueue(req: Request, route: string, version: string, owner: Owner) {
    const received = Date.now();
    const plain = await read(req);
    if (typeof plain === "number") return response(plain);
    const envelope = await seal(owner.recipient, route, version, received, plain);
    const serialized = JSON.stringify(envelope);
    // Check the generation again after all external work. No await between
    // checking quotas, inserting the receipt and scheduling its expiry.
    const alarm = await this.ctx.storage.getAlarm();
    if (this.route(route) !== version || this.owner()?.recipient !== owner.recipient) return response(410);
    if (Date.now() - received > 60_000) return response(408);
    this.expire(Date.now());
    const stats = this.stats();
    if (Number(stats.pending) >= 4096 || Number(stats.bytes) + serialized.length > 64 * 1024 * 1024)
      return this.overloaded();
    this.sql.exec(
      "INSERT INTO queue VALUES (?,?,?,?,?)",
      envelope.id,
      received,
      received,
      serialized.length,
      serialized,
    );
    if (alarm === null || alarm > received + lifetime) await this.ctx.storage.setAlarm(received + lifetime);
    await this.ctx.storage.sync();
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as Session;
      if ("session" in state && !state.notified && state.session === this.owner()?.session) {
        try {
          ws.send('{"type":"available"}');
          ws.serializeAttachment({ ...state, notified: true });
        } catch {
          /* redrain on reconnect */
        }
      }
    }
    return response(202);
  }

  private async authenticate(ws: WebSocket, nonce: string, auth: Auth) {
    const { signing, recipient: key } = auth;
    const message = utf8(["weave-edge-v1", nonce, signing, key].join("\n"));
    const verifier = await crypto.subtle.importKey(
      "raw",
      decode(signing),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    if (
      !(await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        verifier,
        decode(auth.signature),
        message,
      ))
    )
      throw Error();
    await recipient(key);
    let digest: string | undefined;
    if (auth.proof && this.env.ENROLLMENT?.length >= 32) {
      const token = utf8(this.env.ENROLLMENT);
      const hmac = await crypto.subtle.importKey("raw", token, { name: "HMAC", hash: "SHA-256" }, false, [
        "verify",
      ]);
      if (await crypto.subtle.verify("HMAC", hmac, decode(auth.proof), message))
        digest = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", token))));
    }
    const pending = ws.deserializeAttachment() as Session;
    if (!("nonce" in pending) || pending.deadline <= Date.now() || ws.readyState !== WebSocket.OPEN)
      throw Error();
    const owner = this.owner();
    if (owner && owner.signing === signing && owner.recipient === key) {
      if (owner.revoked) {
        ws.send('{"type":"revoked"}');
        ws.close(1000);
        return;
      }
    } else {
      if (
        (owner && !owner.revoked) ||
        !digest ||
        this.sql.exec("SELECT 1 FROM consumed WHERE digest=?", digest).toArray().length
      )
        throw Error();
      this.sql.exec("INSERT INTO consumed VALUES (?)", digest);
      this.sql.exec("INSERT OR REPLACE INTO owner VALUES (1,?,?,0,'')", signing, key);
    }
    const session = crypto.randomUUID();
    this.sql.exec("UPDATE owner SET session=?", session);
    ws.serializeAttachment({ session, sent: [] });
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws && peer.deserializeAttachment()?.session) peer.close(1000, "replaced");
    }
    ws.send('{"type":"ready"}');
  }

  private pull(ws: WebSocket, state: { session: string; sent: string[] }, routes: Route[], acks: Ack[]) {
    if (
      !Array.isArray(routes) ||
      routes.length > 256 ||
      !Array.isArray(acks) ||
      acks.length !== state.sent.length
    )
      throw Error();
    const active = new Map<string, string>();
    for (const { route, version } of routes) {
      if (!routePattern.test(route) || !/^[a-f0-9]{20}$/.test(version) || active.has(route)) throw Error();
      active.set(route, version);
    }
    for (const [i, ack] of acks.entries()) {
      if (ack.id !== state.sent[i] || !["accepted", "rejected", "retry"].includes(ack.result)) throw Error();
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const { route, version } of this.sql.exec<Route>("SELECT * FROM routes").toArray()) {
        if (active.get(route) === version) active.delete(route);
        else {
          this.sql.exec("DELETE FROM routes WHERE route=?", route);
          this.sql.exec("DELETE FROM limits WHERE bucket=?", route);
        }
      }
      for (const [route, version] of active) this.sql.exec("INSERT INTO routes VALUES (?,?)", route, version);
      for (const ack of acks) {
        if (ack.result === "retry") {
          this.sql.exec("UPDATE queue SET ready=? WHERE id=?", now + 30_000, ack.id);
          this.sql.exec("UPDATE totals SET retries=retries+1");
        } else {
          this.sql.exec("DELETE FROM queue WHERE id=?", ack.id);
          if (ack.result === "rejected") this.sql.exec("UPDATE totals SET rejected=rejected+1");
        }
      }
      this.expire(now);
    });
    const items = this.sql
      .exec<{ envelope: string }>(
        "SELECT envelope FROM queue WHERE ready<=? ORDER BY ready,rowid LIMIT 8",
        now,
      )
      .toArray()
      .map((r) => JSON.parse(r.envelope));
    ws.serializeAttachment({ session: state.session, sent: items.map((r) => r.id) });
    ws.send(JSON.stringify({ type: "batch", items, stats: this.stats() }));
  }

  webSocketClose(ws: WebSocket, code: number) {
    // Hibernatable sockets need a reply to a peer's close frame. A dropped
    // transport (1006) has no frame, and 1005 means the peer omitted a code.
    if (code === 1006 || ws.readyState === WebSocket.CLOSED) return;
    if (code === 1005) ws.close();
    else ws.close(code);
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    try {
      const state = ws.deserializeAttachment() as Session;
      if (typeof data !== "string" || data.length > 32_768) throw Error();
      const msg = JSON.parse(data);
      if ("nonce" in state) {
        if (!state.nonce || msg.type !== "auth" || state.deadline <= Date.now() || data.length > 2048)
          throw Error();
        // Consume the nonce before the first await, even for a pipelined replay.
        ws.serializeAttachment({ nonce: "", deadline: state.deadline });
        await this.authenticate(ws, state.nonce, msg);
        return;
      }
      const owner = this.owner();
      if (!owner || owner.revoked || owner.session !== state.session) throw Error();
      if (msg.type === "revoke") {
        this.sql.exec("UPDATE owner SET revoked=1,session=''");
        this.sql.exec("DELETE FROM routes; DELETE FROM queue; DELETE FROM limits WHERE length(bucket)=40");
        this.sql.exec("UPDATE totals SET expired=0,rejected=0,retries=0,overloaded=0");
        ws.send('{"type":"revoked"}');
        ws.close(1000);
      } else if (msg.type === "pull") this.pull(ws, state, msg.routes, msg.acks);
      else throw Error();
    } catch {
      ws.close(1008, "invalid collection request");
    }
  }
}
