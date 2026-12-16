// Weave chooses the selection. PandoFS validates it and reads the bytes.
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";

export type Source =
  | { kind: "folder"; directory: string }
  | { kind: "checkout"; directory: string; include?: string[] }
  | { kind: "git"; repository: string; ref: string };
export type Provenance =
  { kind: "folder" } | { kind: "checkout" | "git"; commit: string; ref: string; origin?: string };

const run = promisify(execFile);
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await run(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "http.followRedirects=false",
        ...args,
      ],
      {
        cwd,
        encoding: "buffer",
        maxBuffer: 32 << 20,
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "https:file",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_ATTR_NOSYSTEM: "1",
        },
      },
    );
    return decode(stdout);
  } catch {
    // The underlying error includes argv, config or server output.
    throw Error("Git import failed. Check the repository, ref and file names.");
  }
}

// Keep only a conventional host and repository path. Drop credentials,
// query parameters, fragments and arbitrary local paths from provenance.
function origin(value: string) {
  const match =
    /^(?:https?:\/\/(?:[^/]*@)?|ssh:\/\/(?:[^/]*@)?|git@)([a-zA-Z0-9.-]+)[/:]([a-zA-Z0-9_./-]+)(?:[?#].*)?$/.exec(
      value,
    );
  if (match) return "https://" + match[1] + "/" + match[2];
}

function validateSource(source: Source) {
  if (source.kind === "git") {
    const { repository, ref } = source;
    if (!isAbsolute(repository) && !/^https:\/\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9_./-]+$/.test(repository))
      throw Error("Use a local Git repository or credential-free HTTPS URL");
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes(".."))
      throw Error("Expected one Git ref or commit");
  } else if (!isAbsolute(source.directory)) throw Error("Use an absolute directory");
}

async function gitInfo(directory: string, source: Exclude<Source, { kind: "folder" }>) {
  if ((await git(directory, "rev-parse", "--show-prefix")) !== "\n")
    throw Error("Choose the root of the Git checkout");
  const commit = (await git(directory, "rev-parse", "--verify", "HEAD^{commit}")).trim();
  const ref =
    source.kind === "git"
      ? source.ref
      : (await git(directory, "rev-parse", "--symbolic-full-name", "HEAD")).trim();
  const remote =
    source.kind === "git"
      ? source.repository
      : (await git(directory, "config", "--local", "--get", "remote.origin.url").catch(() => "")).trim();
  const provenance: Provenance = { kind: source.kind, commit, ref, origin: origin(remote) };
  const tracked = new Set<string>();
  for (const entry of (await git(directory, "ls-files", "--stage", "-z")).split("\0")) {
    if (!entry) continue;
    const [meta, ...parts] = entry.split("\t");
    if (!meta!.endsWith(" 0") || meta!.startsWith("160000 "))
      throw Error("Resolve conflicts and submodules before import");
    const path = parts.join("\t");
    tracked.add(path);
  }
  const base = (await git(directory, "ls-tree", "-rz", "--name-only", "HEAD")).split("\0").filter(Boolean);
  return { provenance, tracked, base };
}

const sensitive =
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;
const generated =
  /^(?:node_modules|\.cache|\.venv|\.DS_Store|DerivedData|\.turbo|\.next|target|dist|build)$/i;
type Omission = { path: string; reason: "explicit" | "private" | "generated" | "untracked" };
export type Selection = {
  directory: string;
  provenance: Provenance;
  excluded: Omission[];
  deleted: string[];
  included: string[];
};

async function select(directory: string, source: Source, exclusions: string[]): Promise<Selection> {
  const info = source.kind === "folder" ? null : await gitInfo(directory, source);
  const requested = new Set(exclusions);
  if (directory.split(sep).some((p) => p.toLowerCase() === ".git"))
    throw Error("Git metadata cannot be imported");
  const bare = await readdir(directory);
  if (bare.includes("HEAD") && bare.includes("objects") && bare.includes("refs"))
    throw Error("Use Git ref import for a bare repository");
  const included = source.kind === "checkout" ? [...new Set(source.include)].sort() : [];
  const extra = new Set(included);
  const parents = new Set<string>();
  if (info) {
    for (const path of [...info.tracked, ...extra]) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) parents.add(path.slice(0, i));
    }
  }
  const seen = new Set<string>();
  const excluded: Omission[] = [];
  async function visit(prefix: string) {
    const entries = await readdir(join(directory, prefix), { withFileTypes: true, encoding: "buffer" });
    for (const entry of entries) {
      const name = decode(entry.name);
      const path = prefix ? prefix + "/" + name : name;
      if (!prefix && name.toLowerCase() === ".git" && !info)
        throw Error("Use checkout import for a Git directory");
      seen.add(path);
      let reason: Omission["reason"] | undefined;
      if (requested.delete(path)) reason = "explicit";
      else if (sensitive.test(name)) reason = "private";
      else if (name === ".DS_Store" || (entry.isDirectory() && generated.test(name) && !parents.has(path)))
        reason = "generated";
      else if (entry.isDirectory() && info && !parents.has(path)) reason = "untracked";
      else if (entry.isDirectory()) await visit(path);
      else if (info && !info.tracked.has(path) && !extra.delete(path)) reason = "untracked";
      if (reason) excluded.push({ path, reason });
    }
  }
  await visit("");
  if (extra.size || requested.size) throw Error("Selection includes missing, protected or redundant paths");
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const skipped = new Set(excluded.map((e) => e.path));
  const deleted =
    info?.base.filter((path) => {
      if (seen.has(path)) return false;
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
        if (skipped.has(path.slice(0, i))) return false;
      return true;
    }) ?? [];
  return {
    directory,
    provenance: info?.provenance ?? { kind: "folder" },
    excluded,
    included,
    deleted,
  };
}

// The isolated checkout is disposable even on stale approval or cancellation.
// The caller owns the source. Never clean it, change its index or move HEAD.
export async function withSelection<T>(
  source: Source,
  exclude: string[],
  privatePaths: string[],
  use: (s: Selection) => Promise<T>,
) {
  validateSource(source);
  if (source.kind !== "git") {
    if (!(await lstat(source.directory)).isDirectory()) throw Error("Expected a physical directory");
    const directory = await realpath(source.directory);
    const inside = (child: string, parent: string) =>
      child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
    if (privatePaths.some((path) => inside(path, directory) || inside(directory, path)))
      throw Error("Keep the source separate from catalog and repository state");
    return use(await select(directory, source, exclude));
  }
  const temp = await mkdtemp(join(tmpdir(), "weave-import-"));
  try {
    const directory = await realpath(temp);
    await git(directory, "init", "--quiet", "--template=");
    await git(
      directory,
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      source.repository,
      source.ref,
    );
    await git(directory, "checkout", "--quiet", "--detach", "FETCH_HEAD");
    return await use(await select(directory, source, exclude));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
