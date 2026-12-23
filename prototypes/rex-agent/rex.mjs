import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { check, directory, request, uuid } from "./wire.mjs";

const flags = (server) => ["--autostart=false", "--timeout", "2s", "-S", server];
async function api(server, method, args = {}) {
  const { stdout } = await promisify(execFile)(
    "rex",
    [...flags(server), "api", "call", method, JSON.stringify(args)],
    { timeout: 4000 },
  );
  return JSON.parse(stdout);
}

async function resolvePeer(host) {
  check(uuid(host.host_id), "need a pinned Rex host ID");
  for (const server of host.endpoints || []) {
    if (!server.startsWith("unix:///")) continue;
    try {
      const status = await api(server, "server.status");
      if (status.host_id === host.host_id) return { server, ...status };
    } catch {
      /* try the next Rex endpoint */
    }
  }
  throw Error("unreachable or wrong Rex host");
}

export async function discover(home, server) {
  const local = { label: "here", path: home + "/owner" };
  let hosts = [];
  if (server) {
    try {
      const [status, list] = await Promise.all([api(server, "server.status"), api(server, "hosts.list")]);
      local.rex = status.host_id;
      hosts = list.hosts || [];
    } catch {
      local.warning = "Rex directory unavailable";
    }
  }
  return Promise.all(
    [local, ...hosts].map(async (entry) => {
      const route = entry === local ? entry : { label: entry.label, rex: entry.host_id };
      if (entry !== local) {
        try {
          await resolvePeer(entry);
        } catch {
          return { ...route, error: "Rex unreachable or identity mismatch" };
        }
        route.path = home + "/" + entry.host_id;
        if (!existsSync(route.path)) return { ...route, error: "Rex reachable, forward absent" };
      }
      try {
        const catalog = await request(route.path, { op: "catalog" });
        check(uuid(catalog.owner), "bad identity");
        const { owner, name, hostname, platform, projects, threads, capabilities } = catalog;
        check(
          threads.every((t) => t.ref.startsWith(owner + "/")),
          "foreign Thread",
        );
        return { ...route, owner, name, hostname, platform, projects, threads, capabilities };
      } catch {
        return { ...route, error: "Agent unavailable" };
      }
    }),
  );
}

// One explicitly trusted Rex host. SSH carries only Rex itself. No direct
// Agent connection and no credentials in the layout or the Rex host list.
async function forward(home, server, label, remote, reverse) {
  check(/^\/[\w./-]+$/.test(remote), "absolute private remote directory required");
  const host = (await api(server, "hosts.list")).hosts.find((h) => h.label === label);
  check(host, "unknown Rex host");
  const peer = await resolvePeer(host);
  const name = "weave-" + (await api(server, "server.status")).host_id;
  const sessions = (await api(peer.server, "session.list")).sessions || [];
  const { session_id } =
    sessions.find((s) => s.label === name) || (await api(peer.server, "session.create", { label: name }));
  const args = [
    ...flags(peer.server),
    "forward",
    "new",
    "-s",
    session_id,
    "-L",
    home + "/" + host.host_id + ":" + remote + "/owner",
  ];
  if (reverse) args.push("-R", remote + "/back:" + home + "/grant");
  const proc = spawn("rex", args, { stdio: ["ignore", "inherit", "inherit"] });
  console.log(session_id);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => proc.kill(signal));
  proc.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
if (import.meta.main) {
  const [root, server, label, remote, option] = process.argv.slice(2);
  await forward(directory(root), server, label, remote, option === "--reverse-grant");
}
