import type { Binding } from "./legacy.ts";
import type { createModels } from "@earendil-works/pi-ai/models";
// Weave metadata lives beside Pi's tables. Pi's migration runner is deliberately
// reached only after the adapter format and the session binding have been checked.
import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

const version = createRequire(import.meta.url)("@earendil-works/pi-durable/package.json").version;
const format = "weave-1/pi-1.10.0";

function directory(id: string) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw Error("Invalid durable session ID");
  const state =
    process.env.WEAVE_DURABLE_DIR ??
    join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "weave/durable");
  if (!isAbsolute(state)) throw Error("Durable storage requires an absolute path");
  return join(state, id);
}

export function session(cwd: string, model: string, existing?: string) {
  const id = existing ?? randomUUID();
  const dir = directory(id);
  const path = join(dir, "session.sqlite");
  if (existing === undefined) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE binding (format TEXT, cwd TEXT, model TEXT);
        CREATE TABLE turn (id TEXT PRIMARY KEY, first_entry INTEGER, requests INTEGER, tokens INTEGER,
          spent INTEGER DEFAULT 0, tools TEXT, done INTEGER DEFAULT 0);
        CREATE TABLE external (task INTEGER PRIMARY KEY, name TEXT, args TEXT, started INTEGER DEFAULT 0, result TEXT);
      `);
      db.prepare("INSERT INTO binding VALUES (?,?,?)").run(format, cwd, model);
    } finally {
      db.close();
    }
  }
  const binding = { id, path, dir, cwd, model };
  validate(binding);
  return binding;
}

function validate({ path, cwd, model }: Binding) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw Error("Missing durable session");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const binding = db.prepare("SELECT * FROM binding").get();
    if (binding?.format !== format || version !== "1.10.0")
      throw Error("Incompatible durable storage or Pi version");
    if (binding.cwd !== cwd || binding.model !== model)
      throw Error("Durable session requires its original directory and model");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='durable_schema'").get()) {
      if (db.prepare("SELECT version FROM durable_schema").get()?.version !== 3)
        throw Error("Incompatible Pi schema");
    } else if (db.prepare("SELECT 1 FROM turn").get()) {
      throw Error("Missing Pi checkpoints");
    }
  } finally {
    db.close();
  }
}

// Pi requires a single writer. SQLite releases this separate lock even on SIGKILL.
// Hold it only during the turn, so an idle ACP session can be reopened in place.
export async function open(session: Binding) {
  const { path, dir } = session;
  const lock = new DatabaseSync(join(dir, "writer.sqlite"));
  let db: DatabaseSync | undefined, pi;
  try {
    lock.exec("PRAGMA busy_timeout=2000; BEGIN EXCLUSIVE");
    // The previous writer could have migrated after session/resume.
    validate(session);
    db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL");
    pi = await openNodeSqliteDatabase(path);
    await pi.exec("PRAGMA synchronous=FULL");
    const storage = await SqliteStorage.open(pi);
    return {
      storage,
      db,
      release() {
        db!.close();
        lock.close();
      },
    };
  } catch (e) {
    await pi?.close();
    db?.close();
    lock.close();
    throw e;
  }
}

// Reserve an entire request's output allowance before transport. A crash can
// waste a reservation, but neither a restart nor a settings change refunds it.
export function limit(
  models: ReturnType<typeof createModels>,
  db: DatabaseSync,
  turn: string,
  apiKey?: string,
) {
  const stream = models.streamSimple.bind(models);
  models.streamSimple = (model, context, options) => {
    const budget = db
      .prepare(
        `UPDATE turn SET spent=spent+1
      WHERE id=? AND spent<requests RETURNING tokens,requests`,
      )
      .get(turn);
    if (!budget) throw Error("Weave turn request budget exhausted");
    const maxTokens = Math.floor(Number(budget.tokens) / Number(budget.requests));
    return stream(model, context, {
      ...options,
      apiKey,
      maxTokens,
      maxRetries: 0,
      async onPayload(body, model) {
        const payload = (await options?.onPayload?.(body, model)) ?? body;
        return { ...(payload as object), max_output_tokens: maxTokens };
      },
    });
  };
}
