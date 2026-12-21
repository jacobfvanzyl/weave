import { type DatabaseSync } from "node:sqlite";
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { Binding, Delivery } from "../../compute/contract/machine.ts";
import { check, hash, privateDir, syncDirectory, type Folder } from "./helper.ts";
import { policy, type Source } from "./selection.ts";
import type { Leg } from "./transfer.ts";

export type Claim = { source: Source; computer: string; continuous: boolean };
export type Run = {
  binding: Binding;
  claim: Claim;
  pair: string;
  scope: string;
  copy?: Folder;
  base: string | null;
  phase: "preparing" | "ready" | "in-use" | "return" | "settled" | "aborted";
  leg?: Leg;
  serial: number;
  delivered: Delivery;
  decision?: import("./hosted.ts").Decision;
  hydrated?: boolean;
  ownership?: { uid: number; gid: number };
};

export class State {
  constructor(
    readonly db: DatabaseSync,
    readonly home: string,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pando_claims (ref TEXT PRIMARY KEY, claim TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pando_pairs (pair TEXT PRIMARY KEY, root TEXT, identity TEXT, retired INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pando_commands (id TEXT PRIMARY KEY, pair TEXT NOT NULL, source TEXT, state TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS pando_lock ON pando_commands(source) WHERE source IS NOT NULL;
    `);
  }
  register(key: string, claim: Claim) {
    const text = JSON.stringify(claim);
    const ref = hash(JSON.stringify([key, claim, policy]));
    this.db.prepare("INSERT OR IGNORE INTO pando_claims VALUES(?,?)").run(ref, text);
    check(equal(this.claim(ref), claim));
    return ref;
  }
  claim(ref: string): Claim {
    const row = this.db.prepare("SELECT claim FROM pando_claims WHERE ref=?").get(ref);
    check(row, "No directory grant");
    return JSON.parse(String(row.claim));
  }
  row(b: Binding): Run | undefined {
    const row = this.db.prepare("SELECT state FROM pando_commands WHERE id=?").get(b.id);
    if (!row) return;
    const run = JSON.parse(String(row.state)) as Run;
    check(equal(run.binding, JSON.parse(JSON.stringify(b))), "Command scope changed");
    return run;
  }
  start(b: Binding, claim: Claim) {
    const old = this.row(b);
    if (old) return old;
    const scope = hash(JSON.stringify([policy, claim.source, b.computer, b.identity]));
    // Retired disposable copies never reuse a missing receiver journal.
    const count = this.db
      .prepare("SELECT count(*) n FROM pando_pairs WHERE retired=1 AND substr(pair,1,32)=?")
      .get(scope.slice(0, 32))!;
    const pair = scope.slice(0, 32) + hash(scope + "/" + String(count.n)).slice(0, 32);
    const base = this.db.prepare("SELECT * FROM pando_pairs WHERE pair=? AND NOT retired").get(pair);
    const r: Run = {
      binding: b,
      claim,
      pair,
      scope,
      base: base?.root ? String(base.root) : null,
      phase: "preparing",
      serial: 0,
      delivered: { state: "preparing", transferred: 0, returned: 0 },
    };
    check(
      !this.db.prepare("SELECT id FROM pando_commands WHERE source=?").get(claim.source.root),
      "Finish the pending return for this folder first",
    );
    this.db
      .prepare("INSERT INTO pando_commands VALUES(?,?,?,?)")
      .run(b.id, pair, claim.source.root, JSON.stringify(r));
    return r;
  }
  mark(r: Run) {
    const path = join(privateDir(join(this.home, "returns")), hash(r.claim.source.root));
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, r.binding.id);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(dirname(path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      check(readFileSync(path, "utf8") === r.binding.id, "Outstanding return for this checkout");
    }
  }
  clear(r: Run) {
    const path = join(this.home, "returns", hash(r.claim.source.root));
    try {
      if (readFileSync(path, "utf8") === r.binding.id) {
        unlinkSync(path);
        syncDirectory(dirname(path));
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  save(r: Run) {
    const done = r.phase === "settled" || r.phase === "aborted";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const old = this.db.prepare("SELECT identity,retired FROM pando_pairs WHERE pair=?").get(r.pair);
      if (old?.identity && r.copy) check(old.identity === r.copy.identity, "Computer folder was replaced");
      const retired = r.leg?.released || (r.phase === "aborted" && !!r.leg?.sending && !r.leg.done);
      check(!old?.retired || retired, "Missing receiver");
      this.db
        .prepare(
          `INSERT INTO pando_pairs VALUES(?,?,?,?) ON CONFLICT(pair) DO UPDATE SET
        root=excluded.root,identity=coalesce(excluded.identity,pando_pairs.identity),retired=excluded.retired`,
        )
        .run(r.pair, r.base, r.copy?.identity ?? null, retired ? 1 : 0);
      this.db
        .prepare("UPDATE pando_commands SET state=?,source=? WHERE id=?")
        .run(JSON.stringify(r), done ? null : r.claim.source.root, r.binding.id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (done) this.clear(r);
  }
}
