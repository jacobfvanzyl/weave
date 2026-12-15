import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Thread } from "./thread.mjs";

export async function local(dir, options) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((statSync(dir).mode & 0o077) !== 0) throw Error("Expected a private Thread directory");
  const lock = new DatabaseSync(join(dir, "writer.sqlite"));
  let db, storage, timer, thread;
  function release() {
    clearTimeout(timer);
    db?.close();
    lock.close();
  }
  function alarm(at) {
    clearTimeout(timer);
    if (at !== null)
      timer = setTimeout(
        () => options.background(thread.wake()),
        Math.min(2147483647, Math.max(0, at - Date.now())),
      );
  }
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const journalPath = join(dir, "native.sqlite");
    const piPath = join(dir, "pi.sqlite");
    if (existsSync(journalPath) !== existsSync(piPath)) throw Error("Incomplete Thread checkpoint");
    db = new DatabaseSync(journalPath);
    const sql = (query, ...args) => db.prepare(query).all(...args);
    const atomic = (fn) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    };
    storage = await SqliteStorage.open(await openNodeSqliteDatabase(piPath));
    thread = await Thread.open({ ...options, placement: "local", storage, sql, atomic, alarm });
    return {
      thread,
      async dispose() {
        try {
          await thread.shutdown();
        } finally {
          release();
        }
      },
    };
  } catch (e) {
    try {
      await storage?.close();
    } finally {
      release();
    }
    throw e;
  }
}
