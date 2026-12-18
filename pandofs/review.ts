// Read-only comparisons. Paths, identities and blobs come from the scoped
// Working Tree and, only when granted, its private Git companion. Never use
// the running Computer, an import source or the user's Git configuration.
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ChangedFile, FileComparison, Review, ReviewSource } from "../protocol/thread/v2.ts";
import type { WorkingTree } from "./working-tree.ts";
import { relativePath } from "../durable/native/file-policy.ts";
import { git } from "./git.ts";
import { privatePath } from "./paths.ts";

type Blob = { id: string; size: number; executable: boolean; link?: boolean; read: () => Promise<Buffer> };
type Version = Map<string, Blob>;
type Git = { directory: string; branch?: string };
export type ReviewGrant = { files: WorkingTree; git?: Git };
const maxPaths = 4096;
const maxText = 160000;
const allowed = (path: string) => path.length <= 4096 && relativePath(path) && !privatePath(path);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const invalid = (): never => {
  throw Error("Unavailable comparison");
};
const text = (bytes: Buffer) => new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
const key = (tree: string, directory: string) => JSON.stringify([tree, directory]);
export function repository({ files, git }: ReviewGrant, directory: string) {
  return {
    repo: (git ? "git:" : "pando:") + key(files.client.tree, directory),
    ...(git?.branch ? { branch: git.branch } : {}),
  };
}

async function snapshot(tree: WorkingTree, at: number, prefix: string) {
  const revision = tree.id(at);
  const result: Version = new Map();
  const root = prefix ? prefix + "/" : "";
  const pending = [prefix];
  let count = 0;
  while (pending.length) {
    const path = pending.pop()!;
    const { items } = await tree.client.request({ kind: "browse", path, revision });
    for (const item of items) {
      if (!item.path.startsWith(root) || !allowed(item.path)) continue;
      if (++count > maxPaths) invalid();
      if (item.kind === "directory") {
        pending.push(item.path);
        continue;
      }
      const name = item.path.slice(root.length);
      const read = () => tree.read(at, item.path);
      result.set(
        name,
        item.kind === "link"
          ? { link: true, executable: false, size: 0, id: item.target, read }
          : { id: item.id, size: item.size, executable: item.executable, read },
      );
    }
  }
  return result;
}

async function gitSnapshot(dir: string, at: string, prefix: string) {
  const result: Version = new Map();
  const root = prefix ? prefix + "/" : "";
  for (const line of (await git(dir, "ls-tree", "-rlz", at)).split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    const name = line.slice(tab + 1);
    if (tab < 0 || !name.startsWith(root) || !allowed(name)) continue;
    const [mode, type, id, length] = line.slice(0, tab).split(/\s+/);
    if (type !== "blob" || !oid.test(id) || result.size >= maxPaths) invalid();
    const size = Number(length);
    if (!Number.isSafeInteger(size) || size < 0) invalid();
    result.set(name.slice(root.length), {
      executable: mode === "100755",
      link: mode === "120000",
      id,
      size,
      read: async () => Buffer.from(await git(dir, "cat-file", "blob", id)),
    });
  }
  return result;
}

const equal = (a: Blob, b: Blob) =>
  a.executable === b.executable && !!a.link === !!b.link && a.size === b.size && a.id === b.id;
async function compare(path: string, revision: string, a?: Blob, b?: Blob): Promise<FileComparison> {
  const file = { path, revision };
  if (a?.link || b?.link) return { ...file, state: "unavailable" };
  if ((a?.size ?? 0) + (b?.size ?? 0) > maxText) return { ...file, state: "tooLarge" };
  try {
    const before = a ? text(await a.read()) : "";
    const after = b ? text(await b.read()) : "";
    if (before.includes("\0") || after.includes("\0")) return { ...file, state: "binary" };
    return { ...file, state: "ready", before, after };
  } catch (e) {
    // Access failures must not become an apparent deletion or empty file.
    if (e instanceof TypeError) return { ...file, state: "binary" };
    return { ...file, state: "unavailable" };
  }
}

export async function review(
  { files, git: companion }: ReviewGrant,
  directory: string,
  at: number,
  source: ReviewSource,
  path?: string,
): Promise<Review> {
  if (!allowed(directory) || (path && !allowed(path))) invalid();
  const { repo } = repository({ files, git: companion }, directory);
  const out: Review = { repo, worktree: "/work", files: [], truncated: false, branches: [], commits: [] };
  let before: Version, after: Version;
  if (!companion) {
    // An imported folder has no Git identity. Compare actual accepted tree
    // revisions and call them revisions in the client.
    const first = Math.max(1, at - 23);
    for (let n = at; n >= first; n--)
      out.commits.push({ oid: files.id(n), subject: n === 1 ? "Initial import" : "Revision " + n });
    let head = at,
      base = 1;
    if (source.kind === "branch") invalid();
    if (source.kind === "commit") {
      const index = out.commits.findIndex((c) => c.oid === source.oid);
      if (index < 0) invalid();
      head = at - index;
      base = head - 1;
    }
    out.head = files.id(head);
    out.base = base ? files.id(base) : null;
    before = base ? await snapshot(files, base, directory) : new Map();
    after = head === base ? before : await snapshot(files, head, directory);
  } else {
    const dir = companion.directory;
    if (!isAbsolute(dir) || directory) invalid();
    const head = (await git(dir, "rev-parse", "--verify", "HEAD^{commit}")).trim();
    if (!oid.test(head)) invalid();
    out.commits = (await git(dir, "log", "-n", "32", "--format=%H%x09%s", head))
      .trimEnd()
      .split("\n")
      .map((line) => {
        const id = line.split("\t")[0];
        if (!oid.test(id)) invalid();
        return { oid: id, subject: line.slice(id.length + 1, id.length + 241) };
      });
    const branches = new Map<string, string>();
    for (const row of (
      await git(
        dir,
        "for-each-ref",
        "--count=64",
        "--format=%(objectname) %(refname:lstrip=2)",
        "refs/heads/",
      )
    )
      .trim()
      .split("\n")) {
      const [id, name] = row.split(" ");
      if (name && oid.test(id)) branches.set(name, id);
    }
    out.branches = [...branches.keys()];
    let base: string | null = head;
    let top = head;
    if (source.kind === "branch") {
      const tip = branches.get(source.name) ?? invalid();
      base = (await git(dir, "merge-base", tip, head)).trim();
    } else if (source.kind === "commit") {
      if (!out.commits.some((c) => c.oid === source.oid)) invalid();
      top = source.oid;
      base = (await git(dir, "rev-list", "-1", "--parents", top)).trim().split(" ")[1] ?? null;
    }
    if (base && !oid.test(base)) invalid();
    out.base = base;
    out.head = source.kind === "working" ? files.id(at) : top;
    before = base ? await gitSnapshot(dir, base, directory) : new Map();
    after =
      source.kind === "working"
        ? await snapshot(files, at, directory)
        : await gitSnapshot(dir, top, directory);
    if (source.kind === "working") {
      // Git ids and PandoFS hashes cover different byte encodings. Check
      // the scoped bytes against the original Git object when comparing.
      let remaining = 32 * 1024 * 1024;
      for (const [name, b] of after) {
        const a = before.get(name);
        if (!a || a.size !== b.size || a.link || b.link) continue;
        if ((remaining -= b.size) < 0 || b.size > 8 * 1024 * 1024) invalid();
        const content = await b.read();
        b.id = createHash(a.id.length === 64 ? "sha256" : "sha1")
          .update("blob " + b.size + "\0")
          .update(content)
          .digest("hex");
      }
    }
  }
  let bytes = 0;
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(name),
      b = after.get(name);
    if (a && b && equal(a, b)) continue;
    const kind: ChangedFile["kind"] = !a
      ? companion && source.kind === "working"
        ? "untracked"
        : "added"
      : !b
        ? "deleted"
        : !!a.link !== !!b.link
          ? "typeChanged"
          : "modified";
    if (out.files.length >= 512 || (bytes += Buffer.byteLength(name)) > 64000) {
      out.truncated = true;
      break;
    }
    out.files.push({ path: name, kind });
    if (path === name)
      out.comparison = await compare(
        name,
        createHash("sha256")
          .update(JSON.stringify([repo, out.base, out.head, name, a?.id, b?.id]))
          .digest("hex"),
        a,
        b,
      );
  }
  return out;
}
