// Image-only entry point. Keep the connection, never a verifier's file
// descriptors, lock or authority, across operations.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import type { Channel } from "../../adapters/channel.ts";
import { maxReply, SandboxPipe } from "./pipe.ts";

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

// Keep the supervisor detached. A lost response is reconciled by command
// ID, never by reissuing a launch, terminal write, resize or cancellation.
function control(request: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      "/usr/local/libexec/sandbox-control",
      [],
      {
        env: {},
        cwd: "/",
        encoding: "buffer",
        maxBuffer: maxReply,
        timeout: 30000,
      },
      (error, data) => (error ? reject(error) : resolve(data)),
    );
    child.stdin!.on("error", reject).end(request);
  });
}

const pipe = new SandboxPipe(process.stdin, process.stdout, verify, control);
