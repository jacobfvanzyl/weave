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
function local(root: string, id: string, binary: string, workspace?: DirectoryAdapter) {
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
  const origin = local(root, computer, binary);
  if (!url || !file) return origin.description;
  const signal = new AbortController();
  process.once("SIGINT", () => signal.abort());
  process.once("SIGTERM", () => signal.abort());
  const auth = key(file);
  while (!signal.signal.aborted) {
    if (!auth.equals(key(file))) throw Error("Connection authority changed");
    await connect(origin, url, auth, signal.signal);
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
  const regs: Registration[] = cfg.computers.map((m) => {
    const id = m.kind === "connected" ? m.descriptor.id : m.id;
    const provider = database("computer-" + id);
    authorities.set(id, () => true);
    switch (m.kind) {
      case "local":
        return register(local(root, m.id, binary, workspace), provider);
      case "connected": {
        if (!cfg.listen || m.descriptor.directories) throw Error("Unavailable connector");
        const k = key(m.keyFile);
        const r = new ConnectedMachine(m.descriptor, k);
        authorities.set(id, () => key(m.keyFile).equals(k));
        remote.set(id, r);
        return register(r, provider);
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
          directories: !!workspace,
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
  const c = new Compute({ db, computers: regs, budgetMicros: cfg.budgetMicros, workspace, authorize });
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
