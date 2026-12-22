// A trusted local verifier has two fixed sibling paths. Neither the command
// nor the other participant can choose paths or invoke a program.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, realpathSync, mkdirSync, openSync, closeSync, fsyncSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AttachmentRequest as Request, AttachmentResult as Result } from "@pandofs/contracts/attachment";

export type Bytes = AsyncIterable<Uint8Array>;
export type Guard = () => boolean;
// The remote stream broke before returning any part of a negotiation.
// A malformed response or a refused transfer is a different outcome.
export class InterruptedOffer extends Error {}
export interface Peer {
  run(request: Request, body?: Bytes): Promise<Result>;
  send(request: Request): Bytes;
}

export function check(ok: unknown, message = "Unverified directory"): asserts ok {
  if (!ok) throw Error(message);
}
export function allowed(checkGrant: Guard) {
  check(checkGrant(), "Directory access revoked");
}
export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const id = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

export function syncDirectory(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function privateDir(dir: string) {
  check(isAbsolute(dir));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = lstatSync(dir);
  check(s.isDirectory() && s.uid === process.getuid?.() && !(s.mode & 0o077), "Need a private directory");
  return realpathSync(dir);
}
export function rootID(path: string) {
  const s = lstatSync(path, { bigint: true });
  check(
    isAbsolute(path) && s.isDirectory() && realpathSync(path) === path && path !== dirname(path),
    "Directory was replaced",
  );
  return hash([path, s.dev, s.ino, s.birthtimeNs].join("\0"));
}
export function packet(value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value) + "\n");
  check(bytes.length <= 16 << 20, "Attachment message too large");
  return bytes;
}
export async function* guarded(bytes: Bytes, current: Guard, record?: (n: number) => void) {
  for await (const incoming of bytes) {
    for (let i = 0; i < incoming.length; i += 262144) {
      const b = incoming.subarray(i, i + 262144);
      allowed(current);
      record?.(b.length);
      yield b;
    }
  }
  allowed(current);
}
export async function result(stream: Bytes, request: Request): Promise<Result> {
  const pieces: Uint8Array[] = [];
  let n = 0;
  for await (const b of stream) {
    n += b.length;
    check(n <= 16 << 20, "Oversized application receipt");
    pieces.push(b);
  }
  const data = Buffer.concat(pieces);
  check(data.at(-1) === 10 && data.indexOf(10) === data.length - 1, "Missing application receipt");
  const r = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data)) as Result;
  check(r.version === 1 && r.operation === request.operation, "Unexpected attachment operation");
  return r;
}
export type Folder = { root: string; state: string; identity: string };
export function folder(root: string, state: string): Folder {
  check(dirname(root) === dirname(state) && root !== state);
  return { root, state, identity: rootID(root) };
}
export function destination(home: string, pair: string) {
  check(id(pair));
  const parent = privateDir(join(home, "copies", pair));
  const root = privateDir(join(parent, "work"));
  return folder(root, join(parent, "journal"));
}
export function helper(binary: string, where: Folder, current: Guard): Peer {
  async function* pipe(req: Request, body?: Bytes) {
    allowed(current);
    check(rootID(where.root) === where.identity);
    check(isAbsolute(binary) && lstatSync(binary).isFile(), "Missing directory verifier");
    const header = packet(req);
    const p = spawn(binary, [where.root, where.state], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
      cwd: dirname(where.root),
      timeout: 300000,
    });
    const closed = once(p, "close");
    void closed.catch(() => {});
    // Keep file names, machine paths and helper diagnostics off the wire.
    p.stderr.resume();
    const abort = () => {
      if (p.exitCode === null) p.kill("SIGKILL");
    };
    const writing = pipeline(
      Readable.from(
        (async function* () {
          allowed(current);
          yield header;
          if (body) yield* guarded(body, current);
        })(),
      ),
      p.stdin,
    );
    void writing.catch(abort);
    try {
      yield* guarded(p.stdout, current);
      const [[code]] = await Promise.all([closed, writing]);
      check(code === 0, "Directory verifier interrupted during " + req.kind);
      allowed(current);
      check(rootID(where.root) === where.identity);
    } finally {
      abort();
      await Promise.allSettled([closed, writing]);
    }
  }
  return {
    run: async (req, body) => {
      check(req.kind !== "send" && !!body === (req.kind === "receive"));
      return result(pipe(req, body), req);
    },
    send(req) {
      check(req.kind === "send");
      return pipe(req);
    },
  };
}
