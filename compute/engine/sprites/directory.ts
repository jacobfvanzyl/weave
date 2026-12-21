// A private helper installed by the owner. Its path, UID and allowed
// arguments are fixed in the image. No payload or shell in the URL.
import type { Socket } from "./api.ts";
type Bytes = AsyncIterable<Uint8Array>;
export function verifier(ref: string) {
  if (!/^[a-f0-9]{64}$/.test(ref)) throw Error("Invalid directory reference");
  return [
    "/usr/bin/sudo",
    "-n",
    "--",
    "/usr/bin/env",
    "-i",
    "/usr/bin/timeout",
    "--kill-after=3s",
    "300s",
    "/usr/local/libexec/compute-directory",
    ref,
  ];
}
export async function* exchangeDirectory(
  socket: Socket,
  input: Bytes,
  current: () => boolean,
  signal: AbortSignal,
) {
  let started = false,
    ended = false,
    exited = false,
    failed = false;
  const queue: Buffer[] = [];
  let bytes = 0,
    paused = false,
    wake = Promise.withResolvers<void>();
  const notify = () => {
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  function fail() {
    if (exited || failed) return;
    failed = true;
    notify();
    socket.terminate();
  }
  function check() {
    if (failed || signal.aborted || !current()) throw Error("Unverified directory exchange");
  }
  async function write() {
    while (!started) {
      check();
      await wake.promise;
    }
    for await (const b of input) {
      for (let i = 0; i < b.length; i += 65536) {
        while ((socket.bufferedAmount ?? 0) > 1048576) {
          check();
          await new Promise((resolve) => setTimeout(resolve, 4));
        }
        check();
        socket.send(Buffer.concat([Buffer.from([0]), b.subarray(i, i + 65536)]));
      }
    }
    check();
    ended = true;
    socket.send(Buffer.from([4]));
  }
  const timeout = setTimeout(fail, 305000);
  signal.addEventListener("abort", fail, { once: true });
  socket.once("error", fail);
  socket.once("close", fail);
  socket.on("unexpected-response", fail);
  socket.on("message", (b, binary) => {
    try {
      check();
      if (!started) {
        const info = binary ? null : JSON.parse(b.toString("utf8"));
        if (
          info?.type !== "session_info" ||
          info.tty !== false ||
          typeof info.session_id !== "string" ||
          !/^[a-zA-Z0-9_-]{1,256}$/.test(info.session_id)
        )
          return fail();
        started = true;
      } else if (binary && b[0] === 1 && b.length > 1 && !exited) {
        bytes += b.length - 1;
        if (bytes > 16 << 20) return fail();
        queue.push(b.subarray(1));
        if (bytes >= 4 << 20 && socket.pause) {
          socket.pause();
          paused = true;
        }
      } else if (ended && binary && b.length === 2 && b[0] === 3 && b[1] === 0) exited = true;
      else return fail();
      notify();
    } catch {
      fail();
    }
  });
  const sent = write();
  void sent.catch(fail);
  try {
    for (;;) {
      check();
      const chunk = queue.shift();
      if (chunk) {
        bytes -= chunk.length;
        if (paused && bytes < 2 << 20) {
          socket.resume?.();
          paused = false;
        }
        yield chunk;
      } else if (exited) break;
      else await wake.promise;
    }
    await sent;
    check();
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", fail);
    failed = true;
    notify();
    socket.terminate();
  }
}
