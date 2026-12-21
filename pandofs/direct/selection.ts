import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { check, hash, rootID } from "./helper.ts";
import { privatePath, generatedDirectory } from "../paths.ts";
import rules from "../paths.json" with { type: "json" };

export const policy = Object.freeze({ ...rules, prefixes: [...rules.prefixes, ".pandofs-weave-"] });
export type Source = { root: string; identity: string; git?: string; branch?: string };
export function safe(path: string) {
  const parts = path.split("/");
  return (
    path.length > 0 &&
    !path.includes("\\") &&
    !/[\p{Cc}]/u.test(path) &&
    !privatePath(path) &&
    !parts.some(
      (c, i) =>
        !c ||
        c === "." ||
        c === ".." ||
        c.toLowerCase().startsWith(".pandofs-weave-") ||
        (i + 1 < parts.length && generatedDirectory(c)),
    )
  );
}
// Only read names and branch identity. No hooks, filters, credentials,
// submodule traversal, working-tree checkout or mutation of the Git index.
function git(root: string, args: string[], input?: string) {
  const output = execFileSync(
    "/usr/bin/git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.quotePath=false",
      ...args,
    ],
    {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
      input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 16 << 20,
      timeout: 30000,
    },
  );
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(output);
}
function line(value: string) {
  check(value.endsWith("\n") && !value.slice(0, -1).includes("\n"));
  return value.slice(0, -1);
}
export function inspect(where: string): Source {
  const root = realpathSync(where),
    identity = rootID(root);
  let cursor = root;
  while (cursor !== dirname(cursor)) {
    if (existsSync(join(cursor, ".git"))) {
      check(cursor === root, "Select the Git worktree root");
      const entry = lstatSync(join(root, ".git"), { bigint: true });
      check(entry.isFile() || entry.isDirectory(), "Unsafe Git checkout");
      const dir = realpathSync(line(git(root, ["rev-parse", "--absolute-git-dir"])));
      let ref: string;
      try {
        ref = line(git(root, ["symbolic-ref", "--quiet", "HEAD"]));
      } catch (e) {
        if (!e || typeof e !== "object" || !("status" in e) || e.status !== 1) throw e;
        ref = line(git(root, ["rev-parse", "--verify", "HEAD"]));
      }
      return {
        root,
        identity,
        branch: ref,
        git: hash([entry.dev, entry.ino, entry.birthtimeNs, rootID(dir)].join("/")),
      };
    }
    cursor = dirname(cursor);
  }
  return { root, identity };
}
export const unchanged = (source: Source) => JSON.stringify(source) === JSON.stringify(inspect(source.root));
const split = (s: string) => s.split("\0").filter(Boolean);
export function select(s: Source) {
  check(unchanged(s), "Source identity or branch changed");
  if (!s.git) return {};
  const locals = split(
    git(s.root, ["ls-files", "--others", "--ignored", "--directory", "--exclude-standard", "-z"]),
  )
    .map((p) => p.replace(/\/$/, ""))
    .filter((p) => safe(p) && !generatedDirectory(p.split("/").at(-1)!));
  const list = split(git(s.root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]));
  const paths = [
    ...new Set(
      list.filter(safe).filter((p) => {
        const full = join(s.root, p);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (!st) return false;
        check(st.isFile() && realpathSync(full) === full, "Cannot publish links or submodules");
        return true;
      }),
    ),
  ].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return { paths, localPaths: locals };
}

export function authorized(s: Source, paths: string[], tracked?: string[]) {
  check(paths.every(safe), "Path outside directory grant");
  if (!s.git || !paths.length) return;
  const existing = new Set(tracked ?? select(s).paths);
  const incoming = paths.filter((p) => !existing.has(p));
  if (!incoming.length) return;
  // Git returns status 1 for a completely unignored result.
  try {
    const ignored = git(s.root, ["check-ignore", "-z", "--stdin"], incoming.join("\0") + "\0");
    check(!ignored, "A returned file is now ignored by Git");
  } catch (error) {
    if (!(typeof error === "object" && error && "status" in error && error.status === 1)) throw error;
  }
}
