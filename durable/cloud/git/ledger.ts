// SQLite here belongs to one Project's Tree Durable Object. File bodies
// live in retained PandoFS revisions. Only approved, verified archive data
// can enter the temporary cache used between bounded import requests.
import type { Config, Commit, GitFile, Operation, Receipt, Step, Work } from "./model.ts";
import { check, initial } from "./model.ts";

const pageSize = 96;
export class Ledger {
  storage: DurableObjectStorage;
  sql: SqlStorage;
  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS git_records (k TEXT PRIMARY KEY,v TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS git_pages (k TEXT,n INTEGER,v TEXT NOT NULL,PRIMARY KEY(k,n))");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS git_cache (scope TEXT,id TEXT,part INTEGER,bytes BLOB NOT NULL,PRIMARY KEY(scope,id,part))",
    );
  }
  atomic<T>(f: () => T) {
    return this.storage.transactionSync(f);
  }
  get<T>(key: string): T | undefined {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM git_records WHERE k=?", key).toArray()[0];
    if (row) return JSON.parse(row.v) as T;
  }
  put(key: string, data: unknown) {
    this.sql.exec("INSERT OR REPLACE INTO git_records VALUES (?,?)", key, JSON.stringify(data));
  }
  remove(key: string) {
    this.sql.exec("DELETE FROM git_records WHERE k=?", key);
  }
  read<T>(key: string, offset = 0, max = Number.MAX_SAFE_INTEGER) {
    const start = Math.floor(offset / pageSize);
    const count = Math.ceil(((offset % pageSize) + max) / pageSize);
    const values: T[] = [];
    for (const { v } of this.sql.exec<{ v: string }>(
      "SELECT v FROM git_pages WHERE k=? AND n>=? AND n<? ORDER BY n",
      key,
      start,
      start + count,
    )) {
      values.push(...(JSON.parse(v) as T[]));
    }
    if (!offset && values.length <= max) return values;
    return values.slice(offset % pageSize, (offset % pageSize) + max);
  }
  write<T>(key: string, values: T[], start = 0) {
    check(start % pageSize === 0);
    if (!start) this.clear(key);
    for (let i = 0; i < values.length; i += pageSize) {
      const data = JSON.stringify(values.slice(i, i + pageSize));
      this.sql.exec("INSERT OR REPLACE INTO git_pages VALUES (?,?,?)", key, (start + i) / pageSize, data);
    }
  }
  append<T>(key: string, index: number, values: T[]) {
    this.sql.exec("INSERT OR REPLACE INTO git_pages VALUES (?,?,?)", key, index, JSON.stringify(values));
  }
  clear(key: string) {
    this.sql.exec("DELETE FROM git_pages WHERE k=?", key);
  }
  config() {
    return this.get<Config>("config") ?? initial();
  }
  snapshot(id: string | null): GitFile[] {
    return id ? this.read<GitFile>("files-" + id) : [];
  }
  commit(id: string) {
    const c = this.get<Commit>("commit-" + id);
    check(c && c.oid === id, "Git history is unavailable. Restore the original Project.");
    return c;
  }
  save(commit: Commit, files: GitFile[]) {
    this.put("commit-" + commit.oid, commit);
    this.write("files-" + commit.oid, files);
  }
  proposal(approval: string) {
    const op = this.get<Operation>("review-" + approval);
    check(op?.review.approval === approval, "Review this Git operation again in its original Project.");
    return op;
  }
  work(approval: string, start = 0, limit?: number) {
    return this.read<Work>("work-" + approval, start, limit);
  }
  checkpoint(value: Step) {
    this.put("step", value);
  }
  register(op: Operation, work: Work[], files: GitFile[]) {
    const id = op.review.approval;
    const proposals = this.get<string[]>("recent") ?? [];
    this.put("review-" + id, op);
    this.write("work-" + id, work);
    this.write("pending-" + id, files);
    const recent = [id, ...proposals.filter((p) => p !== id)];
    for (const expired of recent.splice(6)) {
      this.cleanup(expired);
    }
    this.put("recent", recent);
  }
  cleanup(id: string) {
    this.clear("work-" + id);
    this.clear("pending-" + id);
    this.clear("computed-" + id);
    this.remove("review-" + id);
    this.sql.exec("DELETE FROM git_cache WHERE scope=?", id);
  }
  receipt(id: string) {
    return this.get<Receipt>("done-" + id);
  }
  complete(config: Config, receipt: Receipt) {
    this.put("done-" + receipt.approval, receipt);
    this.put("config", { ...config, pending: null, version: config.version + 1 });
    this.remove("step");
    this.cleanup(receipt.approval);
  }
  // Keep each blob chunk below the SQLite row limit.
  cache(scope: string, id: string, part: number, bytes: Uint8Array) {
    this.sql.exec("INSERT OR REPLACE INTO git_cache VALUES (?,?,?,?)", scope, id, part, bytes);
  }
  has(scope: string, id: string) {
    return (
      this.sql.exec("SELECT 1 FROM git_cache WHERE scope=? AND id=? AND part=-1", scope, id).toArray()
        .length > 0
    );
  }
  drop(scope: string, id: string) {
    this.sql.exec("DELETE FROM git_cache WHERE scope=? AND id=?", scope, id);
  }
  *cached(scope: string, id: string) {
    for (const row of this.sql.exec<{ bytes: ArrayBuffer }>(
      "SELECT bytes FROM git_cache WHERE scope=? AND id=? ORDER BY part",
      scope,
      id,
    )) {
      yield new Uint8Array(row.bytes);
    }
  }
}
