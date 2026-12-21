import { readFileSync, closeSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { serve, client } from "./socket.ts";
import { identify } from "./embedding.ts";
import { display, follow } from "./viewer.ts";
const [, , mode, binary] = process.argv;
process.umask(0o077);
async function run() {
  if (mode === "daemon") return serve(binary, false);
  if (mode !== "client" || !binary) throw Error("Use the compute CLI");
  const { json, action: a } = JSON.parse(readFileSync(3, "utf8"));
  closeSync(3);
  if (a.kind === "serve") return serve(binary, true);
  if (a.kind === "identify") return display(await identify(binary, a.computer), true);
  if (a.kind === "connect") {
    await identify(binary, a.computer, a.url, resolve(a.keyFile));
    return;
  }
  const call = client(binary);
  if (a.kind === "mcp")
    return (await import("./mcp.ts")).mcp(call, a.here ? realpathSync(".") : undefined, a.terminalControl);
  if (a.kind === "follow") {
    process.exitCode = await follow(call, a.id, { ...a, json });
    return;
  }
  if (a.kind === "exec" || a.kind === "shell") {
    const shell = a.kind === "shell";
    const pty = shell || a.pty;
    const interactive = pty && !json && !a.detach;
    if (interactive && (!process.stdin.isTTY || !process.stdout.isTTY))
      throw Error("Use --detach to start a PTY without a terminal");
    const key = a.key ?? crypto.randomUUID();
    if (!a.key) console.error("Command key " + key);
    const r = await call({
      kind: "exec",
      computer: a.computer,
      key,
      pty,
      argv: shell ? ["/bin/sh", "-i"] : a.argv?.length ? a.argv : undefined,
      script: a.script ?? undefined,
      here: a.here ? realpathSync(".") : undefined,
      continuous: a.continuous,
      hosted: a.tree ? { tree: a.tree, revision: a.revision, revisionId: a.revisionId } : undefined,
    });
    if (a.detach || (pty && json)) return display(r, json);
    if (!json) console.error("Command " + r.info.id + (interactive ? " · Ctrl-] detaches" : ""));
    process.exitCode = await follow(call, r.info.id, { json, interactive });
    return;
  }
  if (a.kind === "history") a.kind = "commands";
  if ("key" in a) a.key ??= crypto.randomUUID();
  display(await call(a), json);
}
try {
  await run();
} catch (e) {
  const detail =
    e instanceof z.ZodError
      ? "Invalid Compute configuration"
      : e instanceof Error
        ? e.message
        : "Unknown error";
  console.error("compute: " + detail);
  process.exitCode = 1;
}
