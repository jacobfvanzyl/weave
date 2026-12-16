import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RevisionId } from "@pandofs/contracts/sdk";
import type { ConflictReview } from "./attachments.ts";
import { privateParent, temporaryCopies, type CopyOwner } from "./copies.ts";
import { archiveGit, restoreGit } from "./git-archive.ts";
import { serveFiles } from "./authority.ts";
import { storeSpec, type Repository } from "./repository.ts";
import { invoke } from "./helper.ts";
import { withSelection, type Source, type Provenance } from "./sources.ts";

export type ImportRequest = {
  project: string;
  role: "default" | "alternative";
  source: Source;
  exclude?: string[];
};

type Snapshot = {
  approval: string;
  snapshot: {
    root: string;
    bytes: number;
    items: ({ path: string } & (
      | { kind: "file"; size: number; id: string; executable: boolean }
      | { kind: "link"; target: string }
      | { kind: "directory"; id: string }
    ))[];
  };
};

export type CatalogEntry = {
  project: string;
  tree: string;
  role: ImportRequest["role"];
  provenance: Provenance;
  initialRevision: RevisionId;
};
type Row = {
  project: string;
  tree: string;
  role: ImportRequest["role"];
  provenance: string;
  root: string;
  metadata: string;
  superseded: string | null;
  approval: string | null;
  approved: number;
  request: string | null;
  proposal: string | null;
  revision: RevisionId | null;
};
type Authority = { mode: "--unencrypted-dev"; repository: Repository; binary: string };

type Slot = Pick<Row, "project" | "tree" | "role" | "metadata">;
type Registration = {
  slot: Slot;
  provenance: Provenance;
  root: string;
  revision: RevisionId;
  proposal: string;
};

function slot({ project, tree, role, metadata }: Slot): Slot {
  return { project, tree, role, metadata };
}

function entry(r: Row): CatalogEntry {
  if (!r.revision) throw Error("Working Tree has no accepted revision");
  return {
    project: r.project,
    tree: r.tree,
    role: r.role,
    provenance: JSON.parse(r.provenance),
    initialRevision: r.revision,
  };
}

// One private database per authority. Only the trusted Project owner may
// approve an import. Knowing a tree ID never grants file access.
export class TreeCatalog {
  #db: DatabaseSync;
  #local: Authority;
  constructor(db: DatabaseSync, local: Authority) {
    if (local.mode !== "--unencrypted-dev" || !isAbsolute(local.binary))
      throw Error("Explicit development configuration required");
    // A previously bound catalog can reopen offline for local pin inspection
    // and release. No remote operation falls back to a different store.
    const repository =
      typeof local.repository === "string" && existsSync(storeSpec(local.repository))
        ? realpathSync(local.repository)
        : structuredClone(local.repository);
    const spec = storeSpec(repository);
    this.#local = { ...local, repository };
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS tree_store(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), repository TEXT NOT NULL, trusted TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tree_catalog(
      tree TEXT PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('default','alternative')),
      provenance TEXT NOT NULL, root TEXT NOT NULL, metadata TEXT NOT NULL, approval TEXT, superseded TEXT,
      approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1)),
      request TEXT, proposal TEXT, revision TEXT,
      CHECK (proposal IS NULL OR approved=1),
      CHECK ((proposal IS NULL) = (request IS NOT NULL)),
      CHECK (revision IS NULL OR proposal IS NOT NULL)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS project_default ON tree_catalog(project)
      WHERE role='default' AND approved=1 AND superseded IS NULL;`);
    db.prepare("INSERT OR IGNORE INTO tree_store(singleton,repository) VALUES(1,?)").run(spec);
    if (db.prepare("SELECT repository FROM tree_store").get()?.repository !== spec)
      throw Error("This catalog belongs to another PandoFS repository");
  }

  #call<T>(body: object): Promise<T> {
    return invoke(
      this.#local.binary,
      [this.#local.mode, storeSpec(this.#local.repository)],
      body,
      "PandoFS operation incomplete. Check the selection and repository before retrying.",
    );
  }

  serve(binary: string) {
    return serveFiles(
      this.#local.mode,
      this.#local.repository,
      binary,
      this.#local.binary,
      (project, tree) => this.select(project, tree).tree,
    );
  }

  #trusted() {
    return this.#db.prepare("SELECT trusted FROM tree_store").get()!.trusted as string | null;
  }

  // Rebuild an empty cache or catch up after another authority's publication.
  // Accept only entries created with their tree in a single verified proposal.
  async refresh(project: string) {
    const since = this.#trusted();
    const { state, rows } = await this.#call<{ state: string | null; rows: Registration[] }>({
      action: "refresh",
      project,
      since,
    });
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (this.#trusted() !== since && this.#trusted() !== state)
        throw Error("Catalog changed. Refresh again.");
      const received = new Map(rows.map((row) => [row.slot.tree, row]));
      for (const item of this.list(project)) {
        if (received.get(item.tree)?.revision !== item.initialRevision)
          throw Error("Missing accepted Working Tree. Preserve the catalog.");
      }
      const winner = rows.find((r) => r.slot.role === "default")?.slot.tree;
      if (winner)
        this.#db
          .prepare(
            `UPDATE tree_catalog SET superseded=?
          WHERE project=? AND role='default' AND approved=1 AND tree<>? AND revision IS NULL`,
          )
          .run(winner, project, winner);
      for (const { slot, provenance, proposal, revision, root } of rows) {
        const { tree, role, metadata } = slot;
        if (slot.project !== project) throw Error("Unexpected Project");
        // A lost local response may have left an approved import pending.
        // A different intent must never be adopted in its place.
        const updated = this.#db
          .prepare(
            `INSERT INTO tree_catalog
          (tree,project,role,provenance,root,metadata,approved,proposal,revision)
          VALUES(?,?,?,?,?,?,1,?,?)
          ON CONFLICT(tree) DO UPDATE SET request=NULL,proposal=excluded.proposal,revision=excluded.revision
          WHERE project=excluded.project AND role=excluded.role AND root=excluded.root AND metadata=excluded.metadata
          AND approved=1 AND superseded IS NULL AND (proposal IS NULL OR proposal=excluded.proposal)
          AND (revision IS NULL OR revision=excluded.revision)`,
          )
          .run(tree, project, role, JSON.stringify(provenance), root, metadata, proposal, revision);
        if (!updated.changes) throw Error("Divergent Working Tree registration");
      }
      this.#db.prepare("UPDATE tree_store SET trusted=?").run(state);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return this.list(project);
  }

  superseded(project: string) {
    return this.#db
      .prepare("SELECT tree,superseded FROM tree_catalog WHERE project=? AND superseded IS NOT NULL")
      .all(project)
      .map((row) => ({ tree: String(row.tree), selected: String(row.superseded) }));
  }

  list(project: string) {
    return (
      this.#db
        .prepare(
          "SELECT * FROM tree_catalog WHERE project=? AND revision IS NOT NULL ORDER BY role='default' DESC,tree",
        )
        .all(project) as Row[]
    ).map(entry);
  }

  select(project: string, tree?: string) {
    const found = this.list(project).find((t) =>
      tree === undefined ? t.role === "default" : t.tree === tree,
    );
    if (!found) throw Error("Working Tree unavailable for this Project");
    return found;
  }

  pending(project: string) {
    return this.#db
      .prepare(
        "SELECT tree FROM tree_catalog WHERE project=? AND approved=1 AND revision IS NULL AND superseded IS NULL",
      )
      .all(project)
      .map((r) => String(r.tree));
  }

  #row(project: string, tree: string) {
    const r = this.#db.prepare("SELECT * FROM tree_catalog WHERE project=? AND tree=?").get(project, tree) as
      Row | undefined;
    if (!r) throw Error("Unknown import");
    if (r.superseded) throw Error("Another Working Tree won the default. Review a new alternative.");
    return r;
  }

  #role({ project, role }: ImportRequest) {
    if (!project.trim() || (role !== "default" && role !== "alternative"))
      throw Error("Expected a Project and tree role");
    const current = this.#db
      .prepare(
        "SELECT revision FROM tree_catalog WHERE project=? AND role='default' AND approved=1 AND superseded IS NULL",
      )
      .get(project);
    if (role === "default" && current) throw Error("Project already has a default Working Tree");
    if (role === "alternative" && !current?.revision) throw Error("Import a default Working Tree first");
  }

  // Rebuild the selection on approval, including the original ref and
  // exclusions. Bind the decision to more than the PandoFS content digest.
  #inspect(tree: string, input: ImportRequest, expected?: string) {
    const dbPath = this.#db.location();
    const privatePaths = typeof this.#local.repository === "string" ? [this.#local.repository] : [];
    if (dbPath) privatePaths.push(realpathSync(dbPath));
    return withSelection(
      input.source,
      input.exclude ?? [],
      privatePaths,
      async ({ directory, ...selection }) => {
        const paths = { source: directory, exclude: selection.excluded.map((e) => e.path) };
        const { snapshot, approval: native } = await this.#call<Snapshot>({ action: "preview", ...paths });
        const { project, role } = input;
        const companion = await mkdtemp(join(realpathSync(tmpdir()), "weave-registration-"));
        try {
          const git = await archiveGit(directory, companion, selection.provenance, paths.exclude);
          const review = { project, role, tree, ...selection, snapshot, git };
          const record = { version: 1, project, role, tree, provenance: selection.provenance };
          await writeFile(join(companion, "record.json"), JSON.stringify(record), {
            flag: "wx",
            mode: 0o600,
          });
          const metadata = (await this.#call<Snapshot>({ action: "preview", source: companion, exclude: [] }))
            .snapshot.root;
          const approval = createHash("sha256")
            .update(JSON.stringify([input, review, native, metadata]))
            .digest("hex");
          if (expected !== undefined && expected !== approval)
            throw Error("Import changed. Review a new preview.");
          let proposal = null;
          if (expected !== undefined) {
            // Reserve locally before any upload. The immutable Project
            // record resolves races with other owners during publication.
            const claim = this.#db
              .prepare(
                "UPDATE tree_catalog SET approved=1 WHERE tree=? AND approval=? AND superseded IS NULL",
              )
              .run(tree, approval);
            if (!claim.changes) throw Error("Import no longer available");
            proposal = await this.#call<string>({
              action: "prepare",
              slot: { tree, project, role, metadata },
              directory: companion,
              ...paths,
              approval: native,
            });
          }
          return { review: { ...review, approval }, proposal, metadata };
        } finally {
          await rm(companion, { recursive: true, force: true });
        }
      },
    );
  }

  copies(parent: string, owner: CopyOwner) {
    return temporaryCopies(
      this.#db,
      parent,
      owner,
      (project, tree) => {
        this.select(project, tree);
      },
      (request) =>
        this.#call(request.action === "materialize" ? { ...request, since: this.#trusted() } : request),
    );
  }

  // A Project owner may recover a disputed tree without its original
  // Computer. These methods are never exposed through a scoped file grant.
  conflicts(project: string, tree: string) {
    this.select(project, tree);
    const call = <T>(request: object) =>
      this.#call<T>({ action: "conflict", tree, since: this.#trusted(), request });
    type Side = "local" | "remote";
    type Review = ConflictReview & { resolution: { take: Side; revision: RevisionId } | null };
    return {
      review: (revision?: RevisionId) => call<Review | null>({ kind: "review", revision }),
      resolve: (revision: RevisionId, take: Side) =>
        call<{ revision: RevisionId }>({ kind: "resolve", revision, take }),
      async read(revision: RevisionId, variant: Side | "base", path: string, offset = 0, length = 32768) {
        const { size, bytes } = await call<{ size: number; bytes: number[] }>({
          kind: "read",
          revision,
          variant,
          path,
          offset,
          length,
        });
        return { size, bytes: Buffer.from(bytes) };
      },
    };
  }

  // Whole-tree restoration is an owner operation, never a path grant.
  async restoreRevision({
    project,
    tree,
    source,
    expected,
    operation,
  }: {
    project: string;
    tree: string;
    source: RevisionId;
    expected: RevisionId;
    operation: string;
  }) {
    this.select(project, tree);
    if (!operation.trim()) throw Error("A restore requires a stable operation");
    const key = createHash("sha256").update(operation).digest("hex");
    return this.#call<RevisionId>({
      action: "restoreRevision",
      tree,
      source,
      expected,
      operation: "restore-" + key,
      since: this.#trusted(),
    });
  }

  // Owner-only export to a new directory outside every attachment. The
  // recovered index describes the Git base, even for a later dirty revision.
  async restoreCheckout(project: string, tree: string, revision: RevisionId, privateDirectory: string) {
    const r = this.#row(project, tree);
    const { provenance } = entry(r);
    if (provenance.kind === "folder") throw Error("No Git base for a folder");
    privateParent(privateDirectory);
    const root = await mkdtemp(join(privateDirectory, "weave-recovery-"));
    const checkout = join(root, "checkout");
    const archive = join(root, "archive");
    try {
      const result = await this.#call<{ restored: RevisionId }>({
        action: "exportCheckout",
        slot: slot(r),
        revision,
        destination: root,
        since: this.#trusted(),
      });
      if (result.restored !== revision) throw Error("Unexpected restored revision");
      await restoreGit(checkout, archive, provenance);
      await rm(archive, { recursive: true, force: true });
      return checkout;
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  async preview(request: ImportRequest) {
    const input = structuredClone(request);
    this.#role(input);
    const tree = randomUUID();
    const { review, metadata } = await this.#inspect(tree, input);
    this.#db
      .prepare(
        `INSERT INTO tree_catalog(tree,project,role,provenance,root,metadata,approval,request)
      VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        tree,
        input.project,
        input.role,
        JSON.stringify(review.provenance),
        review.snapshot.root,
        metadata,
        review.approval,
        JSON.stringify(input),
      );
    return review;
  }

  discard(project: string, tree: string) {
    // Only abandon a preview or incomplete upload with no publication
    // intent. This never removes source files or PandoFS objects.
    this.#db
      .prepare("DELETE FROM tree_catalog WHERE project=? AND tree=? AND proposal IS NULL")
      .run(project, tree);
  }

  async approve(project: string, tree: string, approval: string) {
    const r = this.#row(project, tree);
    if (r.approval !== approval) throw Error("Wrong import approval");
    if (r.proposal) return;
    const input: ImportRequest = JSON.parse(r.request!);
    if (!r.approved) this.#role(input);
    const { proposal } = await this.#inspect(tree, input, approval);
    this.#prepared(r, proposal!);
  }

  #prepared(r: Row, proposal: string) {
    this.#db
      .prepare("UPDATE tree_catalog SET request=NULL, proposal=? WHERE tree=? AND proposal IS NULL")
      .run(proposal, r.tree);
    if (this.#row(r.project, r.tree).proposal !== proposal) throw Error("Different import proposal");
  }

  async publish(project: string, tree: string) {
    const r = this.#row(project, tree);
    if (!r.approved) throw Error("Import requires approval");
    if (!r.proposal) {
      // Accept a lost preparation reply only for this exact creation.
      // Missing proof stops here, without revisiting the source.
      r.proposal = await this.#call<string>({ action: "recover", slot: slot(r), root: r.root });
      this.#prepared(r, r.proposal);
    }
    if (!r.revision) {
      await this.#call<RevisionId>({
        action: "publish",
        tree,
        proposal: r.proposal,
        since: this.#trusted(),
      });
      await this.refresh(project);
    }
    return entry(this.#row(project, tree));
  }
}
