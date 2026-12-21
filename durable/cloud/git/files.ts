import { Buffer } from "node:buffer";
import { createPatch } from "diff";
import { manifest, readBlocks, type Store, type Entry, type Selection } from "../replica/store.ts";
import { blockSize } from "../../../compute/engine/sprites/stream.ts";
import {
  check,
  gitSort,
  mode,
  materialized,
  selected,
  gitObject,
  type Work,
  type GitFile,
  type Commit,
} from "./model.ts";
import type { GitLine, GitResult, GitRevision } from "../../../protocol/thread/v2.ts";

export const selection = (c: Commit): Selection => ({ base: c.base, ...(c.staged && { staged: c.staged }) });
export async function list(store: Store, source: Selection) {
  const items = new Map<string, Entry>();
  await manifest(store, source, async (files) => {
    for (const f of files) items.set(f.path, f);
  });
  return items;
}
const line = (file: Entry | GitFile, action: GitLine["action"]): GitLine => ({
  path: file.path,
  size: file.size,
  action,
  executable: "mode" in file ? file.mode === "100755" : file.executable,
});
function match(file: GitFile, entry: Entry) {
  return file.id === entry.id && file.size === entry.size && file.mode === mode(entry);
}
export function differences(before: GitFile[], local: Map<string, Entry>) {
  const work: Work[] = [];
  const seen = new Set<string>();
  for (const file of before) {
    if (!selected(file)) continue;
    seen.add(file.path);
    const f = local.get(file.path);
    if (!f) work.push({ row: line(file, "delete"), before: file });
    else if (!match(file, f))
      work.push({ row: line(f, file.id === f.id ? "mode" : "replace"), before: file, local: f });
  }
  for (const file of local.values())
    if (!seen.has(file.path)) work.push({ row: line(file, "add"), local: file });
  return work.sort((a, b) => gitSort(a.row, b.row));
}

// Import can overlay the reviewed files or just link a remote baseline.
// Switching or pulling requires a clean working copy and applies deletes.
export function incoming(
  files: GitFile[],
  local: Map<string, Entry>,
  policy: "overlay" | "link" | "checkout",
) {
  const work: Work[] = [];
  const seen = new Set<string>();
  const omitted = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (!selected(file)) {
      work.push({ row: line(file, "exclude"), after: file });
      omitted.add(file.path);
      continue;
    }
    check(
      file.size <= 100 * 1024 * 1024,
      "GitHub cannot supply a selected file over 100 MiB. Import a local checkout.",
    );
    seen.add(file.path);
    const current = local.get(file.path);
    const action =
      policy === "link"
        ? "keep"
        : !current
          ? "add"
          : match(file, current)
            ? "keep"
            : current.id === file.id
              ? "mode"
              : "replace";
    work.push({ row: line(file, action), after: file, ...(current && { local: current }) });
    total += file.size;
  }
  for (const entry of local.values()) {
    if (seen.has(entry.path)) continue;
    check(
      !omitted.has(entry.path),
      "A working file overlaps an excluded Git entry. Resolve it before importing.",
    );
    work.push({ row: line(entry, policy === "checkout" ? "delete" : "keep"), local: entry });
    if (policy !== "checkout") {
      total += entry.size;
      seen.add(entry.path);
    }
  }
  check(total <= 32 * 2 ** 30 && seen.size <= 131072, "The proposed Project exceeds Working Tree capacity.");
  // A delete is a separate stage when it clears an old directory or file.
  return work.sort(
    (a, b) => Number(b.row.action === "delete") - Number(a.row.action === "delete") || gitSort(a.row, b.row),
  );
}

export async function contents(store: Store, source: Selection, item: Entry) {
  const bytes = Buffer.alloc(item.size);
  await readBlocks(store, source, [item], async (blocks) => {
    for (const block of blocks) bytes.set(block.bytes, block.offset);
  });
  return bytes;
}
export async function diff(
  store: Store,
  commit: Commit | undefined,
  base: GitRevision,
  w: Work,
): Promise<GitResult> {
  const path = w.row.path;
  const result = {
    kind: "diff" as const,
    path,
    revision: base.revisionId,
    patch: "",
    binary: false,
    limited: false,
  };
  const limit = 256 << 10;
  if ((w.before?.size ?? 0) > limit || (w.local?.size ?? 0) > limit) return { ...result, limited: true };
  const old =
    commit && w.before ? await contents(store, selection(commit), materialized(w.before)) : Buffer.alloc(0);
  const current = w.local ? await contents(store, { base }, w.local) : Buffer.alloc(0);
  let left: string, right: string;
  try {
    if (old.includes(0) || current.includes(0)) return { ...result, binary: true };
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    left = decoder.decode(old);
    right = decoder.decode(current);
  } catch {
    return { ...result, binary: true };
  }
  const changes = createPatch(path, left, right, "HEAD", "Working Tree", {
    context: 3,
    maxEditLength: 2000,
    timeout: 200,
  });
  if (changes === undefined || Buffer.byteLength(JSON.stringify(changes)) > limit)
    return { ...result, limited: true };
  const modeChange =
    w.before && w.local && w.before.mode !== mode(w.local)
      ? "old mode " + w.before.mode + "\nnew mode " + mode(w.local) + "\n"
      : "";
  return { ...result, patch: modeChange + changes };
}

export async function computeFiles(store: Store, base: GitRevision, items: Work[]) {
  const out: GitFile[] = [];
  const wanted: Entry[] = [];
  const result = new Map<string, string>();
  const digest = new Map<string, ReturnType<typeof gitObject>>();
  let count = 0,
    total = 0;
  for (const w of items) {
    if (w.local && w.row.action !== "mode") {
      if (wanted.length && total + w.local.size > blockSize) break;
      wanted.push(w.local);
      total += w.local.size;
    }
    count++;
  }
  await readBlocks(store, { base }, wanted, async (blocks) => {
    for (const b of blocks) {
      const hash = digest.get(b.path) ?? gitObject("blob", b.size);
      hash.update(b.bytes);
      if (b.offset + b.bytes.length === b.size) result.set(b.path, hash.digest("hex"));
      else digest.set(b.path, hash);
    }
  });
  for (const w of items.slice(0, count)) {
    if (!w.local) continue;
    const f = w.local;
    const oid = w.row.action === "mode" ? w.before?.oid : result.get(f.path);
    check(oid);
    out.push({ path: f.path, oid, id: f.id, size: f.size, mode: mode(f) });
  }
  return { count, out };
}

export function withChanges(before: GitFile[], changes: GitFile[], removed: string[]) {
  const next = new Map(before.map((f) => [f.path, f]));
  for (const path of removed) next.delete(path);
  for (const f of changes) {
    const current = next.get(f.path);
    check(!current || selected(current), "The selection collides with an omitted Git entry.");
    next.set(f.path, f);
  }
  return [...next.values()].sort(gitSort);
}

export function changedGitFiles(before: GitFile[], after: GitFile[]) {
  const current = new Map(before.filter(selected).map((f) => [f.path, f]));
  const items: Work[] = [];
  for (const file of after) {
    if (!selected(file)) continue;
    const old = current.get(file.path);
    current.delete(file.path);
    if (old?.oid === file.oid && old.mode === file.mode) continue;
    items.push({
      row: line(file, !old ? "add" : old.oid !== file.oid ? "replace" : "mode"),
      before: old,
      after: file,
    });
  }
  for (const old of current.values()) items.push({ row: line(old, "delete"), before: old });
  return items.sort((a, b) => gitSort(a.row, b.row));
}
