import { closeSync, constants, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { chunk, indexPage, marker } from "../cloud/archive.ts";

export const treeStatus = z.strictObject({
  tree: z.literal("working"),
  revision: z.int().positive(),
  revisionId: z.string().regex(/^[0-9a-f]{64}$/),
});

// Write the marker last. Never merge two exports or follow an existing
// object symlink. The external reader checks the entire copy independently.
export async function backup(directory: string, call: (method: string, data?: object) => Promise<unknown>) {
  const before = treeStatus.parse(await call("tree/status"));
  mkdirSync(directory, { mode: 0o700 });
  type Item = z.infer<typeof indexPage>["entries"][number];
  let ref: Item | undefined;
  let cursor: string | null = null;
  let objects = 0;
  const save = async (item: Item) => {
    const fd = openSync(
      join(directory, item.key),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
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
        writeFileSync(fd, bytes);
        offset += bytes.length;
      } while (offset < item.size);
    } finally {
      closeSync(fd);
    }
  };
  do {
    const page = indexPage.parse(await call("tree/archive", { cursor }));
    if (cursor && cursor === page.cursor) throw Error("Invalid cursor");
    cursor = page.cursor;
    // Keep a small window of independent immutable downloads. Drain the
    // window on any failure before reporting an incomplete backup.
    for (let i = 0; i < page.entries.length; i += 4) {
      const batch = await Promise.allSettled(
        page.entries.slice(i, i + 4).map(async (item) => {
          objects++;
          if (item.key !== marker) await save(item);
          else if (ref) throw Error("Duplicate marker");
          else ref = item;
        }),
      );
      for (const result of batch) if (result.status === "rejected") throw result.reason;
    }
  } while (cursor);
  const after = treeStatus.parse(await call("tree/status"));
  if (!ref || after.revisionId !== before.revisionId || after.revision !== before.revision)
    throw Error("Changed during backup");
  await save(ref);
  return { ...before, objects };
}
