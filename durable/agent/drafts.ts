import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Draft, DraftStore } from "./session.ts";

// The route is deliberately absent from the key. Two views can read the
// same draft, but neither can submit or erase a newer draft in the other.
export function localDrafts(directory: string, owner: string, thread: string): DraftStore {
  if (!owner || !thread) throw Error("Missing draft identity");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "drafts.sqlite");
  const dir = lstatSync(directory);
  const previous = lstatSync(file, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  if (
    !dir.isDirectory() ||
    dir.uid !== uid ||
    dir.mode & 0o077 ||
    (previous &&
      (!previous.isFile() || previous.uid !== uid || previous.nlink !== 1 || previous.mode & 0o077))
  )
    throw Error("Expected private, owner-only local draft storage");
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec(`PRAGMA busy_timeout=1000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS drafts(
      owner TEXT, thread TEXT, version INTEGER NOT NULL, draft TEXT, PRIMARY KEY(owner, thread)
    )`);
  let version = 0;
  return {
    read() {
      const row = db
        .prepare("SELECT version,draft FROM drafts WHERE owner=? AND thread=?")
        .get(owner, thread);
      version = Number(row?.version ?? 0);
      return row?.draft ? (JSON.parse(String(row.draft)) as Draft) : {};
    },
    write(draft) {
      const json = JSON.stringify(draft);
      const result = db
        .prepare(
          `
        INSERT INTO drafts VALUES(?,?,1,?)
        ON CONFLICT(owner,thread) DO UPDATE SET version=version+1, draft=excluded.draft WHERE version=?
      `,
        )
        .run(owner, thread, json === "{}" ? null : json, version);
      if (!result.changes) throw Error("Another view changed this draft. Reopen the Thread to reload it.");
      version++;
    },
    close: () => db.close(),
  };
}
