import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { connect } from "./client.ts";
import { endpoint } from "./wire.ts";

const uuid = z.uuid();
const absolute = z
  .string()
  .refine(isAbsolute)
  .refine((value) => !/[:\p{Cc}]/u.test(value));
const profile = z.strictObject({
  rex: absolute,
  server: z.string().regex(/^https:\/\/[a-z0-9.-]+\.ts\.net(:[0-9]+)?$/i),
  host: uuid,
  owner: uuid,
  session: uuid,
  location: z.string().min(1).max(100),
  remote: absolute,
});
export type RexProfile = z.infer<typeof profile>;

export function readProfile(directory: string) {
  endpoint(directory);
  const file = join(directory, "route.json");
  const info = lstatSync(file);
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.nlink !== 1)
    throw Error("Expected a private Rex route");
  return profile.parse(JSON.parse(readFileSync(file, "utf8")));
}

// One local forward per installation. A view is disposable, and neither
// its lifetime nor the remote tunnel Session is the lifetime of a Thread.
export function rexRoute(directory: string, config: RexProfile) {
  return { owner: config.owner, open: (signal?: AbortSignal) => connect(directory, config.owner, signal) };
}

export async function forward(directory: string, config: RexProfile) {
  const socket = endpoint(directory);
  if (/[:\p{Cc}]/u.test(socket) || !isAbsolute(socket)) throw Error("Invalid forward path");
  const { rex, host, server, session, remote } = config;
  const flags = ["--autostart=false", "--timeout", "8s", "-S", server];
  const call = async (name: string, args: object = {}) => {
    const { stdout } = await promisify(execFile)(rex, [...flags, "api", "call", name, JSON.stringify(args)], {
      timeout: 12_000,
    });
    return JSON.parse(stdout);
  };
  if ((await call("server.status")).host_id !== host) throw Error("Unexpected Rex host");
  const label = "weave-agent-" + session;
  const sessions: { label: string; session_id: string }[] = (await call("session.list")).sessions ?? [];
  const matching = sessions.filter((s) => s.label === label);
  if (matching.length > 1) throw Error("Ambiguous Rex tunnel Session");
  const id = (matching[0] ?? (await call("session.create", { label }))).session_id;
  if (typeof id !== "string" || !id) throw Error("Missing Rex tunnel Session");
  const view = await call("session.view", { session_id: id });
  // Rex omits the windows field when the last window is gone. Check the
  // Session again here in case it was renamed or replaced after the list.
  if (
    view.session_id !== id ||
    view.label !== label ||
    (view.windows !== undefined && (!Array.isArray(view.windows) || view.windows.length))
  )
    throw Error("Expected a dedicated Rex Session without windows");
  const proc = spawn(rex, [...flags, "forward", "new", "-s", id, "-L", socket + ":" + remote], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  const stop = () => {
    proc.kill("SIGTERM");
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    // Rex itself reconnects a live tunnel. A supervisor restarts us if a
    // Session disappears and a fresh host identity check is required.
    const [code] = await once(proc, "exit");
    return code ?? 1;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
