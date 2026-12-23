import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { Authority } from "./authority.mjs";
import { check, directory, listen, save, uuid } from "./wire.mjs";

process.umask(0o077);
const [mode, root, arg, ...rest] = process.argv.slice(2);
const home = directory(root);

function project(input) {
  const [folder, group] = input.split("=");
  const cwd = realpathSync(folder);
  check(statSync(cwd).isDirectory(), "expected a directory");
  let repo;
  try {
    // Only keep credential-free public-style origins. Never save the raw remote.
    const git = (...args) =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    if (realpathSync(git("rev-parse", "--show-toplevel")) === cwd) {
      const match = /^(?:https:\/\/|git@|ssh:\/\/git@)([a-zA-Z0-9.-]+)[/:]([\w./-]+)$/.exec(
        git("remote", "get-url", "origin"),
      );
      if (match) repo = match[1].toLowerCase() + "/" + match[2].replace(/\.git$/, "");
    }
  } catch {
    /* non-Git folder */
  }
  const id = randomUUID();
  return {
    id,
    name: basename(cwd),
    cwd,
    repo,
    group: group ? "manual/" + group : repo ? "git/" + repo : "folder/" + id,
  };
}

if (mode === "init") {
  check(
    arg && rest.length && !existsSync(home + "/state.json"),
    "init HOME NAME CHECKOUT[=GROUP] ... (fresh directory)",
  );
  const owner = randomUUID();
  save(home + "/state.json", { owner, name: arg, projects: rest.map(project), threads: [], receipts: {} });
  console.log(owner);
} else {
  check(
    mode === "serve" && (!arg || (["--accept", "--delegate"].includes(arg) && uuid(rest[0]))),
    "serve HOME [--accept SOURCE | --delegate DESTINATION]",
  );
  // Acquire the exclusive owner socket before opening or recovering the journal.
  let agent;
  const servers = [await listen(home + "/owner", (q, send) => agent.handle(q, send))];
  agent = new Authority(home, arg ? { [arg.slice(2)]: rest[0] } : {});
  if (arg === "--accept")
    servers.push(await listen(home + "/grant", (q, send) => agent.handle(q, send, true)));
  function shutdown() {
    for (const session of agent.sessions.values()) session.api.close();
    for (const server of servers) server.close();
    setTimeout(() => process.exit(0), 250).unref();
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  console.log("Serving", agent.catalog().owner);
}
