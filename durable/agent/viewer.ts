#!/usr/bin/env node
// Surface-only distribution. No account, model, workspace or service code.
import { join } from "node:path";
import { z } from "zod";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { forward, readProfile, rexRoute } from "./rex.ts";
import { effort as level } from "./settings.ts";
import { runTui } from "./tui.ts";
import { safe } from "./presentation.ts";

process.umask(0o077);
async function main() {
  const [command, directory, ...args] = process.argv.slice(2);
  if (!directory) throw Error("Usage  viewer.mjs forward|status|list|new|attach ROUTE_DIRECTORY [arguments]");
  const config = readProfile(directory);
  if (command === "check" && !args.length) {
    // Load the addon without touching the user's pasteboard.
    if (process.platform === "darwin" && !getNativeClipboard())
      throw Error("Pi clipboard helper unavailable");
    return;
  }
  if (command === "forward" && !args.length) {
    process.exitCode = await forward(directory, config);
    return;
  }
  const route = rexRoute(directory, config);
  if (command === "attach") {
    const [id, project] = z
      .tuple([z.string().regex(/^wt-d_[a-zA-Z0-9_-]{20}$/), z.string().optional()])
      .parse(args);
    return runTui(id, route, { project, location: config.location, directory: join(directory, "local") });
  }

  const client = await route.open();
  try {
    if (command === "status" && !args.length) return console.log(JSON.stringify(await client.status()));
    if (command === "list" && !args.length) return console.log(JSON.stringify(await client.list()));
    if (command === "new") {
      const [path, effort, mode] = z
        .tuple([z.string().startsWith("/"), level, z.enum(["yolo", "review", "read-only"])])
        .parse(args);
      if (!(await client.status()).ready) throw Error("Weave Agent is not ready.");
      // Creation is deliberately one-shot, including on loss of the reply.
      const id = await client.create(path, { effort, review: mode === "review" }, mode === "read-only");
      console.log(id);
      return;
    }
    throw Error("Invalid viewer arguments");
  } finally {
    client.close();
  }
}

main().catch((error) => {
  process.exitCode = 1;
  console.error(
    error instanceof Error && error.name === "Error"
      ? safe(error.message)
      : "Invalid or unavailable Weave Agent route",
  );
});
