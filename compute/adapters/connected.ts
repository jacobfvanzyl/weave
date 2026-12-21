// Outbound only. The Computer never listens on an IP address. Authenticate
// against the pinned installation before accepting or sending any commands.
import { createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import type { Description, Launch, Machine, Page, Remote } from "../contract/machine.ts";
import type { Size } from "../contract/index.ts";
import { Channels, type Channel } from "./channel.ts";
import { canonical } from "../canonical.ts";

const maxFrame = 1024 * 1024;
const uuid = z.uuid();
const num = z.int().nonnegative();
const receipt = z.strictObject({ process: uuid, stdout: num, stderr: num });
const size = z.strictObject({ columns: z.int().min(1).max(500), rows: z.int().min(1).max(300) });
const program = {
  id: uuid,
  deadline: num.optional(),
  size: size.optional(),
  pty: z.boolean().optional(),
  directory: z
    .string()
    .regex(/^[a-z0-9_-]{1,128}$/i)
    .optional(),
};
const operations = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("start"),
    launch: z.union([
      z.strictObject({ ...program, argv: z.array(z.string()).min(1).max(2048) }),
      z.strictObject({ ...program, script: z.string().min(1) }),
    ]),
  }),
  z.strictObject({ op: z.literal("lookup"), id: uuid }),
  z.strictObject({ op: z.literal("read"), remote: receipt }),
  z.strictObject({ op: z.literal("stop"), remote: receipt }),
  z.strictObject({ op: z.literal("write"), remote: receipt, data: z.base64().max(22000) }),
  z.strictObject({ op: z.literal("resize"), remote: receipt, size }),
]);
type Operation = z.infer<typeof operations>;
const page = z.object({
  next: receipt,
  output: z.array(z.object({ stream: z.enum(["stdout", "stderr", "terminal"]), data: z.base64() })),
  gap: z.boolean().optional(),
  lost: z.boolean().optional(),
  exit: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("exited"), code: num }),
      z.object({ kind: z.literal("cancelled") }),
    ])
    .optional(),
});
function parse(data: RawData) {
  if (!(data instanceof Uint8Array) || data.length > maxFrame) throw Error("Invalid frame");
  return JSON.parse(data.toString("utf8"));
}
function proof(secret: Buffer, description: Description, role: string, left: string, right: string) {
  if (secret.length < 32) throw Error("Invalid connector credential");
  return createHmac("sha256", secret)
    .update(canonical([1, role, description, left, right]))
    .digest("hex");
}
function match(got: unknown, want: string) {
  if (
    typeof got !== "string" ||
    !/^[a-f\d]{64}$/.test(got) ||
    !timingSafeEqual(Buffer.from(got), Buffer.from(want))
  )
    throw Error("Unverified Computer");
}
type Pending = { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout };

export class ConnectedMachine implements Machine {
  readonly description: Description;
  readonly #secret: Buffer;
  #link?: WebSocket;
  #channels?: Channels;
  directory: Channel = (ref, body, current) => {
    if (!this.online() || !this.description.directories || !this.#channels)
      throw Error("Directory transport unavailable");
    return this.#channels.request(ref, body, current);
  };
  readonly #pending = new Map<string, Pending>();
  constructor(description: Description, secret: Buffer) {
    if (description.lifetime !== "permanent" || description.wake !== "never" || secret.length < 32)
      throw Error("Invalid permanent Computer");
    this.description = structuredClone(description);
    this.#secret = Buffer.from(secret);
  }
  // A trusted listener supplies the accepted socket for this registration.
  accept(socket: WebSocket) {
    const left = crypto.randomUUID();
    const timer = setTimeout(() => socket.terminate(), 5000);
    socket.on("error", () => socket.terminate());
    socket.once("close", () => {
      clearTimeout(timer);
      if (this.#link !== socket) return;
      this.#link = undefined;
      this.#channels = undefined;
      for (const [id, p] of this.#pending) {
        clearTimeout(p.timer);
        this.#pending.delete(id);
        p.reject(Error("Computer disconnected"));
      }
    });
    socket.once("message", (data) => {
      try {
        const r = parse(data);
        const right = uuid.parse(r.challenge);
        match(r.proof, proof(this.#secret, this.description, "machine", left, right));
        if (this.#link) throw Error("Computer already connected");
        clearTimeout(timer);
        this.#link = socket;
        const channels = (this.#channels = new Channels(socket));
        socket.on("message", (raw, binary) => {
          try {
            if (binary) return channels.read(raw);
            const { id, ok, value } = parse(raw);
            const pending = this.#pending.get(uuid.parse(id));
            if (!pending) return;
            clearTimeout(pending.timer);
            this.#pending.delete(id);
            if (ok === true) pending.resolve(value);
            else pending.reject(Error("Machine operation unconfirmed"));
          } catch {
            socket.terminate();
          }
        });
        socket.send(
          JSON.stringify({ proof: proof(this.#secret, this.description, "controller", left, right) }),
        );
      } catch {
        socket.terminate();
      }
    });
    socket.send(JSON.stringify({ version: 1, challenge: left }));
  }
  online() {
    return this.#link?.readyState === WebSocket.OPEN;
  }
  async acquire() {
    if (!this.online()) throw Error("Computer offline");
  }
  async release() {}
  async close() {
    this.#link?.terminate();
  }
  async #call(action: Operation) {
    const link = this.#link;
    if (!link || !this.online()) throw Error("Computer offline");
    const id = crypto.randomUUID();
    const pending = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.#pending.delete(id);
      pending.reject(Error("Computer response missing"));
      link.terminate();
    }, 12000);
    this.#pending.set(id, { ...pending, timer });
    link.send(JSON.stringify({ id, action }));
    return pending.promise;
  }
  async start(launch: Launch) {
    return receipt.parse(await this.#call({ op: "start", launch }));
  }
  async lookup(id: string) {
    return receipt.nullable().parse(await this.#call({ op: "lookup", id }));
  }
  async read(remote: Remote): Promise<Page> {
    const r = page.parse(await this.#call({ op: "read", remote }));
    return {
      ...r,
      output: r.output.map((f) => ({ stream: f.stream, bytes: Buffer.from(f.data, "base64") })),
    };
  }
  async stop(remote: Remote) {
    await this.#call({ op: "stop", remote });
  }
  async write(remote: Remote, data: Uint8Array) {
    await this.#call({ op: "write", remote, data: Buffer.from(data).toString("base64") });
  }
  async resize(remote: Remote, size: Size) {
    await this.#call({ op: "resize", remote, size });
  }
}

async function dispatch(machine: Machine, a: Operation) {
  switch (a.op) {
    case "start":
      await machine.acquire();
      return machine.start(a.launch);
    case "lookup":
      if (machine.lookup) return machine.lookup(a.id);
      break;
    case "read": {
      const r = await machine.read(a.remote);
      return {
        ...r,
        output: r.output.map((o) => ({ stream: o.stream, data: Buffer.from(o.bytes).toString("base64") })),
      };
    }
    case "stop":
      return machine.stop(a.remote);
    case "write":
      if (machine.write) return machine.write(a.remote, Buffer.from(a.data, "base64"));
      break;
    case "resize":
      if (machine.resize) return machine.resize(a.remote, a.size);
      break;
  }
  throw Error("Control unavailable");
}

export async function connect(
  machine: Machine,
  endpoint: string,
  secret: Buffer,
  signal: AbortSignal,
  listener?: Channel,
  current = () => true,
) {
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "wss:" || (url.protocol === "ws:" && url.hostname === "127.0.0.1"))
  )
    throw Error("Use a private TLS connection or loopback");
  signal.throwIfAborted();
  const socket = new WebSocket(url.href, {
    maxPayload: maxFrame,
    followRedirects: false,
    handshakeTimeout: 5000,
  });
  const abort = () => socket.terminate();
  signal.addEventListener("abort", abort, { once: true });
  const handshake = setTimeout(abort, 8000);
  try {
    const closed = once(socket, "close");
    let left: string | undefined;
    let connected = false;
    const right = crypto.randomUUID();
    const channels = new Channels(socket);
    socket.on("message", (raw, binary) => {
      try {
        if (!current()) throw Error("Access revoked");
        if (binary) {
          if (!connected || !listener || !machine.description.directories)
            throw Error("No directory channel");
          return channels.read(raw, listener, current);
        }
        const request = parse(raw);
        if (!left) {
          if (request.version !== 1) throw Error("Unsupported protocol");
          left = uuid.parse(request.challenge);
          socket.send(
            JSON.stringify({
              challenge: right,
              proof: proof(secret, machine.description, "machine", left, right),
            }),
          );
        } else if (!connected) {
          match(request.proof, proof(secret, machine.description, "controller", left, right));
          connected = true;
          clearTimeout(handshake);
        } else {
          const id = uuid.parse(request.id);
          const a = operations.parse(request.action);
          const send = (ok: boolean, value?: unknown) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, ok, value }));
          };
          void dispatch(machine, a).then(
            (v) => send(true, v),
            () => send(false),
          );
        }
      } catch {
        abort();
      }
    });
    await closed;
    if (!connected && !signal.aborted) throw Error("Computer authentication failed");
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(handshake);
    socket.terminate();
  }
}
