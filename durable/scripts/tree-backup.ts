import { closeSync, constants, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { chunk, indexPage, marker } from "../cloud/archive.ts";

export const treeStatus = z.strictObject({
  tree: z.string().regex(/^(?:working|p-[0-9a-f]{20})$/),
  revision: z.int().positive(),
  revisionId: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ArchiveCall = (method: string, data?: object) => Promise<unknown>;
export type Item = z.infer<typeof indexPage>["entries"][number];

// The same production build pins the owner verifier and the Worker. Only
// this command needs the verifier. Pairing and status still work without it.
export async function verifyArchive(call: ArchiveCall) {
  const module = await import(new URL("../../pandofs/dist/audit.mjs", import.meta.url).href);
  return treeStatus.parse(await module.verify(call));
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
  const before = treeStatus.parse(await call("tree/status"));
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
