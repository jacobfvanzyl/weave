// PandoFS TreeClient transport. One tree per object. The service owns all
// store operations and never accepts an arbitrary object ID from a client.
import { Buffer } from "node:buffer";
import { digest, TreeError, type TreeRequest, type EntryNode } from "@pandofs/contracts/sdk";
import { sample, type File } from "../../durable/cloud/checkout.ts";
import { allowed, check } from "./objects.ts";
import type { repository } from "./repository.ts";

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const hash = (f: File) => digest("blob", Buffer.from(f.bytes));

// Globs over authorized paths only. Evaluate *, ** and ? without compiling
// user-controlled regexes. A single star never crosses path segments.
function match(pattern: string, path: string) {
  let next = new Set([path.length]);
  for (let i = pattern.length - 1; i >= 0; --i) {
    const ch = pattern[i];
    const recursive = ch === "*" && pattern[i - 1] === "*";
    if (recursive) i--;
    const starts = new Set<number>();
    if (ch === "*" && next.has(path.length)) starts.add(path.length);
    for (let j = path.length - 1; j >= 0; --j) {
      if (ch === "*") {
        if (next.has(j) || ((recursive || path[j] !== "/") && starts.has(j + 1))) starts.add(j);
      } else if ((ch === path[j] || (ch === "?" && path[j] !== "/")) && next.has(j + 1)) starts.add(j);
    }
    if (ch === "/" && pattern.slice(i - 2, i) === "**") {
      // **/ may also match zero directories.
      let accept = false;
      for (let j = path.length; j >= 0; --j) {
        accept ||= starts.has(j);
        if (accept || next.has(j)) starts.add(j);
      }
      i -= 2;
    }
    next = starts;
  }
  return next.has(0);
}

function edit(files: File[], r: Extract<TreeRequest, { operation: string }>) {
  const { path } = r;
  check(path && /^[A-Za-z0-9._-]{1,128}$/.test(r.operation));
  const previous = files.find((f) => f.path === path);
  const remaining = files.filter((f) => f.path !== path);
  if (r.kind === "patch") {
    check((previous ? hash(previous) : null) === r.expected, "conflict");
    const old = Buffer.from(previous?.bytes ?? []);
    check(count(r.offset) && count(r.remove) && r.offset + r.remove <= old.length, "range");
    check(r.hex.length <= 512 * 1024 && r.hex.length % 2 === 0 && /^[0-9a-f]*$/.test(r.hex));
    const bytes = Buffer.concat([
      old.subarray(0, r.offset),
      Buffer.from(r.hex, "hex"),
      old.subarray(r.offset + r.remove),
    ]);
    check(digest("blob", bytes) === r.result);
    return remaining.concat({ path, executable: previous?.executable ?? false, bytes });
  }
  check(previous, "missing");
  if (r.kind === "delete") return remaining;
  check(allowed(r.to), "forbidden");
  return remaining.concat({ ...previous, path: r.to });
}

export async function service(store: ReturnType<typeof repository>, r: TreeRequest) {
  check(r.tree === sample, "forbidden");
  const { head } = await store.open();
  if (r.kind === "head") return { revision: head.revisionId };
  if (r.kind === "changes") {
    const after = r.after === null ? 0 : store.find("revisionId", r.after)?.revision;
    check(after !== undefined, "missing");
    const page = store.changes(after);
    return { revisions: page.slice(0, 128), more: page.length > 128 };
  }
  const { revision, path } = r;
  check(path === "" || allowed(path), "forbidden");
  const base = store.find("revisionId", revision);
  check(base, "missing");
  const { files, directories } = await store.unpack(base.root);
  if ("operation" in r) {
    const result = await store.publish({ operation: r.operation, base, files: edit(files, r) });
    check(result.kind === "published", "conflict");
    return { revision: result.head.revisionId, operation: r.operation };
  }
  const index = new Map<string, EntryNode>();
  for (const [name, id] of directories) index.set(name, { kind: "directory", id });
  for (const file of files)
    index.set(file.path, {
      kind: "file",
      id: hash(file),
      size: file.bytes.length,
      executable: file.executable,
    });
  const node = index.get(path);
  check(node, "missing");
  if (r.kind === "stat") return { revision, node };
  if (r.kind === "read") {
    check(node.kind === "file", "not_file");
    check(count(r.offset) && count(r.length) && r.offset + r.length <= node.size, "range");
    const bytes = Buffer.from(
      files.find((f) => f.path === path)!.bytes.subarray(r.offset, r.offset + r.length),
    );
    return {
      revision,
      id: node.id,
      size: node.size,
      hex: bytes.toString("hex"),
      sha256: digest("blob", bytes),
    };
  }
  const prefix = path ? path + "/" : "";
  if (r.kind === "search") {
    const query = Buffer.from(r.query);
    check(query.length && query.length <= 256);
    const items = [];
    for (const file of files) {
      if (file.path !== path && !file.path.startsWith(prefix)) continue;
      const data = Buffer.from(file.bytes),
        id = hash(file);
      for (let at = 0; ;) {
        const offset = data.indexOf(query, at);
        if (offset < 0) break;
        check(items.length < 4096, "limit");
        items.push({ path: file.path, id, offset });
        at = offset + query.length;
      }
    }
    return { revision, items };
  }
  check(node.kind === "directory", "not_directory");
  if (r.kind === "glob") check(r.pattern.length && r.pattern.length <= 256 && !/[[\]{}\\]/.test(r.pattern));
  const items = [...index]
    .filter(([name]) => {
      if (name === path || !name.startsWith(prefix)) return false;
      const suffix = name.slice(prefix.length);
      if (r.kind === "glob") return match(r.pattern, suffix);
      if (r.kind !== "browse") throw new TreeError("invalid");
      return !suffix.includes("/");
    })
    .map(([path, entry]) => ({ path, ...entry }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { revision, items };
}
