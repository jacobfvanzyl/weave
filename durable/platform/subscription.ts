import { DatabaseSync } from "node:sqlite";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

const id = "openai-codex";
const unavailable = () => new Error("Weave subscription unavailable. Sign in on the Pi service computer.");
// One dedicated OAuth credential, never the user's CLI profile. Pi owns
// refresh and token rotation. SQLite serializes it with a separate login
// process. Only this private database can be locked across provider I/O.
export function privateDatabase(path: string, name: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const check = (file: string, directory: boolean) => {
    const meta = lstatSync(file);
    if (
      meta.uid !== process.getuid?.() ||
      meta.mode & 0o077 ||
      (directory ? !meta.isDirectory() : !meta.isFile() || meta.nlink !== 1)
    )
      throw Error("Expected private sign-in storage");
  };
  check(path, true);
  const file = join(path, name);
  try {
    check(file, false);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec("PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000");
  return db;
}

export function privateLogin(path: string) {
  const db = privateDatabase(path, "subscription.sqlite");
  db.exec("CREATE TABLE IF NOT EXISTS login(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)");
  let pending = Promise.resolve();
  function stored(): Credential | undefined {
    const row = db.prepare("SELECT value FROM login WHERE id=1").get();
    if (!row) return;
    const value = JSON.parse(String(row.value));
    if (value.type !== "oauth" || !value.access || !value.refresh || !Number.isFinite(value.expires))
      throw unavailable();
    return value;
  }
  const configured = () => !!db.prepare("SELECT 1 FROM login WHERE id=1").get();
  function serialize<T>(action: () => Promise<T>) {
    const result = pending.then(action);
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const credentials: CredentialStore = {
    read(provider) {
      return serialize(async () => (provider === id ? stored() : undefined));
    },
    list() {
      return serialize(async () => (configured() ? [{ providerId: id, type: "oauth" as const }] : []));
    },
    modify(provider, fn, options) {
      return serialize(async () => {
        if (provider !== id) throw unavailable();
        options?.signal?.throwIfAborted();
        db.exec("BEGIN IMMEDIATE");
        try {
          options?.signal?.throwIfAborted();
          const current = stored();
          const next = await fn(current);
          if (next) {
            if (next.type !== "oauth" || !next.access || !next.refresh || !Number.isFinite(next.expires))
              throw unavailable();
            db.prepare("INSERT OR REPLACE INTO login VALUES(1,?)").run(JSON.stringify(next));
          }
          db.exec("COMMIT");
          return next ?? current;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    delete(provider) {
      return serialize(async () => {
        if (provider !== id) throw unavailable();
        db.exec("DELETE FROM login");
      });
    },
  };
  return {
    credentials,
    configured,
    async close() {
      await pending;
      db.close();
    },
  };
}

export { subscription } from "../native/subscription.ts";
