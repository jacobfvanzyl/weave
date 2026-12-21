// A private, non-TTY exec. One request at a time gives backpressure in
// both directions. No file contents or command text in the URL or logs.
import { Buffer } from "node:buffer";
import type { Socket } from "./api.ts";

export const blockSize = 4 << 20;
const headerSize = 1 << 20;
const prefix = 8;
export type Packet = { value: unknown; body: Buffer };
export type Talk = (header: object, body?: Uint8Array) => Promise<Packet>;
export type ReplicaSession = <T>(use: (talk: Talk) => Promise<T>) => Promise<T>;

// Run the fixed helper from stdin, leaving stdin available for framing.
// Python isolated mode excludes the working directory and user modules.
export const bootstrapReplica =
  "import sys;stream=sys.stdin.buffer;exec(compile(stream.read(int(stream.readline(8))),'<replica>','exec'))";

function packet(header: object, body: Uint8Array) {
  const data = Buffer.from(JSON.stringify(header));
  if (data.length > headerSize || body.length > blockSize) throw Error("Replica page too large");
  const head = Buffer.alloc(prefix);
  head.writeUInt32BE(data.length, 0);
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, data, body]);
}

// Sprite frames may split any byte of a prefix or combine it with the
// entire result. Reject unsolicited output, stderr and unconfirmed exits.
export async function stream<T>(
  socket: Socket,
  source: string,
  signal: AbortSignal,
  use: (talk: Talk) => Promise<T>,
) {
  let exited = false;
  let failure: Error | undefined;
  let wait: ((value: Packet) => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let state: "opening" | "active" | "closing" = "opening";
  const header = Buffer.alloc(prefix);
  let response: Buffer | undefined;
  let received = 0;
  function fail() {
    if (exited || failure) return;
    failure = Error("Unconfirmed replica exchange");
    clearTimeout(timeout);
    reject?.(failure);
    socket.terminate();
  }
  function send(bytes: Buffer) {
    for (let start = 0; start < bytes.length; start += 65536) {
      socket.send(Buffer.concat([Buffer.from([0]), bytes.subarray(start, start + 65536)]));
    }
  }
  function next(run?: () => void) {
    if (failure) return Promise.reject<Packet>(failure);
    if (wait || exited) throw Error("Invalid replica exchange");
    return new Promise<Packet>((ok, bad) => {
      wait = ok;
      reject = bad;
      timeout = setTimeout(fail, 120000);
      try {
        run?.();
      } catch {
        fail();
      }
    });
  }
  function reply(value: unknown, body = Buffer.alloc(0) as Buffer) {
    if (!wait) return fail();
    const ok = wait;
    clearTimeout(timeout);
    wait = reject = undefined;
    response = undefined;
    received = 0;
    ok({ value, body });
  }
  function data(bytes: Buffer) {
    while (received < prefix) {
      const n = bytes.copy(header, received, 0, Math.min(bytes.length, prefix - received));
      received += n;
      if (received !== prefix) return;
      const json = header.readUInt32BE(0);
      const raw = header.readUInt32BE(4);
      bytes = bytes.subarray(n);
      if (!json && !raw) {
        // A busy disk scan can take minutes. An explicit progress frame
        // refreshes inactivity only. The exec deadline remains absolute.
        clearTimeout(timeout);
        timeout = setTimeout(fail, 120000);
        received = 0;
        if (!bytes.length) return;
        continue;
      }
      if (!json || json > headerSize || raw > blockSize) return fail();
      response = Buffer.alloc(json + raw);
    }
    if (!response || bytes.length > response.length - (received - prefix)) return fail();
    received += bytes.copy(response, received - prefix);
    if (received === prefix + response.length) {
      const at = header.readUInt32BE(0);
      const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        response.subarray(0, at),
      );
      reply(JSON.parse(value), response.subarray(at));
    }
  }

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", fail, { once: true });
    socket.once("error", fail);
    socket.once("close", fail);
    socket.on("unexpected-response", fail);
    socket.on("message", (bytes, binary) => {
      try {
        if (!wait || failure || exited) return fail();
        if (state === "opening") {
          const info = binary ? null : JSON.parse(bytes.toString("utf8"));
          if (
            info?.type !== "session_info" ||
            info.tty !== false ||
            typeof info.session_id !== "string" ||
            !/^[a-zA-Z0-9_-]{1,256}$/.test(info.session_id)
          )
            return fail();
          state = "active";
          reply(null);
        } else if (state === "active" && binary && bytes[0] === 1 && bytes.length > 1) {
          data(bytes.subarray(1));
        } else if (state === "closing" && binary && bytes.length === 2 && bytes[0] === 3 && !bytes[1]) {
          exited = true;
          reply(null);
        } else fail();
      } catch {
        fail();
      }
    });
    await next();
    const start = Buffer.from(source);
    if (start.length > headerSize) throw Error("Invalid replica helper");
    send(Buffer.concat([Buffer.from(String(start.length) + "\n"), start]));
    const result = await use((request, body = Buffer.alloc(0)) => next(() => send(packet(request, body))));
    state = "closing";
    await next(() => socket.send(Buffer.from([4])));
    return result;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", fail);
    socket.terminate();
  }
}
