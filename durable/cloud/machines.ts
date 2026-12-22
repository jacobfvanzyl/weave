// Separate from device pairing. The Computer can answer a request on its
// outbound connection. It cannot submit requests, read grants or pair devices.
import { Buffer } from "node:buffer";
import { decode, signature } from "./devices.ts";
import type { ComputerRegistration, RegisteredComputer } from "../../protocol/thread/v2.ts";
import { registration } from "../../compute/processes/grants/ledger.ts";

const algorithm = { name: "ECDSA", namedCurve: "P-256" };
function publicKey(point: string) {
  const x = point.slice(0, 43),
    y = point.slice(43);
  if (decode(x).length !== 32 || decode(y).length !== 32) throw Error("Invalid public key");
  return crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y }, algorithm, false, ["verify"]);
}
type Pending = { socket: WebSocket; end: (reply?: Record<string, unknown>) => void };
type Stored = {
  id: string;
  registration: string;
  registered: number;
  connected: number | null;
  revoked: number;
  generation: string | null;
};
const maxFrame = 8 << 20;

export class Computers {
  private readonly ctx: DurableObjectState;
  private readonly origin: string;
  private readonly pending = new Map<string, Pending>();
  constructor(ctx: DurableObjectState, origin: string) {
    this.ctx = ctx;
    this.origin = origin;
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS permanent (id TEXT PRIMARY KEY, point TEXT UNIQUE NOT NULL, registration TEXT NOT NULL, registered INTEGER NOT NULL, connected INTEGER, revoked INTEGER NOT NULL, generation TEXT);" +
        "CREATE TABLE IF NOT EXISTS machine_nonces (nonce TEXT PRIMARY KEY, until INTEGER NOT NULL)",
    );
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("weave-ping", "weave-pong"));
  }
  private stored(id: string) {
    return this.ctx.storage.sql.exec<Stored>("SELECT * FROM permanent WHERE id=?", id).toArray()[0];
  }
  private socket(row?: Stored) {
    if (!row || row.revoked || !row.generation) return;
    return this.ctx
      .getWebSockets(row.id)
      .find(
        (s) => s.readyState === WebSocket.OPEN && s.deserializeAttachment()?.generation === row.generation,
      );
  }
  online(id: string) {
    return !!this.socket(this.stored(id));
  }
  directories(id: string) {
    return this.socket(this.stored(id))?.deserializeAttachment()?.directories === true;
  }
  enabled(id: string) {
    return this.stored(id)?.revoked === 0;
  }

  list(): RegisteredComputer[] {
    return this.ctx.storage.sql
      .exec<Stored>("SELECT * FROM permanent ORDER BY id")
      .toArray()
      .map((row) => ({
        registration: registration.parse(JSON.parse(row.registration)),
        registeredAt: row.registered,
        lastConnected: row.connected,
        online: !!this.socket(row),
        revoked: !!row.revoked,
      }));
  }

  active() {
    return this.list().filter((r) => !r.revoked);
  }

  async register(raw: ComputerRegistration) {
    const info = registration.parse(raw);
    if (info.id === "local") throw Error("Reserved Computer ID");
    if (info.origin !== this.origin || !["bash", "python3"].every((tool) => info.tools.includes(tool)))
      throw Error("Different installation or missing tools");
    await publicKey(info.publicKey);
    const existing = this.stored(info.id);
    if (existing) {
      if (existing.revoked || existing.registration !== JSON.stringify(info))
        throw Error("Computer ID already used");
      return;
    }
    if (
      (this.ctx.storage.sql.exec("SELECT count(*) AS n FROM permanent WHERE revoked=0").one().n as number) >=
      32
    )
      throw Error("Too many Computers");
    // IDs and keys are never reassigned, even after revocation. A grant
    // naming an old Computer cannot accidentally match a new installation.
    this.ctx.storage.sql.exec(
      "INSERT INTO permanent VALUES(?,?,?,?,NULL,0,NULL)",
      info.id,
      info.publicKey,
      JSON.stringify(info),
      Date.now(),
    );
  }
  disconnect(id: string, revoke?: string) {
    const row = this.stored(id);
    if (!row || (revoke !== undefined && JSON.parse(row.registration).publicKey !== revoke))
      throw Error("Different Computer");
    this.ctx.storage.sql.exec(
      "UPDATE permanent SET generation=NULL,revoked=max(?,revoked) WHERE id=?",
      revoke ? 1 : 0,
      id,
    );
    for (const socket of this.ctx.getWebSockets(id)) this.close(socket);
  }

  async accept(request: Request) {
    const url = new URL(request.url);
    const id = request.headers.get("x-weave-id") ?? "";
    const stamp = request.headers.get("x-weave-time") ?? "";
    const nonce = request.headers.get("x-weave-nonce") ?? "";
    const signed = request.headers.get("x-weave-proof") ?? "";
    const directories = request.headers.get("x-weave-direct") === "1";
    if (
      url.href !== this.origin + "/compute/host" ||
      request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
      request.headers.has("Origin") ||
      !/^[0-9]{10}$/.test(stamp) ||
      !/^[\w-]{32}$/.test(nonce) ||
      signed.length > 96 ||
      id.length > 48
    )
      throw Error("Invalid Computer handshake");
    const row = this.stored(id);
    if (!row || row.revoked) throw Error("Unknown Computer");
    const info = registration.parse(JSON.parse(row.registration));
    const proof = [
      "weave-computer-v1",
      this.origin,
      id,
      stamp,
      nonce,
      info.os,
      info.arch,
      info.tools.join(","),
      info.hardware.join(","),
      ...(directories ? ["direct-v1"] : []),
    ].join("\n");
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await publicKey(info.publicKey),
      signature(signed),
      new TextEncoder().encode(proof),
    );
    const now = Date.now();
    if (
      !ok ||
      Math.abs(now - Number(stamp) * 1000) > 60000 ||
      info.origin !== this.origin ||
      !this.enabled(id)
    )
      throw Error("Proof refused");
    const generation = crypto.randomUUID();
    const { storage } = this.ctx;
    storage.transactionSync(() => {
      storage.sql.exec("DELETE FROM machine_nonces WHERE until<?", now);
      storage.sql.exec("INSERT INTO machine_nonces VALUES(?,?)", nonce, now + 120000);
      storage.sql.exec("UPDATE permanent SET connected=?,generation=? WHERE id=?", now, generation, id);
    });
    for (const socket of this.ctx.getWebSockets(id)) this.close(socket);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, generation, directories });
    return new Response(null, { status: 101, webSocket: client });
  }
  // Correlate both the socket and unpredictable request. A replacement
  // connection never acknowledges a request on a previous stream.
  message(socket: WebSocket, data: string | ArrayBuffer) {
    try {
      if (typeof data !== "string" || Buffer.byteLength(data) > maxFrame) throw Error();
      const response = JSON.parse(data);
      const pending = this.pending.get(response?.serial);
      if (
        pending?.socket !== socket ||
        this.socket(this.stored(socket.deserializeAttachment()?.id)) !== socket
      )
        throw Error();
      pending.end(response);
    } catch {
      this.close(socket);
    }
  }
  close(socket: WebSocket) {
    for (const request of this.pending.values()) if (request.socket === socket) request.end();
    try {
      socket.close(1000, "Computer disconnected");
    } catch {}
  }

  channel(id: string, folder: string) {
    const socket = this.socket(this.stored(id));
    if (!socket) throw Error("Computer offline");
    const owner = this;
    return {
      get closed() {
        return socket !== owner.socket(owner.stored(id));
      },
      close() {
        /* The Host connection spans Projects and leases. */
      },
      async call<T>(action: string, process = "", params: object = {}): Promise<T> {
        if (this.closed) throw Error("Computer disconnected");
        const serial = crypto.randomUUID();
        const data = JSON.stringify({ serial, folder, request: { action, id: process, ...params } });
        if (Buffer.byteLength(data) > maxFrame || owner.pending.size >= 128)
          throw Error("Computer request unavailable");
        return new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => owner.close(socket), 130000);
          const end: Pending["end"] = (reply) => {
            clearTimeout(timer);
            owner.pending.delete(serial);
            if (reply && Object.hasOwn(reply, "value")) resolve(reply.value as T);
            else reject(Error(reply ? "Host request refused" : "Computer disconnected"));
          };
          owner.pending.set(serial, { socket, end });
          try {
            socket.send(data);
          } catch {
            owner.close(socket);
          }
        });
      },
    };
  }
}
