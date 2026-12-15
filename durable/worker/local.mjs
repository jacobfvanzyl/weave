// Isolated local peer for a real Dispatcher. The person side uses stdin and
// stdout, never a public HTTP endpoint. Refuse to overwrite an existing grant.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runtimeFor } from "./runtime.mjs";

const [, , dispatcherDir, hostId] = process.argv;
if (!dispatcherDir || !hostId) throw new Error("Expected an isolated Dispatcher directory and a Host ID");
const threadId = "wt-" + randomBytes(16).toString("base64url");
const secret = randomBytes(32).toString("base64url");
const dir = await mkdtemp(join(tmpdir(), "weave-bridge-"));
const start = await runtimeFor(dir, { THREAD_ID: threadId, BUILD_HOST: hostId, BRIDGE_SECRET: secret });
const runtime = start();
try {
  const { port } = await runtime.ready;
  const origin = "ws://127.0.0.1:" + port;
  const threads = await runtime.getDurableObjectNamespace("THREADS");
  const thread = threads.getByName(threadId);
  await mkdir(dispatcherDir, { recursive: true, mode: 0o700 });
  const grant = { threadId, hostId, origin, operations: ["build"], secret };
  await writeFile(join(dispatcherDir, "durable.json"), JSON.stringify(grant), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ threadId, origin }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { type, id, content, task, after } = JSON.parse(line);
    let result;
    switch (type) {
      case "waiting":
        result = await thread.collectorWaiting();
        break;
      case "submit":
        result = await thread.submit(id, content);
        break;
      case "read":
        result = await thread.read(after);
        break;
      case "answer":
        result = await thread.answer(task, content);
        break;
      case "cancel":
        result = await thread.cancel();
        break;
      default:
        throw new Error("Unknown request");
    }
    console.log(JSON.stringify(result ?? null));
  }
} finally {
  await runtime.dispose();
  await rm(dir, { recursive: true, force: true });
}
