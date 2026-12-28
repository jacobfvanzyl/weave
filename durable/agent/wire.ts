// Private owner socket only. Thread frames and receipts remain native v2.
import { lstatSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { Cursor, Frame, ResourceResult } from "../../protocol/thread/v2.ts";
import type { Options, Benchmark } from "./settings.ts";
import type { Inference } from "../native/types.ts";

export type Request =
  | { kind: "status" | "list" }
  | {
      kind: "create";
      path: string;
      config: Partial<Options>;
      benchmark?: Benchmark;
      readOnly: boolean;
      review?: boolean;
      key: string;
    }
  | { kind: "frame"; frame: Frame; queuedOnly?: boolean }
  | { kind: "review"; requestId: string }
  | { kind: "inspect"; cursor: Cursor; page?: number }
  | { kind: "modelOptions" }
  | { kind: "chooseModel"; generation: string; revision: number; choice: Inference }
  | { kind: "receipt"; generation: string; key: string; hash: string }
  | { kind: "usage" };

export type Detail = { page?: number; firstChange?: number; pages?: number } & (
  | { kind: "shell"; command?: string; output?: string }
  | Extract<ResourceResult, { kind: "edit" }>
);

export function endpoint(path: string) {
  const info = lstatSync(path);
  const file = join(path, "agent.sock");
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077 ||
    Buffer.byteLength(file) > 102
  )
    throw Error("Expected a short, private service directory");
  return file;
}

export function write(socket: Socket, message: unknown) {
  if (socket.destroyed || socket.writableLength > 8 * 1024 * 1024) return socket.destroy();
  socket.write(JSON.stringify(message) + "\n");
}

export async function* read(socket: Socket, limit: number) {
  let buffer = "";
  for await (const chunk of socket.setEncoding("utf8")) {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      if (i > limit) throw Error("Oversized message");
      const message = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      yield message;
    }
    if (buffer.length > limit) throw Error("Oversized message");
  }
}
