// The stdio and CLI front ends share one owner-controlled installation.
// No registration or credential can be supplied in a command request.
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { readFileSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import {
  Compute,
  register,
  sprite,
  BoatMachine,
  type Workspace,
  type Description,
  type Registration,
  type AccessCheck,
} from "../index.ts";
import { assignment } from "../engine/sprites/assigned.ts";
import { LocalMachine, privateDir } from "../adapters/local.ts";
import { Relay, registration, type Registered } from "../adapters/relay.ts";
import type { Channel } from "../adapters/channel.ts";
import { ConnectedMachine, connect } from "../adapters/connected.ts";

export const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const path = z.string().refine((s) => isAbsolute(s));
const installed = z.strictObject({
  id: name,
  identity: z.uuid(),
  wake: z.literal("never"),
  lifetime: z.literal("permanent"),
  capabilities: z.strictObject({ os: z.enum(["linux", "macos"]), arch: name, tools: z.array(name) }),
  terminal: z.literal(true),
  directories: z.boolean(),
  price: z.strictObject({ runMicros: z.literal(0), warmMinuteMicros: z.literal(0) }),
});
const machine = z.discriminatedUnion("kind", [
  registration,
  z.strictObject({ kind: z.literal("local"), id: name }),
  z.strictObject({ kind: z.literal("connected"), descriptor: installed, keyFile: path }),
  z.strictObject({ kind: z.literal("sprite"), id: name, assignmentFile: path }),
  z.strictObject({
    kind: z.literal("boat"),
    id: name,
    sandbox: name,
    directory: z.string(),
    runMicros: z.int().positive(),
    tokenFile: path,
  }),
]);
const settings = z.strictObject({
  computers: z.array(machine).min(1).max(64),
  listen: z.int().min(1).max(65535).optional(),
  disabled: z.array(name).default([]),
  budgetMicros: z.int().nonnegative().default(0),
  workspace: z.strictObject({ module: path, options: z.unknown().optional() }).optional(),
});
type Settings = z.infer<typeof settings>;
export interface DirectoryAdapter extends Workspace {
  claim(path: string, computer: string, key: string, continuous: boolean): Promise<string>;
  directory?(computer: string, reference: string): string;
  readonly supportsAssignedVerifier?: boolean;
  register?(
    computer: string,
    channel: Channel,
    options?: { uid: number; gid: number },
    continuous?: boolean,
  ): void;
  close?(): Promise<void>;
}
export type Context = { home: string; db: DatabaseSync; settings: Settings; options: unknown };
export function home() {
  return privateDir(process.env.COMPUTE_HOME ?? join(homedir(), ".local/state/compute"));
}
function secret(file: string) {
  const s = lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || s.mode & 0o077 || s.size > 256 * 1024)
    throw Error("Use a private, owner-only file");
  return readFileSync(file, "utf8").trim();
}
function key(file: string) {
  return Buffer.from(
    z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .parse(secret(file)),
    "hex",
  );
}
function config(root: string) {
  let text: string;
  try {
    text = secret(join(root, "config.json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
  return text;
}
function parse(text: string) {
  return settings.parse(text ? JSON.parse(text) : { computers: [{ kind: "local", id: "local" }] });
}
function local(root: string, id: string, binary: string, workspace?: Pick<DirectoryAdapter, "directory">) {
  name.parse(id);
  return new LocalMachine({
    id,
    binary,
    root: join(root, "host-" + id),
    directory: workspace?.directory ? (reference) => workspace.directory!(id, reference) : undefined,
  });
}
export async function identify(binary: string, computer: string, url?: string, file?: string) {
  const root = home();
  const original = config(root),
    cfg = parse(original);
  const trusted = cfg.workspace;
  const adapter = trusted
    ? ((await import(pathToFileURL(trusted.module).href)) as {
        machine?(home: string, options: unknown): { receive: Channel; directory(ref: string): string };
      })
    : undefined;
  const listener = trusted && adapter?.machine?.(root, trusted.options);
  const origin = local(
    root,
    computer,
    binary,
    listener ? { directory: (_, ref) => listener.directory(ref) } : undefined,
  );
  if (!url || !file) return origin.description;
  const signal = new AbortController();
  process.once("SIGINT", () => signal.abort());
  process.once("SIGTERM", () => signal.abort());
  const auth = key(file);
  const current = () => !signal.signal.aborted && config(root) === original && auth.equals(key(file));
  while (!signal.signal.aborted) {
    if (!current()) throw Error("Connection authority changed");
    try {
      await connect(origin, url, auth, signal.signal, listener?.receive, current);
    } catch (e) {
      if (e instanceof Error && /authentication|TLS|credential/.test(e.message)) throw e;
    }
    if (!signal.signal.aborted) await new Promise((r) => setTimeout(r, 750));
  }
}

// Only registrations with a verified data plane may advertise directories.
export async function open(root: string, binary: string, serve: boolean) {
  const original = config(root);
  const cfg = parse(original);
  const handles: DatabaseSync[] = [];
  function database(file: string) {
    const db = new DatabaseSync(join(root, file + ".sqlite"));
    handles.push(db);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000");
    return db;
  }
  const db = database("commands");
  let workspace: DirectoryAdapter | undefined;
  if (cfg.workspace) {
    const module = (await import(pathToFileURL(cfg.workspace.module).href)) as {
      openWorkspace(ctx: Context): Promise<DirectoryAdapter>;
    };
    workspace = await module.openWorkspace({ home: root, db, settings: cfg, options: cfg.workspace.options });
  }
  const authorities = new Map<string, () => boolean>();
  const authorize: AccessCheck = (id) => {
    try {
      return !cfg.disabled.includes(id) && config(root) === original && !!authorities.get(id)?.();
    } catch {
      return false;
    }
  };
  const remote = new Map<string, ConnectedMachine>();
  const managed = new Map<string, { available: boolean } | null>();
  const sources = new Map<Relay, { id: string; connect: (peer: Registered) => Registration }>();
  const peers = new Map<string, { source: Relay; peer: Registered }>();
  const regs: Registration[] = cfg.computers.map((m) => {
    const id = m.kind === "connected" ? m.descriptor.id : m.id;
    const provider = database("computer-" + id);
    authorities.set(id, () => true);
    switch (m.kind) {
      case "local":
        return register(local(root, m.id, binary, workspace), provider);
      case "connected": {
        if (!cfg.listen || (m.descriptor.directories && !workspace?.register))
          throw Error("Unavailable connector");
        const k = key(m.keyFile);
        const r = new ConnectedMachine(m.descriptor, k);
        authorities.set(id, () => key(m.keyFile).equals(k));
        remote.set(id, r);
        if (m.descriptor.directories) workspace!.register!(id, r.directory);
        return register(r, provider);
      }
      case "relay": {
        if (!workspace?.register || !workspace.supportsAssignedVerifier)
          throw Error("Configure the managed directory verifier");
        const originalKey = key(m.keyFile);
        authorities.set(id, () => key(m.keyFile).equals(originalKey));
        const relay = new Relay(
          m,
          provider,
          () => originalKey.toString("hex"),
          () => authorize(id, "run"),
        );
        managed.set(id, { available: false });
        sources.set(relay, {
          id,
          connect(peer) {
            const child = database("computer-" + peer.id);
            authorities.set(peer.id, () => peers.has(peer.id) && authorize(id, "run"));
            const connected = new Relay(
              { ...m, registered: peer },
              child,
              () => originalKey.toString("hex"),
              () => authorize(peer.id, "run"),
            );
            workspace.register!(peer.id, connected.directory.bind(connected), undefined, false);
            return register(connected, child);
          },
        });
        workspace.register(id, relay.directory.bind(relay), { uid: m.uid, gid: m.gid });
        return register(relay, provider);
      }
      case "sprite": {
        const source = secret(m.assignmentFile);
        const grant = assignment.parse(JSON.parse(source));
        authorities.set(id, () => secret(m.assignmentFile) === source);
        return sprite({
          id,
          db: provider,
          grant,
          online: () => authorize(id, "run"),
          registerDirectory:
            workspace?.register && workspace.supportsAssignedVerifier
              ? (channel, ownership) => workspace!.register!(id, channel, ownership)
              : undefined,
          connect: (url, opts) => new WebSocket(url, opts),
        });
      }
      case "boat": {
        const token = secret(m.tokenFile);
        authorities.set(id, () => !!token && secret(m.tokenFile) === token);
        return register(
          new BoatMachine({ ...m, token: () => token, available: () => authorize(id, "run") }),
          provider,
        );
      }
    }
  });
  let running: Compute | undefined;
  // Discovery is additive. Keep the provider that owns outstanding receipts,
  // even if a registration goes offline. Never redirect a name to a new peer.
  const pins = new Map<string, { source: Relay; identity: string }>();
  let refreshing: Promise<void> | undefined;
  let checked = 0;
  async function discover() {
    const listings = await Promise.all(
      [...sources].map(async ([source, { id }]) => {
        if (!authorize(id, "inspect")) return { source, id, computers: [], managed: null };
        try {
          return { source, id, ...(await source.inventory()) };
        } catch {
          // A network failure is not an unlink. Keep recovery routes for
          // outstanding commands, but admit no new work on stale information.
          const computers = [...peers.values()]
            .filter((r) => r.source === source)
            .map(({ peer }) => ({ ...peer, available: false, directories: false }));
          return { source, id, computers, managed: managed.get(id) && { available: false } };
        }
      }),
    );
    const next = new Map<string, { source: Relay; peer: Registered }>();
    for (const { source, computers } of listings) {
      for (const peer of computers) {
        const pin = pins.get(peer.id);
        if (
          next.has(peer.id) ||
          (!pin && authorities.has(peer.id)) ||
          (pin && (pin.source !== source || pin.identity !== peer.identity))
        )
          throw Error("Ambiguous Computer registration");
        next.set(peer.id, { source, peer });
      }
    }
    for (const [id, { source, peer }] of next) {
      if (pins.has(id)) continue;
      const reg = sources.get(source)!.connect(peer);
      if (running) running.add(reg);
      else regs.push(reg);
      pins.set(id, { source, identity: peer.identity });
    }
    for (const entry of listings) managed.set(entry.id, entry.managed ?? null);
    peers.clear();
    for (const [id, info] of next) peers.set(id, info);
    checked = Date.now();
  }
  // Recovery starts immediately in Compute's constructor. Restore routing
  // first, even when the first request is history, output, stop or status.
  if (sources.size) await discover();
  const c = (running = new Compute({
    db,
    computers: regs,
    budgetMicros: cfg.budgetMicros,
    workspace,
    authorize,
  }));
  const refresh = async (fresh: boolean) => {
    if (!sources.size) return;
    if (!refreshing && !fresh && Date.now() - checked < 2000) return;
    await (refreshing ??= discover().finally(() => {
      refreshing = undefined;
    }));
  };
  let server: WebSocketServer | undefined;
  if (serve && cfg.listen && remote.size) {
    server = new WebSocketServer({ host: "127.0.0.1", port: cfg.listen, maxPayload: 1024 * 1024 });
    server.on("connection", (s, r) => {
      const id = /^\/computers\/([\w.-]+)$/.exec(r.url ?? "")?.[1];
      const peer = id && remote.get(id);
      if (!peer || !authorize(id, "run")) s.terminate();
      else peer.accept(s);
    });
    await once(server, "listening");
  }
  return {
    c,
    workspace,
    refresh,
    visible(info: ReturnType<Compute["inspect"]>) {
      return managed.get(info.id) !== null;
    },
    observe(info: ReturnType<Compute["inspect"]>) {
      const peer = peers.get(info.id)?.peer;
      if (peer)
        return {
          ...info,
          available: info.available && peer.available,
          directories: peer.directories,
          permissions: info.permissions.filter((p) => p !== "files" || peer.directories),
        };
      const remote = managed.get(info.id);
      return remote === undefined ? info : { ...info, available: info.available && !!remote?.available };
    },
    async close() {
      if (server) {
        for (const peer of server.clients) peer.terminate();
        server.close();
      }
      await c.close();
      await workspace?.close?.();
      for (const db of handles) db.close();
    },
  };
}
export type Embedding = Awaited<ReturnType<typeof open>>;
export type { Description };
