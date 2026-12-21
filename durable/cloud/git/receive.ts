// An archive is a transport optimization. Its names cannot create paths,
// its links are never followed, and its contents must match the pinned
// tree object. export-ignore and export-subst fall back to Git blobs.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createTarDecoder } from "modern-tar";
import { blockSize } from "../../../compute/engine/sprites/stream.ts";
import { DirectoryPage, type Store, type Change } from "../replica/store.ts";
import {
  check,
  gitObject,
  selected,
  materialized,
  type Step,
  type Operation,
  type GitFile,
  type Work,
} from "./model.ts";
import { selection } from "./files.ts";
import type { GitHub } from "./github.ts";
import type { Ledger } from "./ledger.ts";

async function cacheFile(db: Ledger, scope: string, file: GitFile, body: ReadableStream<Uint8Array>) {
  db.drop(scope, file.oid);
  const digest = gitObject("blob", file.size);
  let size = 0,
    part = 0;
  const reader = body.getReader();
  const chunk = new Uint8Array(Math.min(512 << 10, file.size));
  let at = 0;
  const flush = () => {
    if (at) db.cache(scope, file.oid, part++, chunk.subarray(0, at));
    at = 0;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > file.size) return false;
      digest.update(value);
      for (let i = 0; i < value.length;) {
        const n = Math.min(chunk.length - at, value.length - i);
        chunk.set(value.subarray(i, i + n), at);
        at += n;
        i += n;
        if (at === chunk.length) flush();
      }
    }
    flush();
    if (size !== file.size || digest.digest("hex") !== file.oid) return false;
    db.cache(scope, file.oid, -1, new Uint8Array());
    return true;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const needed = (w: Work) => w.after && selected(w.after) && !w.after.id;
export async function bulk(db: Ledger, github: GitHub, op: Operation, items: Work[]) {
  const scope = op.review.approval;
  const wanted = new Map<string, GitFile>();
  let total = 0;
  for (const w of items) {
    if (w.after) total += w.after.size;
    if (needed(w)) wanted.set(w.row.path, w.after!);
  }
  // Small edits are cheaper as individual blobs. Avoid duplicating a
  // giant project in the temporary SQL cache.
  if (wanted.size < 12 || total > 512 << 20) return;
  const response = await github.archive(op.review.target!);
  const source = response.pipeThrough(new DecompressionStream("gzip"));
  const decoder = createTarDecoder({ strict: true });
  const stream = source.pipeThrough(
    decoder as unknown as ReadableWritablePair<
      { header: { name: string; type?: string; size?: number }; body: ReadableStream<Uint8Array> },
      Uint8Array
    >,
  );
  const reader = stream.getReader();
  let budget = total + items.length * 8192 + (16 << 20);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      github.valid();
      const { header, body } = value;
      const name = header.name;
      const relative = name.slice(name.indexOf("/") + 1);
      const file = wanted.get(relative);
      const size = header.size ?? 0;
      budget -= 512 + size;
      check(budget >= 0 && Number.isSafeInteger(size) && size >= 0, "Unexpected GitHub archive size.");
      if (
        !file ||
        !name.includes("/") ||
        header.type !== "file" ||
        size !== file.size ||
        db.has(scope, file.oid)
      ) {
        await body.cancel();
        continue;
      }
      await cacheFile(db, scope, file, body);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function* chunks(db: Ledger, scope: string, file: GitFile) {
  let bytes = Buffer.alloc(Math.min(blockSize, file.size));
  let size = 0,
    filled = 0;
  for (const chunk of db.cached(scope, file.oid)) {
    check(size + chunk.length <= file.size);
    for (let at = 0; at < chunk.length;) {
      const n = Math.min(bytes.length - filled, chunk.length - at);
      bytes.set(chunk.subarray(at, at + n), filled);
      filled += n;
      at += n;
      size += n;
      if (filled === bytes.length) {
        yield bytes;
        filled = 0;
        bytes = Buffer.alloc(Math.min(blockSize, file.size - size));
      }
    }
  }
  check(size === file.size);
  if (!size) yield bytes;
}

async function receive(
  db: Ledger,
  store: Store,
  op: Operation,
  step: Step,
  operation: string,
  file: GitFile,
): Promise<Change> {
  const scope = step.approval;
  const { path, size, mode, oid } = file;
  const executable = mode === "100755";
  const digest = gitObject("blob", size);
  const id = createHash("sha256");
  const parts = step.parts ?? [];
  let index = 0;
  for (const bytes of chunks(db, scope, file)) {
    digest.update(bytes);
    id.update(bytes);
    if (size <= blockSize) {
      check(digest.digest("hex") === oid, "GitHub file verification failed.");
      return { kind: "put", path, executable, bytes };
    }
    if (index === parts.length) {
      const { part } = await store.stagePart({ base: op.review.base, operation, path, index, bytes });
      parts.push(part);
      step.parts = parts;
      db.checkpoint(step);
    }
    index++;
  }
  check(parts.length === index && digest.digest("hex") === oid, "GitHub file verification failed.");
  return { kind: "parts", path, executable, size, id: id.digest("hex"), parts };
}

export const name = (id: string) => "git-" + id;

// Stage one recoverable page. Database progress advances only when
// PandoFS confirms the page token. Partial uploads use the same inputs.
export async function stage(
  db: Ledger,
  store: Store,
  op: Operation,
  step: Step,
  connect: () => Promise<GitHub>,
) {
  const scope = step.approval,
    operation = name(scope);
  const batch = db.work(scope, step.index, 96);
  const changes: Change[] = [];
  const dirs = new DirectoryPage("write");
  let total = 0,
    at = step.index,
    requests = 0;
  const source =
    op.request.kind === "switch"
      ? selection(db.commit(op.review.target!))
      : op.review.current
        ? selection(db.commit(op.review.current))
        : null;
  for (const w of batch) {
    const item = w.after;
    const skip =
      w.row.action !== "delete" && (!item || !selected(item) || (w.row.action === "keep" && item.id));
    if (skip) {
      at++;
      continue;
    }
    if (!dirs.accept(w.row.path)) break;
    if (changes.length && (changes[0].kind === "delete") !== (w.row.action === "delete")) break;
    if (w.row.action === "delete") changes.push({ kind: "delete", path: w.row.path });
    else if (item?.id) {
      check(source);
      const copy = materialized(item);
      if (w.local?.id === copy.id)
        changes.push({ kind: "chmod", path: copy.path, executable: copy.executable });
      else
        changes.push({ kind: "copy", path: copy.path, source: { ...source, path: copy.path, id: copy.id } });
    } else {
      check(item);
      if (total + item.size > blockSize && changes.length) break;
      if (!db.has(scope, item.oid)) {
        if (requests++ >= 5) break;
        const github = await connect();
        const raw = await github.blob(item.oid);
        check(await cacheFile(db, scope, item, raw), "GitHub blob did not match the reviewed tree.");
        github.valid();
      }
      changes.push(await receive(db, store, op, step, operation, item));
      total += item.size;
    }
    at++;
    if (total >= blockSize) break;
  }
  check(at > step.index);
  if (changes.length) {
    const page = await store.stage({
      base: op.review.base,
      operation,
      previous: step.token ?? null,
      changes,
    });
    step.token = page.token;
  }
  delete step.parts;
  step.index = at;
  db.checkpoint(step);
}
