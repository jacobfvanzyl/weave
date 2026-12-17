// One private SQLite database and one provider owner per logical Computer.
// Output and its replay offset commit together, independently of Pi's journal.
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Execution, Lease, Output, ProcessStatus } from "../../protocol/compute/index.ts";
import type { Placement } from "./placement.ts";
export type Identity = { name: string; label: string; id?: string; deleting?: boolean };

// Private execution evidence. Neither the writer nor machine identity is
// exposed through ProcessHandle or the Thread journal.
export type ReservationProof = {
  writer: { replica: string; id: string };
  root: { device: string; inode: string };
  pending?: { operation: string; root: string } | null;
  sealed?: boolean;
  verified?: boolean;
};

export type Run = {
  reservation?: ReservationProof;
  handle: ProcessStatus["handle"];
  exit: ProcessStatus["exit"];
  published: number | null;
  base: number;
  deadline: number;
  session?: string;
  cancelling?: boolean;
  disconnected?: number;
  lost?: boolean;
  unconfirmed?: true;
  gap?: boolean;
};
export type Reservation = {
  lease: Lease;
  request: Execution;
  state: "acquired" | "prepared" | "attached" | "detached" | "released";
  run?: Run;
};

const limit = 64 * 1024;

export class Receipts {
  #db: DatabaseSync;
  readonly source: string;
  active = new Map<string, Reservation>();
  machine: Identity | null = null;

  constructor(db: DatabaseSync, placement: Placement, organization: string) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT);
      CREATE TABLE IF NOT EXISTS preparation (id INTEGER PRIMARY KEY CHECK(id=1), directory TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS computer (id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT, machine TEXT);
      CREATE TABLE IF NOT EXISTS computer_source (id INTEGER PRIMARY KEY CHECK(id=1), nonce TEXT NOT NULL);
      -- Forget all evidence for a disposed machine in the same atomic write.
      CREATE TRIGGER IF NOT EXISTS forget_installation AFTER UPDATE OF machine ON computer
        WHEN NEW.machine IS NULL BEGIN
          DELETE FROM host;
          DELETE FROM preparation;
        END;
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, request_key TEXT UNIQUE, active INTEGER, receipt TEXT);
      CREATE TABLE IF NOT EXISTS output (id TEXT, offset INTEGER, stream TEXT, bytes BLOB, PRIMARY KEY(id,offset));
    `);
    const binding = { placement, organization };
    db.prepare("INSERT OR IGNORE INTO computer VALUES(1,?,null)").run(JSON.stringify(binding));
    const row = db.prepare("SELECT binding,machine FROM computer").get()!;
    if (!isDeepStrictEqual(binding, JSON.parse(String(row.binding))))
      throw Error("Incompatible Computer store");
    // A new database behind the same logical name is a different target.
    db.prepare("INSERT OR IGNORE INTO computer_source VALUES(1,?)").run(crypto.randomUUID());
    this.source = String(db.prepare("SELECT nonce FROM computer_source WHERE id=1").get()!.nonce);
    this.machine = JSON.parse(String(row.machine));
    for (const row of db.prepare("SELECT receipt FROM leases WHERE active=1").iterate()) {
      const entry: Reservation = JSON.parse(String(row.receipt));
      this.active.set(entry.lease.id, entry);
    }
  }

  host() {
    return this.#db.prepare("SELECT identity FROM host WHERE id=1").get()?.identity;
  }

  bindHost(identity: string) {
    this.#db.prepare("INSERT INTO host VALUES(1,?)").run(identity);
  }

  bind(machine: Identity | null) {
    this.#db.prepare("UPDATE computer SET machine=?").run(machine && JSON.stringify(machine));
    this.machine = machine;
  }

  // Write intent before sending any script. Even a lost response or a provider
  // crash can only lead to a read-only check of this same private directory.
  preparation(allowCreate: boolean) {
    const directory = this.#db.prepare("SELECT directory FROM preparation WHERE id=1").get()?.directory;
    if (typeof directory === "string") return { directory, create: false };
    if (!allowCreate) throw Error("No Environment receipt");
    const name = "weave-env-" + crypto.randomUUID();
    this.#db.prepare("INSERT INTO preparation VALUES(1,?)").run(name);
    return { directory: name, create: true };
  }

  save(r: Reservation) {
    this.#db
      .prepare(
        `INSERT INTO leases VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      active=excluded.active, receipt=excluded.receipt`,
      )
      .run(r.lease.id, r.request.key, Number(r.state !== "released"), JSON.stringify(r));
    if (r.state === "released") this.active.delete(r.lease.id);
    else this.active.set(r.lease.id, r);
  }

  find(field: "request_key" | "id", value: string): Reservation | undefined {
    const row = this.#db.prepare("SELECT id,receipt FROM leases WHERE " + field + "=?").get(value);
    if (row) return this.active.get(String(row.id)) ?? JSON.parse(String(row.receipt));
  }

  offset(id: string) {
    return Number(this.#db.prepare("SELECT MAX(offset) AS end FROM output WHERE id=?").get(id)?.end ?? 0);
  }

  append(id: string, stream: Output["stream"], bytes: Buffer) {
    if (!bytes.length) return;
    const offset = this.offset(id);
    // Retain a bounded prefix for shell previews. Keep counting raw output
    // bytes after overflow so a reconnect cannot replay them as new output.
    if (offset > limit) {
      this.#db
        .prepare("UPDATE output SET offset=? WHERE id=? AND offset=?")
        .run(offset + bytes.length, id, offset);
    } else {
      this.#db
        .prepare("INSERT INTO output VALUES(?,?,?,?)")
        .run(id, offset + bytes.length, stream, bytes.subarray(0, limit - offset));
    }
  }

  read(id: string, cursor: number) {
    const end = this.offset(id);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > end) throw Error("Invalid cursor");
    if (cursor >= limit && end > limit) throw Error("Output gap");
    const output: Output[] = [];
    let next = cursor;
    for (const row of this.#db
      .prepare("SELECT stream,bytes,offset FROM output WHERE id=? AND offset>? ORDER BY offset")
      .iterate(id, cursor)) {
      const bytes = row.bytes as Uint8Array;
      next = Math.min(limit, Number(row.offset));
      if (output.length === 0 && cursor !== next - bytes.length) throw Error("Invalid cursor");
      if (bytes.length) output.push({ stream: row.stream as Output["stream"], bytes });
    }
    return { output, next };
  }
}
