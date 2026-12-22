// One private SQLite database and one provider owner per logical Computer.
// Output and its replay offset commit together, independently of any client.
import type { Database } from "./database.ts";
import { isDeepStrictEqual } from "node:util";
import type { Execution, Lease, Output, ProcessStatus } from "../contract/index.ts";
import type { Placement } from "./placement.ts";
export type Identity = { name: string; label: string; id?: string; spendCents?: number; deleting?: boolean };

// Private execution evidence. Neither the writer nor machine identity is
// exposed through ProcessHandle or the Thread journal.
export type ReservationProof = {
  live?: true;
  stopped?: boolean;
  writer: { replica: string; id: string };
  root: { device: string; inode: string };
  pending?: { operation: string; root: string } | null;
  sealed?: boolean;
  verified?: boolean;
};

export type Run = {
  startedAt?: number;
  reservation?: ReservationProof;
  handle: ProcessStatus["handle"];
  exit: ProcessStatus["exit"];
  published: number | null;
  base: number;
  deadline: number;
  session?: string;
  remote?: import("../contract/machine.ts").Remote;
  // Persist before dispatch. Legacy sessions never acquire a new supervisor.
  supervised?: true;
  reaped?: true;
  cancelling?: boolean;
  disconnected?: number;
  lost?: boolean;
  unconfirmed?: true;
  gap?: boolean;
};
export type Reservation = {
  lease: Lease;
  request: Execution;
  state: "acquired" | "prepared" | "installing" | "attached" | "detached" | "released";
  missing?: number;
  synchronized?: true;
  // A confirmed Environment removal survives an ambiguous provider stop.
  cleaned?: true;
  run?: Run;
};

// Only a successful, bounded transfer step may issue this signal. A lost
// reply or an interrupted helper is never proof that work can continue.
export class TransferPending extends Error {
  readonly remaining: number;
  constructor(remaining: number) {
    super("Transfer checkpoint");
    this.remaining = remaining;
  }
}

const limit = 64 * 1024;

export class Receipts {
  #db: Database;
  readonly source: string;
  active = new Map<string, Reservation>();
  machine: Identity | null = null;

  constructor(db: Database, placement: Placement, organization: string) {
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
      CREATE TABLE IF NOT EXISTS scrollback (id TEXT, offset INTEGER, stream TEXT, bytes BLOB, PRIMARY KEY(id,offset));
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

  // Called only after the assigned provider has independently confirmed a
  // cold stop. Keep the lost run, output and request key. The queue and
  // Process must commit with this receipt, before changing either cache.
  releaseLost(entry: Reservation, commit: () => void) {
    if (
      !this.#db.transactionSync ||
      this.active.size !== 1 ||
      this.active.get(entry.lease.id) !== entry ||
      !entry.run?.lost ||
      entry.run.exit ||
      !this.machine
    )
      throw Error("Unconfirmed lost reservation");
    this.#db.transactionSync(() => {
      const released = this.#db
        .prepare(
          "UPDATE leases SET active=0,receipt=? WHERE id=? AND request_key=? AND active=1 AND receipt=?",
        )
        .run(
          JSON.stringify({ ...entry, state: "released" }),
          entry.lease.id,
          entry.request.key,
          JSON.stringify(entry),
        );
      const unbound = this.#db
        .prepare("UPDATE computer SET machine=NULL WHERE id=1 AND machine=?")
        .run(JSON.stringify(this.machine));
      if (Number(released.changes) !== 1 || Number(unbound.changes) !== 1)
        throw Error("Computer reservation changed");
      commit();
    });
    this.active.delete(entry.lease.id);
    this.machine = null;
  }

  preparedDirectory() {
    return this.#db.prepare("SELECT directory FROM preparation WHERE id=1").get()?.directory;
  }

  // Write intent before sending any script. Even a lost response or a provider
  // crash can only lead to a read-only check of this same private directory.
  preparation(allowCreate: boolean) {
    const directory = this.preparedDirectory();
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

  frame(entry: Reservation, run: Run, chunks: readonly Output[]) {
    const write = () => {
      for (const chunk of chunks)
        this.append(run.handle.id, chunk.stream, Buffer.from(chunk.bytes), undefined, true);
      this.#db
        .prepare("UPDATE leases SET receipt=? WHERE id=?")
        .run(JSON.stringify({ ...entry, run }), entry.lease.id);
    };
    if (this.#db.transactionSync) this.#db.transactionSync(write);
    else {
      this.#db.exec("SAVEPOINT receive_output");
      try {
        write();
        this.#db.exec("RELEASE receive_output");
      } catch (error) {
        this.#db.exec("ROLLBACK TO receive_output; RELEASE receive_output");
        throw error;
      }
    }
    Object.assign(entry.run!, run);
  }

  append(id: string, stream: Output["stream"], bytes: Buffer, offset = this.offset(id), nested = false) {
    if (!bytes.length) return;
    // Keep a rolling tail for attached clients and a separate bounded
    // prefix for command results. Offsets always count unencoded bytes.
    const end = offset + bytes.length;
    const write = () => {
      this.#db.prepare("INSERT INTO scrollback VALUES(?,?,?,?)").run(id, end, stream, bytes.subarray(-limit));
      this.#db.prepare("DELETE FROM scrollback WHERE id=? AND offset<=?").run(id, end - limit);
      this.#preview(id, stream, bytes, offset);
    };
    if (nested) return write();
    if (this.#db.transactionSync) return this.#db.transactionSync(write);
    this.#db.exec("SAVEPOINT append_frame");
    try {
      write();
      this.#db.exec("RELEASE append_frame");
    } catch (error) {
      this.#db.exec("ROLLBACK TO append_frame; RELEASE append_frame");
      throw error;
    }
  }

  tail(id: string, cursor: number) {
    const end = this.offset(id);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > end) throw Error("Invalid cursor");
    const output: Output[] = [];
    let next = cursor;
    let gap = false;
    let room = 16384;
    for (const row of this.#db
      .prepare("SELECT stream,bytes,offset FROM scrollback WHERE id=? AND offset>? ORDER BY offset")
      .iterate(id, cursor)) {
      const data = row.bytes as Uint8Array;
      const start = Number(row.offset) - data.length;
      const from = Math.max(start, end - limit, next);
      if (from > next) gap = true;
      const bytes = data.subarray(from - start, from - start + room);
      if (bytes.length) output.push({ stream: row.stream as Output["stream"], bytes });
      next = from + bytes.length;
      room -= bytes.length;
      if (!room || output.length >= 128) break;
    }
    return { output, next, gap, end };
  }

  #preview(id: string, stream: Output["stream"], bytes: Buffer, offset: number) {
    // Retain a bounded prefix for shell previews. Keep counting raw output
    // bytes after overflow so a reconnect cannot replay them as new output.
    const last = this.offset(id);
    if (offset !== last || last > limit) {
      if (last <= limit) {
        this.#db
          .prepare("INSERT INTO output VALUES(?,?,?,?)")
          .run(id, offset + bytes.length, stream, Buffer.alloc(0));
        return;
      }
      this.#db
        .prepare("UPDATE output SET offset=? WHERE id=? AND offset=?")
        .run(offset + bytes.length, id, last);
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
      if (output.length === 0 && cursor !== next - bytes.length) {
        if (cursor === 0 && !bytes.length) break;
        throw Error("Invalid cursor");
      }
      if (bytes.length) output.push({ stream: row.stream as Output["stream"], bytes });
    }
    return { output, next };
  }
}
