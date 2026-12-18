// Dispatcher v2 and the existing native carry protocol. Only the public
// WebSockets live here. The destination is chosen once, after authentication.
import { z } from "zod";
import type { Frame } from "../../protocol/thread/v2.ts";
import { Devices, offer, random, revoke, type Challenge } from "./devices.ts";

export const api = "weave-dispatcher";
export const carry = "weave-dispatcher-carry";
export const prefix = "runtime:durable:";
export const directory = prefix + "directory";
export const route = (threadId: string) => prefix + threadId;

export class Refusal extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, text: string, data?: unknown) {
    super(text);
    this.code = code;
    this.data = data;
  }
}

type Channel = {
  id: string;
  carry: boolean;
  expires: number;
  challenge?: Challenge;
  device?: string;
  destination?: string;
  attached?: boolean;
  head?: { generation: string; entryId: number };
};
export type Connection = Pick<Channel, "id" | "attached">;
export type Delivery = { target?: string; frames: Frame[]; attached?: boolean };
export interface Services {
  features(): string[];
  owns(thread: string): boolean;
  request(method: string, params: unknown): unknown;
  directory(input: unknown): Promise<unknown>;
  thread(id: string, connection: Connection, frame: unknown): Promise<void>;
  owner(method: string, params: unknown): Promise<unknown>;
  changed(): void;
}

const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.int()]),
  method: z.string().max(90),
  params: z.unknown().default({}),
});
const hello = z.object({
  protocol: z.literal(2),
  client: z.object({ name: z.string().min(1).max(128), version: z.string().max(128) }),
  auth: z.object({ method: z.string() }).passthrough(),
});
const open = z.strictObject({ host: z.string().max(96), stream: z.literal("host").optional() });
const read = (ws: WebSocket): Channel => ws.deserializeAttachment();
const pendingLimit = 64;
const timeout = 30_000;
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });

export class Transport {
  private ctx: DurableObjectState;
  private devices: Devices;
  private services: Services;
  private entry: string;
  private opened = Date.now();
  private inFlight = new WeakMap<WebSocket, Promise<void>>();
  private pending = new WeakMap<WebSocket, number>();
  private bytes = 0;

  constructor(ctx: DurableObjectState, devices: Devices, services: Services, entry: string) {
    this.ctx = ctx;
    this.devices = devices;
    this.services = services;
    this.entry = entry;
  }

  upgrade(protocol: string) {
    const connections = this.ctx.getWebSockets();
    if (connections.length >= 512 || connections.filter((ws) => !read(ws)?.device).length >= pendingLimit)
      return new Response(null, { status: 429 });
    const pair = new WebSocketPair();
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    const initial: Channel = { id: random(16), expires: Date.now() + timeout, carry: protocol === carry };
    ws.serializeAttachment(initial);
    this.services.changed();
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { "Sec-WebSocket-Protocol": protocol },
    });
  }

  // Worker entry checks the independent operator credential. Device traffic
  // cannot mint offers, revoke devices or change provider authorization.
  async owner(method: string, data: unknown) {
    try {
      switch (method) {
        case "devices/offer": {
          const result = await this.devices.offer(this.entry, offer.parse(data).name);
          this.services.changed();
          return json(result);
        }
        case "devices/list": {
          const live = this.ctx.getWebSockets().map((ws) => read(ws).device);
          return json({ devices: this.devices.list((id) => live.filter((active) => id === active).length) });
        }
        case "devices/revoke": {
          const { deviceId } = revoke.parse(data);
          this.devices.revoke(deviceId);
          for (const ws of this.ctx.getWebSockets())
            if (read(ws).device === deviceId) ws.close(4000, "Device revoked");
          return json({});
        }
        default:
          return json(await this.services.owner(method, data));
      }
    } catch {
      return json({ error: "Operation refused" }, 400);
    }
  }

  // A socket's next message can arrive during signature verification. Keep
  // it in order without blocking another client or a return call from Pi.
  message(ws: WebSocket, raw: string | ArrayBuffer) {
    if (
      typeof raw !== "string" ||
      raw.length > (read(ws).destination ? 2 * 1024 * 1024 : 64 * 1024) ||
      (this.pending.get(ws) ?? 0) >= 32 ||
      this.bytes + raw.length > 8 * 1024 * 1024
    )
      return ws.close(1009, "Request limit exceeded");
    this.pending.set(ws, (this.pending.get(ws) ?? 0) + 1);
    this.bytes += raw.length;
    const next = (this.inFlight.get(ws) ?? Promise.resolve())
      .then(async () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const state = read(ws);
        const request = JSON.parse(raw);
        if (state.device && !this.devices.authorized(state.device)) return ws.close(4000, "Device revoked");
        if (!state.destination) return this.preamble(ws, state, request);
        if (!state.device) return ws.close(4002, "Missing proof");
        if (state.destination === directory) {
          const result = await this.services.directory(request);
          if (ws.readyState === WebSocket.OPEN && state.device && this.devices.authorized(state.device))
            ws.send(JSON.stringify(result));
        } else {
          await this.services.thread(state.destination, { id: state.id, attached: state.attached }, request);
        }
      })
      .catch(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close(4002, "Invalid request or unavailable route");
      })
      .finally(() => {
        this.pending.set(ws, this.pending.get(ws)! - 1);
        this.bytes -= raw.length;
      });
    this.inFlight.set(ws, next);
    return next;
  }

  private async preamble(ws: WebSocket, state: Channel, input: unknown) {
    const { id, method, params } = rpc.parse(input);
    const send = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    try {
      if (!state.device) {
        if (Date.now() >= state.expires) throw Error();
        if (method === "dispatcher/challenge" && !state.challenge) {
          state.challenge = this.devices.challenge(state.expires);
          ws.serializeAttachment(state);
          return send(state.challenge);
        }
        if (method !== "dispatcher/hello") throw Error();
        if (typeof params === "object" && params !== null && "protocol" in params && params.protocol !== 2)
          throw new Refusal(-32061, "Dispatcher protocol 2 required");
        const parsed = hello.parse(params);
        const device =
          !state.carry && !state.challenge && parsed.auth.method === "pair"
            ? await this.devices.pair(parsed.auth)
            : state.challenge && (await this.devices.verify(parsed.auth, state.challenge));
        if (!device || Date.now() >= state.expires || !this.devices.authorized(device.id)) throw Error();
        state.device = device.id;
        delete state.challenge;
        ws.serializeAttachment(state);
        return send({
          protocol: 2,
          id: this.devices.id,
          version: "weave-cloud/1",
          features: this.services.features(),
          device,
        });
      }
      if (state.carry) {
        if (method !== "hosts/open") throw Error();
        const { host } = open.parse(params);
        if (
          host !== directory &&
          (!host.startsWith(prefix) || !this.services.owns(host.slice(prefix.length)))
        )
          throw new Refusal(-32081, "Host unavailable", {
            status: "unreachable",
            why: "No connected authority",
          });
        state.destination = host === directory ? directory : host.slice(prefix.length);
        ws.serializeAttachment(state);
        return send({ hostId: host, name: "Durable Thread" });
      }
      if (method === "dispatcher/status") {
        return send({
          id: this.devices.id,
          version: "weave-cloud/1",
          name: "Weave",
          pid: 0,
          startedAt: this.opened,
          database: "Durable Object",
          remote: this.entry,
          pending: 0,
          devices: this.devices.list(() => 0).length,
        });
      }
      const result = await this.services.request(method, params);
      if (this.devices.authorized(state.device) && ws.readyState === WebSocket.OPEN) send(result);
    } catch (reason) {
      const error =
        reason instanceof Refusal
          ? reason
          : !state.device
            ? new Refusal(-32060, "Unauthenticated")
            : new Refusal(-32602, "Invalid params");
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: error.code, message: error.message, data: error.data },
        }),
      );
      if (!state.device || state.carry) ws.close(4002, "Connection refused");
    }
  }

  subscribers(threadId: string) {
    return this.ctx
      .getWebSockets()
      .map(read)
      .filter(
        (s) => s.destination === threadId && s.attached && s.device && this.devices.authorized(s.device),
      );
  }

  deliver(threadId: string, batch: Delivery) {
    const frames = batch.frames.map((frame) => {
      if (frame.threadId !== threadId) throw Error("Wrong authority");
      return JSON.stringify(frame);
    });
    for (const ws of this.ctx.getWebSockets()) {
      const s = read(ws);
      if (
        ws.readyState !== WebSocket.OPEN ||
        s.destination !== threadId ||
        !s.device ||
        !(batch.target ? s.id === batch.target : s.attached) ||
        !this.devices.authorized(s.device)
      )
        continue;
      try {
        for (const frame of frames) ws.send(frame);
        for (const { body } of batch.frames) if (body.kind === "state") s.head = body.head;
        if (batch.attached !== undefined) s.attached = batch.attached;
        ws.serializeAttachment(s);
      } catch {
        ws.close(4001, "Reattach");
      }
    }
  }

  disconnect(threadId: string) {
    for (const ws of this.ctx.getWebSockets())
      if (read(ws).destination === threadId) ws.close(4001, "Reattach");
  }

  expire() {
    this.devices.expire();
    for (const ws of this.ctx.getWebSockets()) {
      const s = read(ws);
      if (!s.device && s.expires <= Date.now()) ws.close(4002, "Proof expired");
    }
  }

  deadline() {
    return Math.min(
      this.devices.deadline(),
      ...this.ctx
        .getWebSockets()
        .filter((ws) => ws.readyState === WebSocket.OPEN)
        .map(read)
        .filter((s) => !s.device)
        .map((s) => s.expires),
    );
  }
}
