// Copy one retained revision to a fresh identity. No unbounded checkout,
// Git credentials, grant inheritance or Computer. A retry resumes on the
// original selection even after either head moved or a reply was lost.
import type { Sql } from "../native/types.ts";
import type { Base } from "./checkout.ts";
import { blockSize } from "../../compute/engine/sprites/stream.ts";
import {
  DirectoryPage,
  entry,
  manifest,
  publish,
  readBlocks,
  same,
  type Store,
  type Change,
} from "./replica/store.ts";

type Cursor = { base: Base; cursor: string | null; token: string | null; complete: boolean };
export async function forkTree(sql: Sql, id: string, source: Store, input: Base, target: Store, empty: Base) {
  sql("CREATE TABLE IF NOT EXISTS tree_forks(tree TEXT PRIMARY KEY, checkpoint TEXT NOT NULL)");
  const stored = sql("SELECT checkpoint FROM tree_forks WHERE tree=?", id)[0]?.checkpoint;
  if (!stored && empty.revision !== 1) throw Error("Unexpected destination");
  const progress: Cursor = stored
    ? JSON.parse(String(stored))
    : { base: empty, token: null, cursor: null, complete: false };
  const { base } = progress;
  const operation = "fork-" + id;
  while (!progress.complete) {
    const page = await source.manifest({ base: input, cursor: progress.cursor, limit: 128 });
    if (
      page.files.length > 128 ||
      (page.next !== null && (!page.files.length || page.next === progress.cursor))
    )
      throw Error("Invalid fork page");
    let token = progress.token;
    let parts: string[] = [];
    const stage = async (changes: Change[]) => {
      if (changes.length) token = (await target.stage({ base, operation, previous: token, changes })).token;
    };
    await readBlocks(
      { readFiles: (request) => source.readFiles(request) },
      { base: input },
      page.files.map((f) => entry.parse(f)),
      async (blocks) => {
        let dirs = new DirectoryPage("write");
        let pending: Change[] = [];
        for (const { path, size, executable, bytes, offset, id: hash } of blocks) {
          if (size > blockSize) {
            await stage(pending);
            pending = [];
            const { part } = await target.stagePart({ base, operation, path, index: parts.length, bytes });
            parts.push(part);
            if (offset + bytes.length === size) {
              await stage([{ kind: "parts", path, id: hash, size, executable, parts }]);
              parts = [];
            }
          } else {
            if (!dirs.accept(path)) {
              await stage(pending);
              pending = [];
              dirs = new DirectoryPage("write");
              if (!dirs.accept(path)) throw Error("Invalid path");
            }
            pending.push({ kind: "put", path, bytes, executable });
          }
        }
        await stage(pending);
      },
    );
    if (parts.length) throw Error("Incomplete file");
    progress.cursor = page.next;
    progress.complete = page.next === null;
    progress.token = token;
    sql("INSERT OR REPLACE INTO tree_forks VALUES(?,?)", id, JSON.stringify(progress));
  }
  let result = base;
  if (progress.token) {
    const outcome = await publish(target, { operation, base, token: progress.token });
    if (outcome.kind !== "published") throw Error("Conflicting destination");
    result = outcome.head;
  }
  const summary = (store: Store, base: Base) => manifest(store, { base }, async () => {});
  if (
    (await summary(source, input)).digest !== (await summary(target, result)).digest ||
    !same(result, await target.current())
  )
    throw Error("Unverified fork");
}
