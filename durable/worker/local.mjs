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
// Each placement reserves one fresh ID and two independent channel keys.
// A second Host can be authorized explicitly, never via a client-supplied URL.
const placement = process.argv[4] === "--placements";
const hosts = placement ? [hostId, ...process.argv.slice(5)] : [hostId];
if (hosts.length > 4 || new Set(hosts).size !== hosts.length)
  throw new Error("Expected up to four distinct Hosts");
const clients = process.argv[4] !== "--operations-only";
const random = () => randomBytes(32).toString("base64url");
const grants = hosts.flatMap((hostId) =>
  Array.from({ length: placement ? 8 : 1 }, () => ({
    threadId: "wt-" + randomBytes(16).toString("base64url"),
    hostId,
    operations: ["build"],
    secret: random(),
    clientSecret: clients ? random() : undefined,
  })),
);
const { threadId } = grants[0];
const bindings = grants.map(({ threadId, hostId, secret, clientSecret }) => ({
  THREAD_ID: threadId,
  BUILD_HOST: hostId,
  BRIDGE_SECRET: secret,
  ...(clients ? { CLIENT_SECRET: clientSecret } : {}),
}));
const dir = await mkdtemp(join(tmpdir(), "weave-bridge-"));
const start = await runtimeFor(dir, placement ? { PLACEMENTS: JSON.stringify(bindings) } : bindings[0]);
let runtime = start();
try {
  const { port } = await runtime.ready;
  const origin = "ws://127.0.0.1:" + port;
  const threads = await runtime.getDurableObjectNamespace("THREADS");
  let thread = threads.getByName(threadId);
  await mkdir(dispatcherDir, { recursive: true, mode: 0o700 });
  const configured = grants.map((grant) => ({ ...grant, origin }));
  const grant = placement ? configured : configured[0];
  await writeFile(join(dispatcherDir, "durable.json"), JSON.stringify(grant), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(placement ? { hosts, origin } : { threadId, origin }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { type, id, content, task, after } = JSON.parse(line);
    if ((placement && type !== "restart") || (clients && ["submit", "answer", "cancel"].includes(type))) {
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
