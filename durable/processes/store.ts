import type { Database } from "../compute/database.ts";
import type { ProcessInfo } from "../../protocol/thread/v2.ts";
import type { Operation, Receipt } from "../../protocol/compute/service.ts";
import { inaccessible, type Plan, ProcessRequestError } from "./contract.ts";

export const planLifetime = 24 * 60 * 60 * 1000;
export const expired = "Process plan expired. Review a new plan with a new key.";

// The queue and directory share a failure boundary. In particular a renewal
// cannot commit only its debit or only the extended deadline.
export type Job = {
  caller: string;
  hash: string;
  plan: Plan;
  op: Operation;
  info: ProcessInfo;
  approved: boolean;
  dispatched?: boolean;
  stop?: boolean;
  receipt?: Receipt;
  // Private owner evidence. The command outcome stays unknown forever.
  coldRelease?: { machine: string; lease: string; home: string; at: number };
  renew?: number;
};
export class ProcessStore {
  readonly db: Database;
  constructor(db: Database) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS processes (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, caller TEXT NOT NULL,
        request TEXT NOT NULL, approved INTEGER NOT NULL, active INTEGER NOT NULL,
        created INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(caller, request)
      );
      CREATE INDEX IF NOT EXISTS active_processes ON processes(active) WHERE active=1;
      CREATE INDEX IF NOT EXISTS pending_plans ON processes(created) WHERE approved=0 AND data!='';
      CREATE TABLE IF NOT EXISTS process_controls (
        caller TEXT, key TEXT, hash TEXT NOT NULL, delivered INTEGER NOT NULL,
        PRIMARY KEY(caller, key)
      );
    `);
  }

  atomic<T>(f: () => T) {
    if (this.db.transactionSync) return this.db.transactionSync(f);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = f();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  read(id: string, proposed = false): Job {
    const row = this.db
      .prepare("SELECT data FROM processes WHERE id=? AND (approved=1 OR ?)")
      .get(id, Number(proposed));
    if (!row?.data) throw Error(inaccessible);
    return JSON.parse(String(row.data));
  }

  prior(caller: string, request: string): Job | undefined {
    const row = this.db
      .prepare("SELECT data FROM processes WHERE caller=? AND request=?")
      .get(caller, request);
    if (row?.data === "") throw new ProcessRequestError(expired);
    if (row) return JSON.parse(String(row.data));
  }

  save(job: Job) {
    const { info, caller, op, approved, receipt } = job;
    this.db
      .prepare(
        `INSERT INTO processes(id,caller,request,approved,active,created,data) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET approved=excluded.approved,active=excluded.active,data=excluded.data`,
      )
      .run(
        info.id,
        caller,
        op.key,
        Number(approved),
        Number(approved && !receipt),
        info.createdAt,
        JSON.stringify(job),
      );
  }

  active(now: number) {
    // Drop unapproved command bodies but never recycle an old approval key
    // for today's default Computer or a different revision.
    this.db
      .prepare("UPDATE processes SET data='' WHERE approved=0 AND data!='' AND created<?")
      .run(now - planLifetime);
    return this.db
      .prepare("SELECT id FROM processes WHERE active=1")
      .all()
      .map((r) => String(r.id));
  }

  *list(before = Number.MAX_SAFE_INTEGER) {
    for (const row of this.db
      .prepare("SELECT seq,data FROM processes WHERE approved=1 AND seq<? ORDER BY seq DESC")
      .iterate(before))
      yield { seq: Number(row.seq), job: JSON.parse(String(row.data)) as Job };
  }

  // Never record keystrokes. If a write lost its acknowledgement, a
  // duplicate can only observe that uncertainty. It cannot write again.
  duplicate(caller: string, key: string, hash: string) {
    const row = this.db
      .prepare("SELECT hash,delivered FROM process_controls WHERE caller=? AND key=?")
      .get(caller, key);
    if (!row) return false;
    if (row.hash !== hash) throw new ProcessRequestError("Conflicting Process control key");
    if (!row.delivered) throw Error("Input delivery unknown. Inspect output before continuing.");
    return true;
  }

  control(caller: string, key: string, hash: string, delivered: boolean) {
    this.db.prepare("INSERT INTO process_controls VALUES(?,?,?,?)").run(caller, key, hash, Number(delivered));
  }

  delivered(caller: string, key: string) {
    this.db.prepare("UPDATE process_controls SET delivered=1 WHERE caller=? AND key=?").run(caller, key);
  }
}
