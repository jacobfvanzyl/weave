// Image-only entry point. Keep the connection, never a verifier's file
// descriptors, lock or authority, across operations.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import type { Channel } from "../../adapters/channel.ts";
import { DirectoryPipe } from "./pipe.ts";

const verify: Channel = async function* (ref, body, current) {
  if (!current() || !/^[0-9a-f]{64}$/.test(ref)) throw Error("Invalid attachment");
  const child = spawn("/usr/bin/timeout", ["-k", "3s", "300s", "/usr/local/libexec/compute-directory", ref], {
    env: {},
    cwd: "/",
    stdio: ["pipe", "pipe", "ignore"],
  });
  const done = once(child, "close");
  const writing = pipeline(body, child.stdin);
  const abort = () => child.kill();
  pipe.once("close", abort);
  void writing.catch(abort);
  void done.catch(abort);
  try {
    yield* child.stdout;
    const [[code]] = await Promise.all([done, writing]);
    if (code !== 0 || !current()) throw Error("Directory verifier interrupted");
  } finally {
    pipe.off("close", abort);
    if (child.exitCode === null) abort();
    await Promise.allSettled([done, writing]);
  }
};

const pipe = new DirectoryPipe(process.stdin, process.stdout, verify);
