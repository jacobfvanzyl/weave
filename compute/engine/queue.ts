// One private database per pool, shared by all of its callers. The caller
// keeps the approved operation. The provider owns launch and publication receipts.
// This queue stores only routing evidence, FIFO order, charges and idle leases.
import type { Database } from "./database.ts";
import type { Lease } from "../contract/index.ts";

export type Refusal = "cancelled" | "expired" | "denied" | "budget" | "stale" | "failed";
export type Ticket = {
  id: string;
  digest: string;
  computer: string;
  source: string;
  state: "queued" | "running" | "shared" | "retained" | "releasing" | "done" | Refusal;
  charge: number;
  deadline: number;
  lease: string | null;
};

export class Queue {
  readonly #db: Database;
  readonly id: string;
  readonly limit: number;
  constructor(db: Database, limit: number) {
    this.#db = db;
    this.limit = limit;
    db.exec(`
      CREATE TABLE IF NOT EXISTS compute_pool (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS compute_hosts (host TEXT PRIMARY KEY, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS compute_queue (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, digest TEXT NOT NULL,
        computer TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
        deadline INTEGER NOT NULL, charge INTEGER NOT NULL DEFAULT 0, lease TEXT
      );
      CREATE TABLE IF NOT EXISTS compute_lanes (id TEXT PRIMARY KEY, lane TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS compute_order ON compute_queue(computer,state,seq);
      CREATE INDEX IF NOT EXISTS compute_due ON compute_queue(state,deadline);
      CREATE INDEX IF NOT EXISTS compute_paid ON compute_queue(charge) WHERE charge>0;
    `);
    db.prepare("INSERT OR IGNORE INTO compute_pool VALUES(1,?)").run(crypto.randomUUID());
    this.id = String(db.prepare("SELECT id FROM compute_pool").get()!.id);
  }

  get spent() {
    return Number(
      this.#db.prepare("SELECT coalesce(sum(charge),0) AS spent FROM compute_queue WHERE charge>0").get()!
        .spent,
    );
  }
  get remaining() {
    return Math.max(0, this.limit - this.spent);
  }

  // Two distinct connector paths can reach one permanent Host. Claim its
  // verified identity after hello and before any Environment setup.
  owns({ host, source }: { host?: string; source: string }, claim = false) {
    if (!host) return true;
    if (claim) this.#db.prepare("INSERT OR IGNORE INTO compute_hosts VALUES(?,?)").run(host, source);
    const row = this.#db.prepare("SELECT source FROM compute_hosts WHERE host=?").get(host);
    return !row || row.source === source;
  }

  status(computer: string) {
    const counts = { queued: 0, running: 0, retained: 0, releasing: 0 };
    for (const { state, n } of this.#db
      .prepare(
        `
      SELECT state,count(*) AS n FROM compute_queue WHERE computer=?
        AND state IN ('queued','running','shared','retained','releasing') GROUP BY state`,
      )
      .iterate(computer)) {
      counts[state === "shared" ? "running" : (state as keyof typeof counts)] += Number(n);
    }
    return counts;
  }

  find(id: string) {
    return this.#db.prepare("SELECT * FROM compute_queue WHERE id=?").get(id) as Ticket | undefined;
  }

  enqueue(id: string, digest: string, computer: string, source: string, deadline: number, lane?: string) {
    // A missing lane is the historical, machine-wide reservation. It
    // conflicts with every new command, including after a rolling upgrade.
    if (lane !== undefined) {
      this.#db.prepare("INSERT OR IGNORE INTO compute_lanes VALUES (?,?)").run(id, lane);
      if (this.#db.prepare("SELECT lane FROM compute_lanes WHERE id=?").get(id)?.lane !== lane)
        throw Error("Command scope changed");
    }
    this.#db
      .prepare(
        `INSERT INTO compute_queue(id,digest,computer,source,state,deadline)
      VALUES(?,?,?,?,'queued',?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(id, digest, computer, source, deadline);
    return this.find(id)!;
  }

  first(computer: string, id: string) {
    return this.#db
      .prepare(
        `SELECT q.id FROM compute_queue q LEFT JOIN compute_lanes l ON l.id=q.id
        LEFT JOIN compute_lanes mine ON mine.id=?
        WHERE q.computer=? AND q.state IN ('queued','running')
          AND (mine.lane IS NULL OR l.lane IS NULL OR l.lane=mine.lane)
        ORDER BY seq LIMIT 1`,
      )
      .get(id, computer)?.id;
  }

  // Claim the oldest eligible job and debit its entire ceiling in one
  // statement. Crashes, retries and overlapping approvals cannot buy it twice.
  claim(item: Ticket, cost: number, now: number) {
    const result = this.#db
      .prepare(
        `UPDATE compute_queue SET state='running',charge=?
      WHERE id=? AND state='queued' AND deadline>?
        AND seq=(SELECT min(q.seq) FROM compute_queue q LEFT JOIN compute_lanes l ON l.id=q.id
          LEFT JOIN compute_lanes mine ON mine.id=?
          WHERE q.computer=? AND q.state IN ('queued','running')
          AND (mine.lane IS NULL OR l.lane IS NULL OR l.lane=mine.lane))
        AND (?=0 OR ? >= (SELECT coalesce(sum(charge),0) FROM compute_queue WHERE charge>0))`,
      )
      .run(cost, item.id, now, item.id, item.computer, cost, this.limit - cost);
    return result.changes === 1;
  }

  settle(id: string, state: "done" | Refusal) {
    this.#db
      .prepare("UPDATE compute_queue SET state=? WHERE id=? AND state IN ('queued','running','shared')")
      .run(state, id);
  }

  share(id: string) {
    this.#db.prepare("UPDATE compute_queue SET state='shared' WHERE id=? AND state='running'").run(id);
  }

  // Called in the same SQLite transaction as the new Process deadline.
  charge(id: string, cost: number, limit: number) {
    return (
      this.#db
        .prepare(
          `UPDATE compute_queue SET charge=charge+?
      WHERE id=? AND state IN ('running','shared') AND charge<=?
        AND ? >= (SELECT coalesce(sum(charge),0) FROM compute_queue WHERE charge>0)`,
        )
        .run(cost, id, limit - cost, this.limit - cost).changes === 1
    );
  }

  retain(id: string, lease: Lease, until: number) {
    // Only the original publication starts the clock. Replays see that same
    // deadline, even if the caller lost the publication acknowledgement.
    this.#db
      .prepare(
        `UPDATE compute_queue SET state='retained',lease=?,deadline=?
      WHERE id=? AND state IN ('running','shared') AND computer=?`,
      )
      .run(lease.id, until, id, lease.computer);
    return this.find(id)!.state === "retained";
  }

  expire(now: number, release?: string) {
    this.#db
      .prepare("UPDATE compute_queue SET state='expired' WHERE state='queued' AND deadline<=?")
      .run(now);
    this.#db
      .prepare(
        `UPDATE compute_queue SET state='releasing',deadline=?
      WHERE state='retained' AND (deadline<=? OR computer=?)`,
      )
      .run(now, now, release ?? null);
    return this.#db
      .prepare("SELECT * FROM compute_queue WHERE state='releasing' AND deadline<=?")
      .all(now) as Ticket[];
  }

  retry(id: string, at: number) {
    this.#db.prepare("UPDATE compute_queue SET deadline=? WHERE id=? AND state='releasing'").run(at, id);
  }

  released(id: string) {
    this.#db.prepare("UPDATE compute_queue SET state='done' WHERE id=? AND state='releasing'").run(id);
  }

  wake() {
    return this.#db
      .prepare(
        `SELECT min(deadline) AS at FROM compute_queue
      WHERE state IN ('retained','releasing','queued')`,
      )
      .get()!.at as number | null;
  }
}
