// A private, per-Computer supervisor. SQLite remembers ownership and intent.
// Only PandoFS records checkpoints, active conflicts and accepted revisions.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { EntryNode, RevisionId } from "@pandofs/contracts/sdk";
import { storeSpec, type Repository } from "./repository.ts";
import { invoke } from "./helper.ts";

type Options = {
  mode: "--unencrypted-dev";
  repository: Repository;
  binary: string;
  privateDirectory: string;
};
type Row = {
  id: string;
  tree: string;
  directory: string;
  state: string;
  replica: string | null;
  intent: "creating" | "watching" | "paused" | "detached";
};
type Entry = ({ name: string } & EntryNode) | null;
export type ConflictReview = {
  revision: RevisionId;
  ancestor: RevisionId;
  remote_revision: RevisionId;
  base: string;
  local: string;
  remote: string;
  paths: { parent: string; base: Entry; local: Entry; remote: Entry }[];
};
type Status = {
  replica: string;
  published: RevisionId;
  applied: RevisionId;
  base: RevisionId;
  dirty: boolean;
  pending: number;
  conflict: boolean;
  transferred: number;
  detached: boolean;
  failed: boolean;
  // Machine-local only. Never include the path in a Thread tool response.
  blocked: { kind: "ancestor" | "occupied" | "restricted" | "spelling"; path: string } | null;
};
export type PermanentAttachment = Row & {
  status?: Status;
  worker: "stopped" | "starting" | "running" | "retrying";
};
type Worker = { stop: () => Promise<void>; phase: PermanentAttachment["worker"] };

function inside(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}

function args(opts: Options, row: Row) {
  return [
    opts.mode,
    row.state,
    storeSpec(opts.repository),
    row.tree,
    row.replica ?? "",
    basename(row.directory),
  ];
}

function follow(opts: Options, row: Row, report: (s: Status) => void) {
  const child = spawn(opts.binary, [...args(opts, row), "--follow"], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      const value: Status = JSON.parse(line);
      if (value.replica !== row.replica) throw Error("Wrong replica");
      report(value);
    } catch {
      child.stdin.end();
    }
  });
  child.stdin.on("error", () => {}); // the child can exit first on conflict
  const done = new Promise<void>((finish) => {
    child.on("error", () => child.stdin.destroy());
    child.once("close", () => finish());
  });
  return {
    done,
    stop: () => {
      child.stdin.end();
      return done;
    },
  };
}

export class PermanentAttachments {
  #db: DatabaseSync;
  #options: Options;
  #workers = new Map<string, Worker>();
  #last = new Map<string, Status>();
  #tail = Promise.resolve();
  #closing?: Promise<void>;
  #waits = new AbortController();

  constructor(options: Options) {
    const { mode, repository, binary, privateDirectory } = options;
    if (
      mode !== "--unencrypted-dev" ||
      ![binary, privateDirectory].every(isAbsolute) ||
      realpathSync(privateDirectory) !== privateDirectory ||
      lstatSync(privateDirectory).mode & 0o077
    )
      throw Error("Expected private development paths");
    const spec = storeSpec(repository);
    this.#options = structuredClone(options);
    // A second supervisor cannot resume the same attachments. A process
    // crash releases this lock without a timeout or an expiring lease.
    this.#db = new DatabaseSync(join(privateDirectory, "attachments.sqlite"));
    try {
      this.#db.exec(`PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS authority (id INTEGER PRIMARY KEY CHECK(id=1), repository TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS attachments (
          id TEXT PRIMARY KEY, tree TEXT NOT NULL, directory TEXT UNIQUE NOT NULL,
          state TEXT UNIQUE NOT NULL, replica TEXT UNIQUE,
          intent TEXT NOT NULL CHECK(intent IN ('creating','watching','paused','detached')),
          CHECK ((intent='creating') = (replica IS NULL))
        ) STRICT;
        COMMIT;`);
      this.#db.prepare("INSERT OR IGNORE INTO authority VALUES (1,?)").run(spec);
      if (this.#db.prepare("SELECT repository FROM authority").get()?.repository !== spec)
        throw Error("Different attachment repository");
    } catch (error) {
      this.#db.close();
      throw error;
    }
    for (const row of this.#rows()) this.#start(row);
  }

  #rows() {
    return this.#db.prepare("SELECT * FROM attachments ORDER BY rowid").all() as Row[];
  }
  #view(row: Row): PermanentAttachment {
    const status = this.#last.get(row.id);
    return {
      ...row,
      status: status ? structuredClone(status) : undefined,
      worker: this.#workers.get(row.id)?.phase ?? "stopped",
    };
  }
  list() {
    return this.#rows().map((row) => this.#view(row));
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closing) return Promise.reject(Error("Attachment supervisor closed"));
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  #call<T>(row: Row, action: object) {
    return invoke<T>(
      this.#options.binary,
      args(this.#options, row),
      action,
      "Attachment operation incomplete. Retain both directories.",
    );
  }
  #start(row: Row) {
    if (this.#closing || row.intent !== "watching" || this.#workers.has(row.id)) return;
    const worker: Worker = { phase: "starting", stop: async () => {} };
    this.#workers.set(row.id, worker);
    let delay = 1000;
    const launch = () => {
      worker.phase = "starting";
      const child = follow(this.#options, row, (status) => {
        delay = 1000;
        worker.phase = "running";
        this.#last.set(row.id, status);
      });
      worker.stop = child.stop;
      void child.done.then(() => {
        if (this.#workers.get(row.id) !== worker) return;
        // PandoFS stops its watcher at conflicts. Recheck for a resolution
        // from another Computer, and recover from unexpected worker exits.
        worker.phase = "retrying";
        const last = this.#last.get(row.id);
        if (last && !last.conflict) last.failed = true;
        const timer = setTimeout(launch, last?.conflict ? 5000 : delay);
        delay = Math.min(delay * 2, 60000);
        worker.stop = async () => clearTimeout(timer);
      });
    };
    launch();
  }
  #stop(id: string) {
    const worker = this.#workers.get(id);
    this.#workers.delete(id);
    return worker?.stop();
  }

  // The trusted owner supplies an authorized Working Tree and a NEW path.
  // No failure path adopts an existing checkout, even after a lost reply.
  attach(tree: string, directory: string) {
    return this.#serial(async () => {
      const parent = dirname(directory);
      if (
        !tree ||
        !isAbsolute(directory) ||
        resolve(directory) !== directory ||
        realpathSync(parent) !== parent ||
        lstatSync(directory, { throwIfNoEntry: false })
      )
        throw Error("Choose a new directory under a physical parent");
      const roots = [
        ...(typeof this.#options.repository === "string" ? [this.#options.repository] : []),
        this.#options.privateDirectory,
        ...this.#rows().flatMap((row) => [row.directory, row.state]),
      ];
      if (roots.some((root) => inside(directory, root) || inside(root, directory)))
        throw Error("Nested attachment");
      const id = randomUUID();
      const row: Row = {
        id,
        tree,
        directory,
        state: join(parent, ".weave-" + id),
        replica: null,
        intent: "creating",
      };
      this.#db
        .prepare("INSERT INTO attachments VALUES (?,?,?,?,NULL,'creating')")
        .run(id, tree, directory, row.state);
      const status = await this.#call<Status>(row, { action: "attach" });
      this.#db
        .prepare("UPDATE attachments SET replica=?,intent='watching' WHERE id=?")
        .run(status.replica, id);
      row.replica = status.replica;
      row.intent = "watching";
      this.#last.set(id, status);
      this.#start(row);
      return this.#view(row);
    });
  }

  // Remove only a failed intent with neither directory present. Never
  // infer attachment identity from paths left by an interrupted creation.
  discard(id: string) {
    return this.#serial(async () => {
      const row = this.#rows().find((item) => item.id === id);
      if (
        row?.intent !== "creating" ||
        [row.state, row.directory].some((path) => lstatSync(path, { throwIfNoEntry: false }))
      )
        throw Error("Preserve the existing attachment");
      this.#db.prepare("DELETE FROM attachments WHERE id=? AND intent='creating'").run(id);
    });
  }

  #active(id: string) {
    const row = this.#db.prepare("SELECT * FROM attachments WHERE id=?").get(id) as Row | undefined;
    if (!row?.replica || row.intent === "detached") throw Error("No active attachment");
    return row;
  }
  #intent(row: Row, intent: Row["intent"]) {
    this.#db.prepare("UPDATE attachments SET intent=? WHERE id=?").run(intent, row.id);
    row.intent = intent;
  }
  async #status(row: Row, action: "inspect" | "sync" | "detach") {
    const status = await this.#call<Status>(row, { action });
    if (status.replica !== row.replica) throw Error("Wrong replica");
    if (action === "inspect") {
      const last = this.#last.get(row.id);
      status.failed = last?.failed ?? false;
      status.blocked = last?.blocked ?? null;
    }
    this.#last.set(row.id, status);
    return this.#view(row);
  }
  inspect(id: string) {
    return this.#serial(() => this.#status(this.#active(id), "inspect"));
  }
  // Bytes can be visible after exchange but before verification. Wait
  // outside the lifecycle queue so resume or sync can still make progress.
  async waitApplied(id: string, revision: RevisionId, timeoutMs = 10000, signal?: AbortSignal) {
    const row = await this.#serial(async () => this.#active(id));
    const cancel = this.#waits.signal;
    return invoke<Status>(
      this.#options.binary,
      args(this.#options, row),
      { action: "wait", revision, timeout_ms: timeoutMs },
      "Exact clean revision unavailable",
      signal ? AbortSignal.any([cancel, signal]) : cancel,
    );
  }
  pause(id: string) {
    return this.#serial(async () => {
      const row = this.#active(id);
      this.#intent(row, "paused");
      await this.#stop(id);
      return this.#status(row, "inspect");
    });
  }
  resume(id: string) {
    return this.#serial(async () => {
      const row = this.#active(id);
      if ((await this.#status(row, "inspect")).status?.detached) throw Error("Attachment already detached");
      this.#intent(row, "watching");
      this.#start(row);
      return this.#view(row);
    });
  }
  #exclusive<T>(id: string, operation: (row: Row) => Promise<T>) {
    return this.#serial(async () => {
      const row = this.#active(id);
      await this.#stop(id);
      try {
        return await operation(row);
      } finally {
        this.#start(row);
      }
    });
  }
  sync(id: string) {
    return this.#exclusive(id, async (row) => (await this.#status(row, "sync")).status!);
  }
  review(id: string, revision: RevisionId) {
    return this.#exclusive(id, (row) => this.#call<ConflictReview>(row, { action: "review", revision }));
  }
  resolve(id: string, revision: RevisionId, take: "local" | "remote") {
    return this.#exclusive(id, (row) =>
      this.#call<{ revision: RevisionId }>(row, { action: "resolve", revision, take }),
    );
  }
  detach(id: string) {
    return this.#exclusive(id, async (row) => {
      // A failed final sync leaves the attachment paused for explicit retry.
      this.#intent(row, "paused");
      const result = await this.#status(row, "detach");
      if (!result.status?.detached)
        throw Error("Unverified detach. Retain files and resolve pending changes.");
      this.#intent(row, "detached");
      return this.#view(row);
    });
  }
  close() {
    this.#waits.abort();
    return (this.#closing ??= this.#tail.then(async () => {
      await Promise.all([...this.#workers.keys()].map((id) => this.#stop(id)));
      this.#db.close();
    }));
  }
}
