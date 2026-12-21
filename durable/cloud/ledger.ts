import type { Database } from "../../compute/engine/database.ts";
import { digest } from "../../compute/engine/proposal.ts";

// Receipts is a single-installation ledger. Prefix its private table and
// trigger identifiers only. The pool, jobs, and staging tables stay shared.
// These statements are static SQL from Receipts. Data only uses parameters.
export function receipts(db: Database, key: string): Database {
  const prefix = "pc_" + digest(key).slice(0, 32) + "_";
  const scope = (q: string) =>
    q.replace(
      /\b(host|preparation|computer|computer_source|forget_installation|leases|output|scrollback|sprite_cleanup|active_checkout|inactive_checkout)\b/g,
      prefix + "$1",
    );
  return {
    exec: (q) => db.exec(scope(q)),
    prepare: (q) => db.prepare(scope(q)),
    transactionSync: db.transactionSync,
  };
}
