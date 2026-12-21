// A logical attachment names a verified checkout, never a directory
// provided by a client. The immutable tree lives independently in PandoFS.
import type { CommandAction, CommandResult, TreeAttachment } from "../../protocol/thread/v2.ts";
import type { Database } from "../../compute/engine/database.ts";
import { digest } from "../../compute/engine/proposal.ts";
import type { Scope } from "./scope.ts";

export type Mount = Extract<CommandAction, { kind: "attachments" | "attach" | "detach" }>;
// Only between the Dispatcher or Pi and the Compute Durable Object.
// One authenticated RPC per transfer window gives each page its own budget.
// The private progress receipt never enters the Thread journal or wire API.
export type Checkpoint = { kind: "attachmentProgress"; remaining: number };
export async function finishAttachment<T extends object>(next: () => Promise<T | Checkpoint>): Promise<T> {
  let previous = Infinity;
  for (;;) {
    const reply = await next();
    try {
      if (!("kind" in reply) || reply.kind !== "attachmentProgress") return structuredClone(reply) as T;
      const { remaining } = reply as Checkpoint;
      if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining >= previous)
        throw Error("No attachment progress");
      previous = remaining;
    } finally {
      (reply as Partial<Disposable>)[Symbol.dispose]?.();
    }
  }
}

export function attachments(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS computer_trees(
    computer TEXT, tree TEXT, revision INTEGER NOT NULL, explicit INTEGER NOT NULL,
    PRIMARY KEY(computer,tree));
    CREATE TABLE IF NOT EXISTS computer_tree_requests(
    id TEXT PRIMARY KEY, hash TEXT NOT NULL, revision INTEGER, receipt TEXT, remaining INTEGER)`);
  function applied(computer: string, tree: string, revision: number, explicit = false) {
    db.prepare(
      `INSERT INTO computer_trees VALUES(?,?,?,?)
      ON CONFLICT(computer,tree) DO UPDATE SET revision=excluded.revision,
      explicit=MAX(explicit,excluded.explicit)`,
    ).run(computer, tree, revision, Number(explicit));
  }
  function active(computer: string, tree: string) {
    return !!db
      .prepare(
        `SELECT 1 FROM processes WHERE approved=1
      AND (active=1 OR json_extract(NULLIF(data,''),'$.info.state') IN ('unknown','conflict','publishing'))
      AND json_extract(NULLIF(data,''),'$.info.computer')=?
      AND json_extract(NULLIF(data,''),'$.info.tree')=? LIMIT 1`,
      )
      .get(computer, tree);
  }
  function list(names: (id: string) => Scope, computer?: string | null): TreeAttachment[] {
    return db
      .prepare("SELECT * FROM computer_trees WHERE ? IS NULL OR computer=? ORDER BY computer,tree")
      .all(computer ?? null, computer ?? null)
      .map((row) => {
        const computer = String(row.computer),
          tree = String(row.tree);
        return {
          computer,
          tree,
          name: names(tree).name,
          revision: Number(row.revision),
          explicit: !!row.explicit,
          busy: active(computer, tree),
        };
      });
  }
  function begin(caller: string, action: Exclude<Mount, { kind: "attachments" }>) {
    const id = "attach:" + digest([caller, action.key]);
    const hash = digest(action);
    db.prepare("INSERT OR IGNORE INTO computer_tree_requests(id,hash) VALUES(?,?)").run(id, hash);
    const prior = db.prepare("SELECT * FROM computer_tree_requests WHERE id=?").get(id)!;
    if (prior.hash !== hash) throw Error("Conflicting attachment request");
    const pending = prior.remaining == null ? null : Number(prior.remaining);
    return {
      id: pending === null ? id : id + ":" + pending,
      receipt: prior.receipt ? (JSON.parse(String(prior.receipt)) as CommandResult) : undefined,
      pin(revision: number) {
        db.prepare("UPDATE computer_tree_requests SET revision=? WHERE id=? AND revision IS NULL").run(
          revision,
          id,
        );
        return Number(db.prepare("SELECT revision FROM computer_tree_requests WHERE id=?").get(id)!.revision);
      },
      checkpoint(remaining: number): Checkpoint {
        if (!Number.isSafeInteger(remaining) || remaining < 0 || (pending !== null && remaining >= pending))
          throw Error("No attachment progress");
        const change = db
          .prepare(
            "UPDATE computer_tree_requests SET remaining=? WHERE id=? AND remaining IS ? AND receipt IS NULL",
          )
          .run(remaining, id, pending);
        if (!Number(change.changes)) throw Error("Attachment changed");
        return { kind: "attachmentProgress", remaining };
      },
      finish(result: CommandResult) {
        const commit = () => {
          if (result.kind === "detached")
            db.prepare("DELETE FROM computer_trees WHERE computer=? AND tree=?").run(
              action.computer,
              action.tree,
            );
          if (result.kind === "attached")
            applied(action.computer, action.tree, result.attachment.revision, true);
          db.prepare("UPDATE computer_tree_requests SET receipt=? WHERE id=?").run(
            JSON.stringify(result),
            id,
          );
          return result;
        };
        return db.transactionSync ? db.transactionSync(commit) : commit();
      },
    };
  }
  return { applied, list, active, begin };
}
