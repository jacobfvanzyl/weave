import { closeSync, constants, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { setTimeout as pause } from "node:timers/promises";
import { chunk, indexPage, marker, flushResult } from "../cloud/archive.ts";

export const treeStatus = z.strictObject({
  tree: z.string().regex(/^(?:working|p-[0-9a-f]{20})$/),
  revision: z.int().positive(),
  revisionId: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ArchiveCall = (method: string, data?: object) => Promise<unknown>;
export type Item = z.infer<typeof indexPage>["entries"][number];

// Capture the target once. A busy writer cannot turn a flush into a chase
// after its newest commit. A full export also needs unpublished staging.
export async function flushArchive(call: ArchiveCall, all = false) {
  const { tree, revision, revisionId } = treeStatus.parse(await call("tree/status"));
  const params = all ? {} : { through: { revision, revisionId } };
  // An alarm can own a flush across several seconds of R2 reads. Count time
  // without forward progress, not the number of successful status requests.
  const stallMs = 120_000;
  let deadline = Date.now() + stallMs;
  let saved = 0,
    objects = Infinity,
    bytes = Infinity;
  for (;;) {
    const state = flushResult.parse(await call("tree/flush", params));
    const { head, archived } = state;
    if (
      state.tree !== tree ||
      !head ||
      head.revision < revision ||
      (head.revision === revision && head.revisionId !== revisionId) ||
      (all && head.revision !== revision)
    )
      throw Error("Working Tree changed during flush");
    if (state.complete) {
      if (
        state.error ||
        !archived ||
        archived.revision < revision ||
        (archived.revision === revision && archived.revisionId !== revisionId) ||
        (all && (archived.revision !== revision || state.pendingObjects !== 0))
      )
        throw Error("Archive did not reach the requested revision");
      return { tree, revision, revisionId };
    }
    if (state.error && state.error !== "unavailable") throw Error("Archive needs attention: " + state.error);
    const reached = archived?.revision ?? 0;
    if (reached > saved || state.pendingObjects < objects || state.pendingBytes < bytes) {
      if (reached > saved) {
        saved = reached;
        objects = bytes = Infinity;
      }
      objects = Math.min(objects, state.pendingObjects);
      bytes = Math.min(bytes, state.pendingBytes);
      deadline = Date.now() + stallMs;
    }
    if (Date.now() >= deadline)
      throw Error("Archive stalled. Check tree-archive-status and preserve the live tree.");
    await pause(Math.max(150, Math.min(state.nextAt - Date.now(), 5000)));
  }
}

// The same production build pins the owner verifier and the Worker. Only
// this command needs the verifier. Pairing and status still work without it.
export async function verifyArchive(call: ArchiveCall) {
  const module = await import(new URL("../../pandofs/dist/audit.mjs", import.meta.url).href);
  const target = await flushArchive(call, true);
  const result = treeStatus.parse(await module.verify(call));
  if (
    result.tree !== target.tree ||
    result.revision !== target.revision ||
    result.revisionId !== target.revisionId
  )
    throw Error("Changed during verification");
  return result;
}

export async function* pages(call: ArchiveCall) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = indexPage.parse(await call("tree/archive", { cursor }));
    cursor = page.cursor;
    if (cursor !== null) {
      if (seen.has(cursor)) throw Error("Invalid cursor");
      seen.add(cursor);
    }
    yield page.entries;
  } while (cursor !== null);
}

export async function* chunks(item: Item, call: ArchiveCall) {
  let offset = 0;
  do {
    const { data } = chunk.parse(await call("tree/archive", { ...item, offset }));
    const bytes = Buffer.from(data, "base64");
    if (
      bytes.toString("base64") !== data ||
      (!bytes.length && item.size) ||
      offset + bytes.length > item.size
    )
      throw Error("Invalid copy");
    if (bytes.length) yield bytes;
    offset += bytes.length;
  } while (offset < item.size);
}

// Write the marker last. Never merge two exports or follow an existing
// object symlink. The external reader checks the entire copy independently.
export async function backup(directory: string, call: ArchiveCall) {
  const before = await flushArchive(call, true);
  mkdirSync(directory, { mode: 0o700 });
  let ref: Item | undefined;
  let objects = 0;
  const save = async (item: Item) => {
    const fd = openSync(
      join(directory, item.key),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      for await (const bytes of chunks(item, call)) writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
  };
  for await (const entries of pages(call)) {
    // Keep a small window of independent immutable downloads. Drain the
    // window on any failure before reporting an incomplete backup.
    for (let i = 0; i < entries.length; i += 4) {
      const batch = await Promise.allSettled(
        entries.slice(i, i + 4).map(async (item) => {
          objects++;
          if (item.key !== marker) await save(item);
          else if (ref) throw Error("Duplicate marker");
          else ref = item;
        }),
      );
      for (const result of batch) if (result.status === "rejected") throw result.reason;
    }
  }
  const after = treeStatus.parse(await call("tree/status"));
  if (
    !ref ||
    after.tree !== before.tree ||
    after.revisionId !== before.revisionId ||
    after.revision !== before.revision
  )
    throw Error("Changed during backup");
  await save(ref);
  return { ...before, objects };
}
