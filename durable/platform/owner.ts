// Private operator control. This listener is never routed through a paired
// device, an AG-UI endpoint or a Computer. One bounded JSON request per socket.
import { createServer, createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { lstatSync, unlinkSync, chmodSync, existsSync } from "node:fs";
import { z } from "zod";
import { name } from "./applications.ts";
import type { manifests } from "./manifests.ts";

const version = z.int().positive();
const command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("preview"), proposal: z.unknown() }),
  z.strictObject({
    kind: z.literal("install"),
    proposal: z.unknown(),
    approval: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({ kind: z.literal("inspect"), id: name }),
  z.strictObject({ kind: z.literal("disable"), id: name, version }),
  z.strictObject({ kind: z.literal("uninstall"), id: name, version, retention: z.literal("retainHistory") }),
]);
type Manager = ReturnType<typeof manifests>;
function handle(manager: Manager, input: unknown) {
  const c = command.parse(input);
  switch (c.kind) {
    case "preview":
      return manager.preview(c.proposal);
    case "install":
      return manager.install(c.proposal, c.approval);
    case "disable":
      manager.disable(c.id, c.version);
      break;
    case "uninstall":
      manager.uninstall(c.id, c.version, c.retention);
      break;
    case "inspect":
      break;
  }
  return manager.inspect(c.id) ?? null;
}

function path(home: string) {
  const meta = lstatSync(home);
  const file = join(home, "apps.sock");
  if (
    !meta.isDirectory() ||
    meta.uid !== process.getuid?.() ||
    meta.mode & 0o077 ||
    Buffer.byteLength(file) > 102
  )
    throw Error("Expected a private operator directory");
  return file;
}
function receive(socket: Socket, limit: number, done: (json: string) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  socket.setTimeout(10000, () => socket.destroy());
  socket.on("data", (b: Buffer) => {
    size += b.length;
    if (size > limit) return socket.destroy();
    chunks.push(b);
  });
  socket.on("end", () => {
    if (!socket.destroyed) done(Buffer.concat(chunks).toString("utf8"));
  });
}

// The pilot holds its exclusive supervisor lock for this entire lifetime.
export async function ownerControl(home: string, manager: Manager) {
  const file = path(home);
  if (existsSync(file)) {
    const meta = lstatSync(file);
    if (!meta.isSocket() || meta.uid !== process.getuid?.()) throw Error("Unexpected control path");
    unlinkSync(file);
  }
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    receive(socket, 1024 * 1024, (text) => {
      try {
        socket.end(JSON.stringify({ result: handle(manager, JSON.parse(text)) }));
      } catch {
        socket.end('{"error":"Review request, resources and current version"}');
      }
    });
  });
  server.maxConnections = 8;
  server.listen(file);
  await once(server, "listening");
  chmodSync(file, 0o600);
  return () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
}

export async function ownerRequest(home: string, input: unknown) {
  const file = path(home);
  const meta = lstatSync(file);
  if (!meta.isSocket() || meta.uid !== process.getuid?.() || meta.mode & 0o077)
    throw Error("Invalid owner socket");
  const body = JSON.stringify(command.parse(input));
  if (Buffer.byteLength(body) > 1024 * 1024) throw Error("Request too large");
  return new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(file);
    socket.on("error", reject);
    socket.on("close", () => reject(Error("Missing receipt")));
    receive(socket, 4 * 1024 * 1024, (text) => {
      try {
        const reply = JSON.parse(text);
        if (!Object.hasOwn(reply, "result")) throw Error();
        resolve(reply.result);
      } catch {
        reject(Error("Invalid request or stale review"));
      }
    });
    socket.end(body);
  });
}
