// A real isolated Python helper driven through Sprites' stdin/stdout frames.
// The only executable here is our checked-in helper. No project command runs.
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Socket } from "../../../compute/engine/sprites/api.ts";
import { bootstrapReplica, stream, type ReplicaSession } from "../../../compute/engine/sprites/stream.ts";

export const source = readFileSync(import.meta.dirname + "/../replica/replica.py", "utf8");
export function python(cwd: string, receive: (output: Buffer) => void, inspect?: (frame: Buffer) => void) {
  const child = spawn("python3", ["-I", "-S", "-u", "-c", bootstrapReplica], {
    cwd,
    env: { PATH: process.env.PATH },
    stdio: "pipe",
  });
  child.on("error", () => receive(Buffer.from([3, 1])));
  child.stdin.on("error", () => {});
  child.stdout.on("data", (data: Buffer) => {
    // Deliberately split the length prefix and JSON/body boundary.
    for (const chunk of [data.subarray(0, 3), data.subarray(3)]) {
      if (chunk.length) receive(Buffer.concat([Buffer.from([1]), chunk]));
    }
  });
  child.stderr.on("data", (message: Buffer) => {
    if (process.env.WEAVE_TEST_HELPER_TRACE === "1") process.stderr.write(message);
    receive(Buffer.from([2, 1]));
  });
  child.once("close", (code) => receive(Buffer.from([3, code ?? 1])));
  return {
    send(frame: Buffer) {
      inspect?.(frame);
      if (frame[0] === 4) return child.stdin.end();
      if (frame[0] !== 0) throw Error("Invalid input");
      child.stdin.write(frame.subarray(1));
    },
    end() {
      if (child.exitCode === null) child.kill();
    },
  };
}
export function privateSession(
  cwd: string,
  onFrame?: (frame: Buffer) => void,
  onReply?: (frame: Buffer) => void,
): ReplicaSession {
  return async (use) => {
    const emitter = new EventEmitter();
    const peer = python(
      cwd,
      (data) => {
        onReply?.(data);
        emitter.emit("message", data, true);
      },
      onFrame,
    );
    const socket = Object.assign(emitter, { readyState: 1, send: peer.send, terminate: peer.end }) as Socket;
    const ready = Buffer.from(JSON.stringify({ type: "session_info", session_id: "test-1", tty: false }));
    queueMicrotask(() => emitter.emit("message", ready, false));
    return stream(socket, source, new AbortController().signal, use);
  };
}
