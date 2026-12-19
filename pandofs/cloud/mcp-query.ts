// Read immutable pages, independent of any Host, attachment or lease.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { TreeError } from "@pandofs/contracts/sdk";
import type { PrivateBase, PrivateRepository } from "@pandofs/contracts/private";
import { chunkSize, type FileAction } from "../../durable/mcp/files.ts";
import { allowed } from "./path.ts";

export function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function directory(path: string) {
  if (path && !allowed(path)) throw new TreeError("forbidden");
}
export async function leaf(repo: PrivateRepository, tree: string, base: PrivateBase, path: string) {
  if (!allowed(path)) throw new TreeError("forbidden");
  try {
    const { node } = await repo.request({ kind: "stat", tree, revision: base.revisionId, path });
    if (node.kind !== "file") throw new TreeError("invalid");
    return node;
  } catch (e) {
    if (e instanceof TreeError && e.code === "missing") return null;
    throw e;
  }
}
export function utf8(bytes: Uint8Array, stream = false) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream });
  } catch {
    throw new TreeError("invalid");
  }
}

type Read = Extract<FileAction, { kind: "read" }>;
export async function read(repo: PrivateRepository, tree: string, a: Read) {
  const base = a.base as PrivateBase;
  const { path, offset = 0, length = chunkSize, encoding = "text" } = a;
  const node = await leaf(repo, tree, base, path);
  if (!node) throw new TreeError("missing");
  if (offset > node.size) throw new TreeError("invalid");
  const count = Math.min(length, node.size - offset);
  const [part] = await repo.readFiles({ base, requests: [{ path, id: node.id, offset, length: count }] });
  const bytes = Buffer.from(part.bytes);
  if (bytes.length !== count) throw Error();
  const data = encoding === "base64" ? bytes.toString("base64") : utf8(bytes, offset + count < node.size);
  const used = encoding === "base64" ? count : Buffer.byteLength(data);
  if (count && !used) throw new TreeError("invalid");
  return {
    kind: "read",
    base,
    path,
    id: node.id,
    executable: node.executable,
    size: node.size,
    offset,
    encoding,
    data,
    next: offset + used < node.size ? offset + used : null,
  };
}

export async function list(repo: PrivateRepository, a: Extract<FileAction, { kind: "list" }>) {
  const base = a.base as PrivateBase;
  const path = a.path ?? "";
  directory(path);
  const { items, next } = await repo.browsePage({ base, path, cursor: a.cursor, limit: 32 });
  const prefix = path ? path + "/" : "";
  for (const row of items) {
    if (!allowed(row.path) || !row.path.startsWith(prefix) || row.path.slice(prefix.length).includes("/"))
      throw new TreeError("forbidden");
  }
  return { kind: "list", base, path, items, next };
}

// Each invocation covers at most 32 files and 1 MiB of file data. Keep
// enough overlap to find a literal spanning two ranges, and skip past a
// matched file. An empty page may still carry a continuation.
type Search = Extract<FileAction, { kind: "search" }>;
function position(value: string | undefined, binding: string): [string | null, number, number] {
  if (value === undefined) return [null, 0, 0];
  try {
    const [key, manifest, index, offset] = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      key === binding &&
      (manifest === null || typeof manifest === "string") &&
      Number.isSafeInteger(index) &&
      index >= 0 &&
      index < 32 &&
      Number.isSafeInteger(offset) &&
      offset >= 0
    )
      return [manifest, index, offset];
  } catch {}
  throw new TreeError("invalid");
}
export async function search(repo: PrivateRepository, tree: string, a: Search) {
  const base = a.base as PrivateBase;
  const dir = a.directory ?? "";
  directory(dir);
  if (!a.query.isWellFormed()) throw new TreeError("invalid");
  const binding = hash([tree, base, dir, a.query]);
  const [cursor, index, offset] = position(a.cursor, binding);
  const { files, next } = await repo.manifest({ base, cursor, limit: 32 });
  if (index >= files.length && (index || offset)) throw new TreeError("invalid");
  const needle = Buffer.from(a.query);
  const requests = [];
  let remaining = 1 << 20;
  let after: [string | null, number, number] | null = next ? [next, 0, 0] : null;
  let split = false;
  for (let i = index; i < files.length; i++) {
    const { path, size, id } = files[i];
    if (!allowed(path)) throw new TreeError("forbidden");
    if (dir && !path.startsWith(dir + "/")) continue;
    const start = i === index ? offset : 0;
    if (start > size) throw new TreeError("invalid");
    if (size - start < needle.length) continue;
    if (remaining < needle.length) {
      after = [cursor, i, 0];
      break;
    }
    const length = Math.min(size - start, remaining);
    requests.push({ path, id, offset: start, length });
    remaining -= length;
    if (start + length < size) {
      after = [cursor, i, start + length - needle.length + 1];
      split = true;
      break;
    }
  }
  const results = requests.length ? await repo.readFiles({ base, requests }) : [];
  const matches = [];
  for (const [i, file] of results.entries()) {
    const at = Buffer.from(file.bytes).indexOf(needle);
    if (at < 0) continue;
    matches.push({ path: file.path, id: file.id, offset: file.offset + at });
    if (split && i === results.length - 1 && after) {
      after = after[1] + 1 < files.length ? [cursor, after[1] + 1, 0] : next ? [next, 0, 0] : null;
    }
  }
  return {
    kind: "search",
    base,
    items: matches,
    next: after ? Buffer.from(JSON.stringify([binding, ...after])).toString("base64url") : null,
  };
}
