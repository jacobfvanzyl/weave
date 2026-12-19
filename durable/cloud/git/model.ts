// Only materialized regular files have a PandoFS content ID. A Git tree
// may also contain omitted links, gitlinks and local-only names. Carry
// their mode and Git object ID forward without materializing their bytes.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { allowed } from "../../../pandofs/cloud/path.ts";
import { compare, hash, path, type Entry } from "../replica/store.ts";
import type {
  GitAction,
  GitLine,
  GitRef,
  GitRevision,
  GitReview,
  GitResult,
} from "../../../protocol/thread/v2.ts";

export class GitError extends Error {
  retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}
export function check(
  condition: unknown,
  message = "Git state is inconsistent. Check the Project before retrying.",
): asserts condition {
  if (!condition) throw new GitError(message);
}

export const repository = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i)
  .refine((v) => ![".", ".."].includes(v.split("/")[1]) && !v.endsWith(".git"))
  .transform((s) => s.toLowerCase());
const clean = (s: string) => s === s.trim() && s.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(s);
export const branch = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (s) =>
      clean(s) &&
      Buffer.byteLength(s) <= 240 &&
      !s.startsWith("-") &&
      s !== "@" &&
      s !== "HEAD" &&
      !s.includes("..") &&
      !s.includes("@{") &&
      !/[ ~^:?*\[\\]/.test(s) &&
      s.split("/").every((x) => !!x && !x.startsWith(".") && !x.endsWith(".") && !x.endsWith(".lock")),
  );
export const oid = z.string().regex(/^[a-f0-9]{40}$/);
const author = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => clean(s) && !/[<>]/.test(s));
const email = z
  .string()
  .min(3)
  .max(254)
  .refine((s) => clean(s) && /^[^<>\s@]+@[^<>\s@]+$/.test(s));
const offset = z.int().min(0).max(300000);
const message = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s === s.trim() && s.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(s.replaceAll("\n", "")));
export const actionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("status"), offset: offset.nullish(), revision: hash.nullish() }),
  z.strictObject({ kind: z.literal("diff"), path, revision: hash, head: oid.nullable() }),
  z.strictObject({
    kind: z.literal("github"),
    repository,
    branch: branch.nullish(),
    keepLocal: z.boolean().nullish(),
  }),
  z.strictObject({ kind: z.literal("commit"), revision: hash, author, email, message }),
  z.strictObject({ kind: z.literal("branch"), revision: hash, name: branch }),
  z.strictObject({ kind: z.literal("switch"), revision: hash, name: branch }),
  z.strictObject({ kind: z.literal("pull"), revision: hash }),
  z.strictObject({ kind: z.literal("push"), revision: hash }),
  z.strictObject({ kind: z.literal("review"), approval: hash, offset }),
  z.strictObject({ kind: z.literal("apply"), approval: hash }),
  z.strictObject({ kind: z.literal("abandon"), approval: hash }),
]) satisfies z.ZodType<GitAction>;

export type Remote = { repository: string; id: number };
export type Signature = { name: string; email: string };
export type Config = {
  version: number;
  origin: Remote | null;
  branch: string;
  refs: GitRef[];
  author: Signature | null;
  pending: string | null;
};
export const initial = (): Config => ({
  version: 0,
  origin: null,
  branch: "main",
  refs: [{ name: "main", head: null, upstream: null }],
  author: null,
  pending: null,
});
export function active(config: Config) {
  const found = config.refs.find((r) => r.name === config.branch);
  check(found);
  return found;
}
export type GitFile = {
  path: string;
  size: number;
  mode: "100644" | "100755" | "120000" | "160000";
  oid: string;
  id?: string;
};
export const regular = (file: GitFile) => file.mode === "100644" || file.mode === "100755";
export const selected = (file: GitFile) => regular(file) && allowed(file.path);
export const mode = (file: Entry) => (file.executable ? ("100755" as const) : ("100644" as const));
export function materialized(file: GitFile): Entry {
  check(file.id && selected(file));
  return { path: file.path, size: file.size, id: file.id, executable: file.mode === "100755" };
}
export type Commit = {
  oid: string;
  tree: string;
  parent: string | null;
  base: GitRevision;
  local: boolean;
  staged?: { operation: string; token: string };
  author?: Signature;
  message?: string;
  seconds?: number;
};
export type Intent = Extract<GitAction, { kind: GitReview["intent"] }>;
export type Operation = {
  request: Intent;
  version: number;
  epoch: number;
  remote: Remote | null;
  expected: string | null;
  savedBranch?: string;
  review: GitReview;
  tree?: string;
  seconds: number;
  sequence: string[];
};
export type Receipt = Extract<GitResult, { kind: "done" }>;
export type Step = {
  approval: string;
  index: number;
  cached?: boolean;
  parts?: string[];
  token?: string;
  publishing?: boolean;
  commit?: number;
  remoteUpdate?: boolean;
};
export type Work = { row: GitLine; before?: GitFile; after?: GitFile; local?: Entry };
export const gitSort = (a: { path: string }, b: { path: string }) => compare(a.path, b.path);
export const gitObject = (kind: "tree" | "commit" | "blob", length: number) =>
  createHash("sha1").update(kind + " " + length + "\0");
export const blobId = (bytes: Uint8Array) => gitObject("blob", bytes.byteLength).update(bytes).digest("hex");

// Git's sort key uses a trailing slash for a tree. Build exactly the
// loose-object payload so both the CLI and GitHub can verify object IDs.
export function treeId(files: Iterable<GitFile>) {
  type Directory = { children: Map<string, Directory>; leaves: Map<string, GitFile> };
  const make = (): Directory => ({ children: new Map(), leaves: new Map() });
  const root = make();
  for (const file of files) {
    const names = file.path.split("/");
    const last = names.pop()!;
    let dir = root;
    for (const name of names) {
      check(!dir.leaves.has(name), "A file collides with a directory in the Git tree.");
      const next = dir.children.get(name) ?? make();
      dir.children.set(name, next);
      dir = next;
    }
    check(!dir.leaves.has(last) && !dir.children.has(last), "A Git path is duplicated.");
    dir.leaves.set(last, file);
  }
  function encode(dir: Directory): string {
    const keys = [...dir.leaves.keys(), ...[...dir.children.keys()].map((k) => k + "/")].sort(compare);
    const chunks: Buffer[] = [];
    let length = 0;
    for (const key of keys) {
      const file = dir.leaves.get(key);
      const name = file ? key : key.slice(0, -1);
      const ref = file?.oid ?? encode(dir.children.get(name)!);
      const header = Buffer.from((file?.mode ?? "40000") + " " + name + "\0");
      length += header.length + 20;
      chunks.push(header, Buffer.from(oid.parse(ref), "hex"));
    }
    const h = gitObject("tree", length);
    for (const bytes of chunks) h.update(bytes);
    return h.digest("hex");
  }
  return encode(root);
}

export function commitId(
  tree: string,
  parent: string | null,
  who: Signature,
  seconds: number,
  message: string,
) {
  const person = who.name + " <" + who.email + "> " + seconds + " +0000";
  const bytes = Buffer.from(
    "tree " +
      tree +
      "\n" +
      (parent ? "parent " + parent + "\n" : "") +
      "author " +
      person +
      "\ncommitter " +
      person +
      "\n\n" +
      message +
      "\n",
  );
  return gitObject("commit", bytes.length).update(bytes).digest("hex");
}
