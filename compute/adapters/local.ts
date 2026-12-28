import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { arch, platform } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Description, Launch, Machine, Page, Remote } from "../contract/machine.ts";
import type { Output, Size } from "../contract/index.ts";

const count = z.int().nonnegative();
export const receipt = z.object({
  id: z.uuid(),
  socket: z.string().regex(/^\/tmp\/compute-[\w-]+\/ctl$/),
  stdout: count,
  stderr: count,
  frames: z
    .array(z.object({ stream: z.enum(["stdout", "stderr", "terminal"]), offset: count, data: z.base64() }))
    .max(512),
  exit: z
    .union([z.object({ kind: z.literal("exited"), code: count }), z.object({ kind: z.literal("cancelled") })])
    .nullable(),
});
export function privateDir(root: string) {
  if (!isAbsolute(root)) throw Error("Use an absolute state path");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.())
    throw Error("State requires an owner-only directory");
  return realpathSync(root);
}
export function installation(root: string) {
  const file = join(privateDir(root), "installation");
  try {
    writeFileSync(file, crypto.randomUUID(), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return z.uuid().parse(readFileSync(file, "utf8"));
}
type Options = {
  id: string;
  root: string;
  binary: string;
  // Trusted resolver on this machine, never a path from a network request.
  directory?: (ref: string) => string;
};
export const origin = (process: string): Remote => ({ process, stdout: 0, stderr: 0 });
export class LocalMachine implements Machine {
  readonly description: Description;
  readonly #state: string;
  readonly #options: Options;
  constructor(o: Options) {
    if (!isAbsolute(o.binary)) throw Error("Missing supervisor");
    this.#options = o;
    this.#state = privateDir(o.root);
    this.description = {
      id: o.id,
      identity: installation(this.#state),
      wake: "never",
      lifetime: "permanent",
      capabilities: {
        os: platform() === "darwin" ? "macos" : platform(),
        arch: arch() === "arm64" ? "aarch64" : arch() === "x64" ? "x86_64" : arch(),
        tools: ["sh"],
      },
      terminal: true,
      directories: !!o.directory,
      price: { runMicros: 0, warmMinuteMicros: 0 },
    };
  }
  online() {
    return true;
  }
  async acquire() {
    if (installation(this.#state) !== this.description.identity) throw Error("Computer changed");
  }
  async release() {}
  async close() {}
  #stateOf(id: string) {
    const file = join(this.#state, "runs", z.uuid().parse(id), "state.json");
    const r = receipt.parse(JSON.parse(readFileSync(file, "utf8")));
    if (r.id !== id) throw Error("Session mismatch");
    return r;
  }
  async lookup(id: string) {
    try {
      this.#stateOf(id);
      return origin(id);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  async start(launch: Launch) {
    const id = z.uuid().parse(launch.id);
    const cwd = launch.directory
      ? this.#options.directory?.(launch.directory)
      : privateDir(join(this.#state, "work"));
    if (!cwd || !isAbsolute(cwd) || realpathSync(cwd) !== cwd) throw Error("Unchecked working directory");
    const { dev, ino } = lstatSync(cwd, { bigint: true });
    const run = join(privateDir(join(this.#state, "runs")), id);
    mkdirSync(run, { mode: 0o700 });
    const argv = "argv" in launch ? launch.argv : ["/bin/sh", "-c", launch.script];
    const child = spawn(this.#options.binary, ["__supervise"], {
      cwd: run,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: {
        PATH: process.env.PATH,
        LANG: "en_US.UTF-8",
        HOME: privateDir(join(this.#state, "home")),
        TERM: "xterm-256color",
      },
    });
    let failed = false;
    child.once("error", () => {
      failed = true;
    });
    child.stdin.on("error", () => {
      failed = true;
    });
    child.stdin.end(
      JSON.stringify({
        argv,
        id,
        cwd,
        dev: String(dev),
        ino: String(ino),
        size: launch.size,
        deadline: launch.deadline,
      }),
    );
    child.unref();
    const end = Date.now() + 5000;
    do {
      if (await this.lookup(id)) return origin(id);
      if (failed || child.exitCode !== null || child.signalCode !== null) break;
      await sleep(12);
    } while (Date.now() < end);
    throw Error("Unconfirmed supervisor");
  }
  async read(remote: Readonly<Remote>): Promise<Page> {
    const r = this.#stateOf(remote.process);
    return supervisorPage(remote, r);
  }
  async #control(remote: Remote, control: object) {
    const state = this.#stateOf(remote.process);
    if (state.exit) throw Error("Command exited");
    await new Promise<void>((resolve, reject) => {
      let reply = "";
      const c = createConnection(state.socket, () => c.end(JSON.stringify(control)));
      c.setTimeout(2000, () => c.destroy(Error("No control acknowledgement")));
      c.on("data", (b) => (reply += String(b)));
      c.once("error", reject);
      c.once("end", () => (reply === "ok" ? resolve() : reject(Error("Command control unconfirmed"))));
    });
  }
  stop(r: Remote) {
    return this.#control(r, { kind: "stop" });
  }
  write(r: Remote, data: Uint8Array) {
    return this.#control(r, { kind: "write", data: Buffer.from(data).toString("base64") });
  }
  resize(r: Remote, size: Size) {
    return this.#control(r, { kind: "resize", size });
  }
}

export function supervisorPage(remote: Readonly<Remote>, r: z.infer<typeof receipt>): Page {
  if (r.id !== remote.process) throw Error("Session mismatch");
  const next = { ...remote };
  const output: Output[] = [];
  let gap = false;
  for (const f of r.frames) {
    const k = f.stream === "stderr" ? "stderr" : "stdout";
    const b = Buffer.from(f.data, "base64");
    if (next[k] < f.offset) gap = true;
    const bytes = b.subarray(Math.max(next[k] - f.offset, 0));
    if (bytes.length) output.push({ stream: f.stream, bytes });
    next[k] = Math.max(next[k], f.offset + b.length);
  }
  for (const k of ["stdout", "stderr"] as const) {
    if (next[k] > r[k]) throw Error("Missing output evidence");
    if (next[k] < r[k]) gap = true;
    next[k] = r[k];
  }
  return { next, output, gap, exit: r.exit ?? undefined };
}
