import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Atomic, Sql } from "../native/types.ts";
import type { Allow } from "../native/templates.ts";
import { openDirectory } from "../native/directory.ts";

// The directory owns reservations and installation policy. Each Thread
// remains a separate Pi database and has its own exclusive writer lock.
export function platformStore(path: string, allow: Allow, threadLimit?: number) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const meta = statSync(path);
  if (meta.mode & 0o077 || meta.uid !== process.getuid?.())
    throw Error("Expected private platform directory");
  const file = join(path, "directory.sqlite");
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
  const sql: Sql = (q, ...args) => db.prepare(q).all(...args);
  const atomic: Atomic = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (result instanceof Promise) throw Error("Directory transactions must be synchronous");
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  const directory = openDirectory(sql, atomic, (id) => id, allow, allow, threadLimit);
  return { path, sql, atomic, directory, close: () => db.close() };
}
export type Store = ReturnType<typeof platformStore>;
