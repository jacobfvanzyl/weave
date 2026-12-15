// Isolated local peer for a real Dispatcher. With --operations-only, the
// private stdin fixture drives Pi directly. Otherwise only clients admit work.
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
const clients = process.argv[4] !== "--operations-only";
const clientSecret = clients ? randomBytes(32).toString("base64url") : undefined;
const dir = await mkdtemp(join(tmpdir(), "weave-bridge-"));
const start = await runtimeFor(dir, {
  THREAD_ID: threadId,
  BUILD_HOST: hostId,
  BRIDGE_SECRET: secret,
  ...(clients ? { CLIENT_SECRET: clientSecret } : {}),
});
let runtime = start();
try {
  const { port } = await runtime.ready;
  const origin = "ws://127.0.0.1:" + port;
  const threads = await runtime.getDurableObjectNamespace("THREADS");
  let thread = threads.getByName(threadId);
  await mkdir(dispatcherDir, { recursive: true, mode: 0o700 });
  const grant = { threadId, hostId, origin, operations: ["build"], secret, clientSecret };
  await writeFile(join(dispatcherDir, "durable.json"), JSON.stringify(grant), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ threadId, origin }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { type, id, content, task, after } = JSON.parse(line);
    if (clients && ["submit", "answer", "cancel"].includes(type)) {
      console.log(JSON.stringify({ error: "Use the carried client connection" }));
      continue;
    }
    let result;
    switch (type) {
      case "restart":
        await runtime.dispose();
        runtime = start(Number(port));
        await runtime.ready;
        thread = (await runtime.getDurableObjectNamespace("THREADS")).getByName(threadId);
        result = true;
        break;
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
