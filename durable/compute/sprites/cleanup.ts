import type { Database } from "../database.ts";

// A cleanup helper needs a paid wake. Count attempts before starting and
// persist the bound even if the Worker disappears mid-request. Only the
// currently detached lease can qualify for an operator retry.
export function cleanupGuard(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS sprite_cleanup(
     lease TEXT PRIMARY KEY, remaining INTEGER NOT NULL, ticket TEXT UNIQUE NOT NULL)`);
  let inFlight = false;
  return {
    async run(lease: string, work: () => Promise<void>) {
      if (inFlight) throw Error("Cleanup in progress");
      db.prepare("INSERT OR IGNORE INTO sprite_cleanup VALUES(?,2,?)").run(lease, crypto.randomUUID());
      const result = db
        .prepare("UPDATE sprite_cleanup SET remaining=remaining-1 WHERE lease=? AND remaining>0")
        .run(lease);
      if (Number(result.changes) !== 1) throw Error("Cleanup needs owner confirmation");
      inFlight = true;
      try {
        await work();
      } finally {
        inFlight = false;
      }
    },
    blocked() {
      if (inFlight) return null;
      const row = db
        .prepare(
          `SELECT ticket FROM sprite_cleanup c JOIN leases l ON l.id=c.lease
        WHERE c.remaining=0 AND l.active=1 AND EXISTS(SELECT 1 FROM computer WHERE machine IS NOT NULL) LIMIT 1`,
        )
        .get();
      return row ? String(row.ticket) : null;
    },
    retry(ticket: string) {
      if (this.blocked() !== ticket) throw Error("Unknown cleanup");
      const result = db
        .prepare("UPDATE sprite_cleanup SET ticket=?,remaining=1 WHERE ticket=? AND remaining=0")
        .run(crypto.randomUUID(), ticket);
      if (Number(result.changes) !== 1) throw Error("Cleanup unavailable");
    },
  };
}
