import { open, constants } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { dispatcher } from "./channel.ts";
import { gateway, singleThread } from "./gateway.ts";

const settings = z.strictObject({
  socket: z.string().refine(isAbsolute),
  port: z.number().int().min(0).max(65535),
  threadId: z.string().regex(/^wt-[A-Za-z0-9_-]+$/),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

async function read(path: string) {
  const file = await open(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const meta = await file.stat();
    if (!meta.isFile() || meta.size > 8192 || meta.mode & 0o077 || meta.uid !== process.getuid?.())
      throw Error("Expected a private configuration");
    return settings.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
}

try {
  const options = await read(process.argv[2]);
  const server = gateway(dispatcher(options.socket), singleThread(options.threadId, options.token));
  server.on("error", () => {
    console.error("Could not start the loopback AG-UI gateway.");
    process.exitCode = 1;
  });
  server.listen(options.port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string") console.log("http://127.0.0.1:" + address.port + "/v1/ag-ui");
  });
} catch {
  // Parse diagnostics can include input fields. Never print the grant.
  console.error("Expected a private gateway config file. See durable/ag-ui/README.md.");
  process.exitCode = 1;
}
