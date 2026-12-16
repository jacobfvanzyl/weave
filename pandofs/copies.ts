import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RevisionId } from "@pandofs/contracts/sdk";

export type CopyOwner = { kind: "session" | "operation"; id: string };
export type CopyRequest = {
  project: string;
  tree: string;
  revision: RevisionId;
  access: "read-only" | "overlay";
  seconds?: number;
};
type Row = {
  id: string;
  tree: string;
  revision: RevisionId;
  access: CopyRequest["access"];
  binding: string | null;
};
type Status = {
  binding: { replica: string; device: string; inode: string };
  dirty: boolean;
  released: boolean;
  tampered: boolean;
  expires: number | null;
};

export function privateParent(path: string) {
  const stat = lstatSync(path);
  if (!isAbsolute(path) || realpathSync(path) !== path || !stat.isDirectory() || stat.mode & 0o077)
    throw Error("Use a private recovery directory");
}

// Scope access to copies to the same trusted owner and physical directory
// across restarts. Holding a Session view never owns or releases a copy.
export function temporaryCopies(
  db: DatabaseSync,
  parent: string,
  owner: CopyOwner,
  authorize: (project: string, tree: string) => void,
  invoke: (request: { action: "copyStatus" | "materialize" } & Record<string, unknown>) => Promise<Status>,
) {
  privateParent(parent);
  if (!["session", "operation"].includes(owner.kind) || !owner.id.trim())
    throw Error("Expected a copy owner");
  const scope = JSON.stringify([owner.kind, owner.id]);
  db.exec(`CREATE TABLE IF NOT EXISTS tree_copies(
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, parent TEXT NOT NULL,
    tree TEXT NOT NULL, revision TEXT NOT NULL, access TEXT NOT NULL,
    binding TEXT
  ) STRICT`);
  function descriptor({ id, tree, revision, access }: Row) {
    return { root: join(parent, id), tree, revision, overlay: access === "overlay" };
  }
  function report(r: Row, status: Status) {
    const { root, overlay } = descriptor(r);
    const { released, tampered, dirty, expires } = status;
    return {
      id: r.id,
      tree: r.tree,
      revision: r.revision,
      access: r.access,
      directory: join(root, overlay ? "work" : "pin"),
      released,
      tampered,
      dirty,
      expires,
    };
  }
  async function inspect(id: string, release: boolean) {
    privateParent(parent);
    const row = db
      .prepare("SELECT * FROM tree_copies WHERE id=? AND parent=? AND owner=?")
      .get(id, parent, scope) as Row | undefined;
    if (!row?.binding) throw Error("Missing copy identity. Retain any partial directory.");
    return report(
      row,
      await invoke({
        action: "copyStatus",
        copy: descriptor(row),
        binding: JSON.parse(row.binding),
        release,
      }),
    );
  }
  return {
    list() {
      return db
        .prepare("SELECT id,binding FROM tree_copies WHERE parent=? AND owner=? ORDER BY rowid")
        .all(parent, scope)
        .map((row) => ({ id: String(row.id), incomplete: !row.binding }));
    },
    async create({ project, tree, revision, access, seconds }: CopyRequest) {
      privateParent(parent);
      authorize(project, tree);
      if (
        (access !== "read-only" && access !== "overlay") ||
        (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds <= 0))
      )
        throw Error("Invalid copy access or duration");
      const id = randomUUID();
      const row = { id, tree, revision, access, binding: null };
      const copy = descriptor(row);
      db.prepare("INSERT INTO tree_copies VALUES(?,?,?,?,?,?,NULL)").run(
        id,
        scope,
        parent,
        tree,
        revision,
        access,
      );
      mkdirSync(copy.root, { mode: 0o700 });
      const status = await invoke({ action: "materialize", copy, seconds });
      db.prepare("UPDATE tree_copies SET binding=? WHERE id=?").run(JSON.stringify(status.binding), id);
      return report(row, status);
    },
    inspect: (id: string) => inspect(id, false),
    release: (id: string) => inspect(id, true),
  };
}
