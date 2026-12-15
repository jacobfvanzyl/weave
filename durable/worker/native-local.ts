// Paired app integration fixture. Write the grant before restarting the
// isolated Dispatcher. Neither its grant nor its device keys leave the test.
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runtimeFor } from "./runtime.ts";
import type { NativeThread } from "./native.ts";

const dir = process.argv[2];
const threadId = "wt-" + randomBytes(16).toString("base64url");
const clientSecret = randomBytes(32).toString("base64url");
const start = await runtimeFor(
  join(dir, "objects"),
  {
    THREAD_ID: threadId,
    DIRECTORY_ID: threadId,
    CLIENT_SECRET: clientSecret,
    BRIDGE_SECRET: randomBytes(32).toString("base64url"),
  },
  true,
);
const runtime = start();
try {
  const origin = "ws://127.0.0.1:" + (await runtime.ready).port;
  await writeFile(
    join(dir, "durable.json"),
    JSON.stringify({ threadId, origin, clientSecret, runtimeVersion: 2, directory: true }),
    { flag: "wx", mode: 0o600 },
  );
  console.log("ready");
  for await (const line of createInterface({ input: process.stdin })) {
    const { threadId: id, ended } = JSON.parse(line);
    const ns = await runtime.getDurableObjectNamespace("THREADS");
    const owner = ns.getByName(id) as unknown as Pick<NativeThread, "sessionEnded">;
    await owner.sessionEnded(ended);
  }
} finally {
  await runtime.dispose();
}
