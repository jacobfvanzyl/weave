// Git operates only on trusted, explicitly selected sources and fresh recovery
// directories. Do not inherit the person's login, worktree, index or hooks.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
export const decode = (bytes: Buffer) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const flags = [
  "--no-optional-locks",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "http.followRedirects=false",
];
function options(cwd: string) {
  return {
    cwd,
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "https:file",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_ATTR_NOSYSTEM: "1",
    },
  };
}

export async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await run("git", [...flags, ...args], {
      ...options(cwd),
      encoding: "buffer",
      maxBuffer: 32 << 20,
    });
    return decode(stdout);
  } catch {
    // The underlying error includes argv, config or server output.
    throw Error("Git import failed. Check the repository, ref and file names.");
  }
}

// Stream pack bytes directly between Git and a private file. The only
// input to pack-objects is our complete list of approved object names.
export async function gitPack(cwd: string, path: string, objects?: string[]) {
  const file = await open(path, objects ? "wx" : "r", 0o600);
  try {
    const args = objects
      ? [
          "pack-objects",
          "--stdout",
          "--threads=1",
          "--no-reuse-delta",
          "--no-reuse-object",
          "--window=0",
          "--compression=6",
        ]
      : ["index-pack", "--stdin"];
    const child = spawn("git", [...flags, ...args], {
      ...options(cwd),
      stdio: objects ? ["pipe", file.fd, "ignore"] : [file.fd, "ignore", "ignore"],
    });
    const closed = once(child, "close");
    if (objects) {
      child.stdin!.on("error", () => child.kill());
      child.stdin!.end(objects.join("\n") + "\n");
    }
    const [status] = await closed;
    if (status !== 0) throw Error("Git pack failed");
  } catch {
    throw Error("Unable to preserve or restore the approved Git objects.");
  } finally {
    await file.close();
  }
}
