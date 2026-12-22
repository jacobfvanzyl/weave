// A named Computer reached through an existing command authority. The
// controller never receives the authority's upstream provider credential.
// Its own SQLite record survives losing an acquire, launch or release reply.
import { once } from "node:events";
import { WebSocket } from "ws";
import { z } from "zod";
import { Channels, type Channel } from "./channel.ts";
import type { Database } from "../engine/database.ts";
import type { Description, Launch, Machine, Page, Remote } from "../contract/machine.ts";
import { script } from "../service.ts";

export const registration = z.strictObject({
  kind: z.literal("relay"),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  target: z.string().regex(/^[0-9a-f]{64}$/),
  endpoint: z.string().refine((s) => {
    if (!URL.canParse(s)) return false;
    const url = new URL(s);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
    );
  }),
  keyFile: z.string().startsWith("/"),
  monthlyLimitMicros: z.int().positive(),
  maxRuntimeMs: z.int().positive(),
  uid: z.int().positive(),
  gid: z.int().positive(),
});
const feature = z.string().regex(/^[a-zA-Z0-9_.+-]{1,64}$/);
const connected = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  identity: z.string().regex(/^[a-f0-9]{64}$/),
  os: z.enum(["linux", "macos"]),
  arch: feature,
  tools: z.array(feature).max(64),
  hardware: z.array(feature).max(32),
  maxRuntimeMs: z.int().positive(),
  available: z.boolean(),
  directories: z.boolean(),
});
const inventory = z.strictObject({
  computers: z.array(connected).max(32),
  managed: z.strictObject({ available: z.boolean() }).nullable(),
});
export type Registered = z.infer<typeof connected>;
// Discovery can only add a registration on this authenticated endpoint.
// The registry can never supply a URL, credential, local path or price.
type Settings = z.infer<typeof registration> & { registered?: Registered };
const handle = z.string().regex(/^wp-[\w-]{22}$/);
const receipt = z.strictObject({ id: handle });
const page = z.strictObject({
  id: handle,
  next: z.int().nonnegative(),
  gap: z.boolean(),
  output: z.array(z.strictObject({ stream: z.enum(["stdout", "stderr"]), data: z.base64() })),
  exit: z
    .union([
      z.strictObject({ kind: z.literal("cancelled") }),
      z.strictObject({ kind: z.literal("exited"), code: z.int() }),
    ])
    .optional(),
  lost: z.literal(true).optional(),
});
const origin = (id: string): Remote => ({ process: id, stdout: 0, stderr: 0 });
export class Relay implements Machine {
  readonly description: Description;
  readonly #db: Database;
  readonly #options: Settings;
  readonly #token: () => string;
  readonly #available: () => boolean;
  readonly #key?: string;
  constructor(options: Settings, db: Database, token: () => string, available: () => boolean, key?: string) {
    this.#key = key;
    this.#db = db;
    this.#options = options;
    this.#token = token;
    this.#available = available;
    if (!key)
      db.exec(
        "CREATE TABLE IF NOT EXISTS relay_tickets (command TEXT PRIMARY KEY,ticket TEXT UNIQUE NOT NULL)",
      );
    const peer = options.registered;
    this.description = peer
      ? {
          id: peer.id,
          identity: "registered:" + peer.identity,
          wake: "never",
          lifetime: "permanent",
          capabilities: { os: peer.os, arch: peer.arch, tools: peer.tools, hardware: peer.hardware },
          terminal: false,
          directories: true,
          price: { runMicros: 0, warmMinuteMicros: 0 },
          maxRuntimeMs: peer.maxRuntimeMs,
        }
      : {
          id: options.id,
          identity: "relay:" + options.target,
          wake: "on-demand",
          lifetime: "managed",
          capabilities: { os: "linux", arch: "amd64", tools: [] },
          terminal: false,
          directories: true,
          price: {
            metered: "USD",
            runMicros: 0,
            warmMinuteMicros: 0,
            monthlyLimitMicros: options.monthlyLimitMicros,
          },
          maxRuntimeMs: options.maxRuntimeMs,
        };
  }
  online() {
    return this.#available();
  }
  forCommand(key: string) {
    if (!key) throw Error("Missing command");
    return new Relay(this.#options, this.#db, this.#token, this.#available, key);
  }
  #ticket() {
    if (!this.#key) throw Error("Missing command");
    const row = this.#db.prepare("SELECT ticket FROM relay_tickets WHERE command=?").get(this.#key);
    if (!row) throw Error("No relay lease");
    return String(row.ticket);
  }
  #headers(ticket = this.#ticket()) {
    if (!this.online()) throw Error("Computer unavailable");
    return {
      Authorization: "Bearer " + this.#token(),
      "X-Compute-Target": this.#options.target,
      "X-Compute-Lease": ticket,
      ...(this.#options.registered ? { "X-Compute-Registration": this.#options.registered.identity } : {}),
    };
  }
  async inventory() {
    return inventory.parse(await this.#ask({ kind: "inventory" }, crypto.randomUUID(), true));
  }
  async available() {
    try {
      return (
        this.online() &&
        z
          .strictObject({ available: z.boolean() })
          .parse(await this.#ask({ kind: "inspect" }, crypto.randomUUID())).available
      );
    } catch {
      return false;
    }
  }
  async #ask(input: object, ticket?: string, discovery = false) {
    const response = await fetch(this.#options.endpoint, {
      method: "POST",
      headers: { ...this.#headers(ticket), "Content-Type": "application/json" },
      redirect: "error",
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(discovery ? 3000 : ticket ? 6000 : 95000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (discovery && (response.status === 401 || response.status === 403))
        return { computers: [], managed: null };
      throw Error("Computer unavailable");
    }
    const r: unknown = await response.json();
    if (!this.online()) throw Error("Computer unavailable");
    return r;
  }
  async acquire() {
    if (!this.#key || !(await this.available())) throw Error("Computer unavailable");
    const insert = this.#db
      .prepare("INSERT OR IGNORE INTO relay_tickets VALUES (?,?)")
      .run(this.#key, crypto.randomUUID());
    const { id, monthlyLimitMicros, maxRuntimeMs, uid, gid } = this.#options;
    const peer = this.#options.registered;
    const result = await this.#ask(
      peer
        ? { kind: "reserve", id: peer.id, maxRuntimeMs: peer.maxRuntimeMs }
        : { kind: "reserve", id, monthlyLimitMicros, maxRuntimeMs, uid, gid },
    );
    if (z.strictObject({ reserved: z.boolean() }).parse(result).reserved) return;
    if (insert.changes) this.#db.prepare("DELETE FROM relay_tickets WHERE command=?").run(this.#key);
    throw Error("Computer unavailable");
  }
  directory: Channel = async function* (this: Relay, ref, body, current, key) {
    if (!key) throw Error("Missing verifier lease");
    const ws = new WebSocket(this.#options.endpoint.replace(/^http/, "ws"), {
      headers: this.forCommand(key).#headers(),
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: 256 * 1024,
      handshakeTimeout: 30000,
    });
    const channel = new Channels(ws);
    ws.on("message", (b, binary) => {
      try {
        if (!binary) throw Error();
        channel.read(b);
      } catch {
        ws.terminate();
      }
    });
    ws.on("error", () => ws.terminate());
    try {
      await once(ws, "open");
      yield* channel.request(ref, body, () => current() && this.online());
    } finally {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      else ws.terminate();
    }
  };
  async start(l: Launch) {
    if (l.pty || l.size) throw Error("Terminal unavailable");
    const r = await this.#ask({ kind: "start", launch: l.id, command: script(l), directory: l.directory });
    return origin(receipt.parse(r).id);
  }
  async lookup(launch: string) {
    const r = await this.#ask({ kind: "lookup", launch });
    return r === null ? null : origin(receipt.parse(r).id);
  }
  async read(remote: Readonly<Remote>): Promise<Page> {
    // The remote byte cursor interleaves both streams.
    const r = page.parse(await this.#ask({ kind: "read", id: remote.process, cursor: remote.stdout }));
    if (r.id !== remote.process) throw Error("Unexpected remote process");
    return {
      next: { ...remote, stdout: r.next },
      output: r.output.map(({ stream, data }) => ({ stream, bytes: Buffer.from(data, "base64") })),
      gap: r.gap,
      exit: r.exit,
      lost: r.lost,
    };
  }
  async stop(remote: Readonly<Remote>) {
    if (receipt.parse(await this.#ask({ kind: "stop", id: remote.process })).id !== remote.process)
      throw Error("Unexpected remote process");
  }
  async release() {
    if (!this.#key || !this.#db.prepare("SELECT 1 FROM relay_tickets WHERE command=?").get(this.#key)) return;
    z.strictObject({ released: z.literal(true) }).parse(await this.#ask({ kind: "release" }));
    this.#db.prepare("DELETE FROM relay_tickets WHERE command=?").run(this.#key);
  }
  async close() {}
}
