import { homedir } from "node:os";
// One private controller per state directory. An OS-released SQLite
// exclusive lock outlives all viewer connections and fences daemon races.
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join, dirname } from "node:path";
import { createConnection, createServer, type Socket } from "node:net";
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { home, open } from "./embedding.ts";
import { respond } from "./protocol.ts";

function line(socket: Socket, max: number) {
  return new Promise<string>((resolve, reject) => {
    let n = 0;
    const parts: Buffer[] = [];
    socket.on("data", (b: Buffer) => {
      n += b.length;
      if (n > max) return socket.destroy(Error("Message too large"));
      const end = b.indexOf(10);
      parts.push(end < 0 ? b : b.subarray(0, end));
      if (end >= 0) resolve(Buffer.concat(parts).toString());
    });
    socket.once("error", reject);
    socket.once("close", () => reject(Error("Connection lost")));
    socket.once("end", () => reject(Error("Incomplete reply")));
  });
}
const safe = new Set([
  "An executable is required",
  "Computer unavailable",
  "Unsupported command or permission denied",
  "Unknown Computer",
  "Computer offline",
  "Budget exhausted",
  "Conflicting request key",
  "Command unavailable",
  "Computer has no directory adapter",
  "Computer has no PTY",
  "Grant or destination unavailable",
  "Missing directory",
  "Select one program and file source",
  "Access revoked",
  "Invalid command arguments",
  "Invalid command action",
  "Unverified command input",
  "Delivery authorization unavailable",
  "Local identity changed",
  "Pending directory changes",
  "Conflicting choices",
  "Conflict selection has changed",
  "Finish the pending return for this folder first",
  "Select the Git worktree root",
  "Outstanding return for this checkout",
  "Cannot select Compute state or an ancestor",
  "Unsupported selection",
]);
function explain(e: unknown) {
  return e instanceof z.ZodError
    ? "Invalid Compute request"
    : e instanceof Error && safe.has(e.message)
      ? e.message
      : "Request unavailable. Check the Computer, command ID and permissions.";
}
const entry = join(import.meta.dirname, "main.js");
const pointer = (root: string) => join(root, "controller");
export async function serve(binary: string, persistent: boolean) {
  const root = home();
  const lock = new DatabaseSync(join(root, "lock.sqlite"));
  lock.exec("BEGIN EXCLUSIVE");
  const host = await open(root, binary, persistent);
  const tmp = mkdtempSync("/tmp/compute-service-");
  const path = join(tmp, "controller.sock");
  let last = Date.now(),
    clients = 0,
    closing = false;
  const server = createServer((socket) => {
    clients++;
    socket.setTimeout(30000, () => socket.destroy());
    const send = (r: object) => socket.end(JSON.stringify(r) + "\n");
    void line(socket, 64 * 1024)
      .then(async (b) => {
        socket.setTimeout(0);
        const value = await respond(host, JSON.parse(b));
        send({ ok: true, value });
      })
      .catch((e) => send({ ok: false, error: explain(e) }))
      .finally(() => {
        clients--;
        last = Date.now();
      });
  });
  server.listen(path);
  await once(server, "listening");
  writeFileSync(pointer(root) + ".new", path, { mode: 0o600 });
  renameSync(pointer(root) + ".new", pointer(root));
  const stop = async () => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    await new Promise<void>((done) => server.close(() => done()));
    while (clients > 0) await sleep(20);
    await host.close();
    rmSync(pointer(root), { force: true });
    rmSync(tmp, { recursive: true, force: true });
    lock.close();
  };
  const timer = setInterval(() => {
    if (!persistent && !clients && Date.now() - last > 5000 && !host.c.active()) void stop();
  }, 500);
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
}

async function contact(root: string) {
  let socket: Socket | undefined;
  try {
    const pointerPath = readFileSync(pointer(root), "utf8");
    if (!/^\/tmp\/compute-service-[a-zA-Z0-9]{6}\/controller\.sock$/.test(pointerPath)) return;
    const dir = lstatSync(dirname(pointerPath));
    if (!dir.isDirectory() || dir.mode & 0o077 || dir.uid !== process.getuid?.()) return;
    socket = createConnection(pointerPath);
    await once(socket, "connect");
    return socket;
  } catch {
    socket?.destroy();
    return;
  }
}

// Only an unconnected socket may be retried. After the first write the
// caller must reconcile with the original key, including after a crash.
export function client(binary: string) {
  const root = home();
  return async (request: object) => {
    let socket = await contact(root);
    if (!socket) {
      const child = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", entry, "daemon", binary],
        {
          cwd: root,
          stdio: "ignore",
          detached: true,
          env: { PATH: process.env.PATH, HOME: homedir(), COMPUTE_HOME: root },
        },
      );
      child.unref();
      for (let i = 0; i < 200 && !socket; i++) {
        await sleep(25);
        socket = await contact(root);
      }
    }
    if (!socket) throw Error("Local controller unavailable. Use compute serve to check configuration.");
    let r;
    try {
      const p = line(socket, 6 * 1024 * 1024);
      socket.write(JSON.stringify(request) + "\n");
      r = JSON.parse(await p);
    } catch {
      throw Error("Reply lost. Reconcile with the original command key.");
    } finally {
      socket.destroy();
    }
    if (!r.ok) throw Error(String(r.error));
    return r.value;
  };
}
