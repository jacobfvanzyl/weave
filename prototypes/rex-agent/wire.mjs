import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";
import { mkdirSync, lstatSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";

export function check(ok, message) {
  if (!ok) throw Error(message);
}
export const uuid = (s) => typeof s === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);

export function directory(path) {
  const home = resolve(path);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  check(
    stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077),
    "use a private directory (0700)",
  );
  check(Buffer.byteLength(home) < 64, "use a short absolute socket directory");
  return home;
}

export function save(path, value) {
  writeFileSync(path + ".new", JSON.stringify(value), { mode: 0o600, flush: true });
  renameSync(path + ".new", path);
}

// One JSON command per private connection. Only watch stays open.
// A timeout or EOF before the reply never triggers a command retry.
export async function* frames(path, command, signal) {
  const socket = createConnection(path);
  socket.on("error", () => {});
  const abort = () => socket.destroy();
  signal?.addEventListener("abort", abort, { once: true });
  socket.setTimeout(6000, () => socket.destroy(Error("link timed out")));
  const input = createInterface({ input: socket });
  try {
    socket.write(JSON.stringify(command) + "\n");
    for await (const line of input) {
      const frame = JSON.parse(line);
      if (frame.error) throw Object.assign(Error(frame.error), { rejected: true });
      if (!frame.ping) yield frame;
    }
    throw Error("link closed");
  } finally {
    signal?.removeEventListener("abort", abort);
    input.close();
    socket.destroy();
  }
}

export async function request(path, command) {
  for await (const response of frames(path, command)) return response;
}

export function listen(path, handler) {
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(8000, () => socket.destroy());
    let buffer = "";
    function receive(chunk) {
      buffer += chunk;
      if (buffer.length > 16384) return socket.destroy();
      if (!buffer.includes("\n")) return;
      socket.off("data", receive);
      const send = (frame) => {
        if (socket.writableLength > 1024 * 1024) return socket.destroy();
        socket.write(JSON.stringify(frame) + "\n");
      };
      try {
        const close = handler(JSON.parse(buffer), send);
        if (close) {
          const ping = setInterval(() => send({ ping: true }), 1500);
          socket.once("close", () => {
            clearInterval(ping);
            close();
          });
        } else socket.end();
      } catch (error) {
        socket.end(JSON.stringify({ error: error.message }) + "\n");
      }
    }
    socket.on("data", receive);
  });
  return new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(path, () => accept(server));
  });
}
