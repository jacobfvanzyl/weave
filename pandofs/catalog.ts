import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RevisionId } from "@pandofs/contracts/sdk";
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
  approval: string;
  approved: number;
  request: string | null;
  proposal: string | null;
  revision: RevisionId | null;
};
type Authority = { mode: "--unencrypted-dev"; repository: Repository; binary: string };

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
    const repository =
      typeof local.repository === "string"
        ? realpathSync(storeSpec(local.repository))
        : structuredClone(local.repository);
    const spec = storeSpec(repository);
    this.#local = { ...local, repository };
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS tree_store(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), repository TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tree_catalog(
      tree TEXT PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('default','alternative')),
      provenance TEXT NOT NULL, root TEXT NOT NULL, approval TEXT NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1)),
      request TEXT, proposal TEXT, revision TEXT,
      CHECK (proposal IS NULL OR approved=1),
      CHECK ((proposal IS NULL) = (request IS NOT NULL)),
      CHECK (revision IS NULL OR proposal IS NOT NULL)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS project_default ON tree_catalog(project)
      WHERE role='default' AND approved=1;`);
    db.prepare("INSERT OR IGNORE INTO tree_store VALUES(1,?)").run(spec);
    if (db.prepare("SELECT repository FROM tree_store").get()?.repository !== spec)
      throw Error("This catalog belongs to another PandoFS repository");
  }

  #call<T>(body: object): Promise<T> {
    return invoke(
      this.#local.binary,
      [this.#local.mode, storeSpec(this.#local.repository)],
      body,
      "PandoFS import incomplete. Check the selection and repository before retrying.",
    );
  }

  serve(binary: string) {
    return serveFiles(
      this.#local.mode,
      this.#local.repository,
      binary,
      (project, tree) => this.select(project, tree).tree,
    );
  }

  list(project: string) {
    return (
      this.#db
        .prepare("SELECT * FROM tree_catalog WHERE project=? AND revision IS NOT NULL ORDER BY rowid")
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
      .prepare("SELECT tree FROM tree_catalog WHERE project=? AND approved=1 AND revision IS NULL")
      .all(project)
      .map((r) => String(r.tree));
  }

  #row(project: string, tree: string) {
    const r = this.#db.prepare("SELECT * FROM tree_catalog WHERE project=? AND tree=?").get(project, tree) as
      Row | undefined;
    if (!r) throw Error("Unknown import");
    return r;
  }

  #role({ project, role }: ImportRequest) {
    if (!project.trim() || (role !== "default" && role !== "alternative"))
      throw Error("Expected a Project and tree role");
    const current = this.#db
      .prepare("SELECT revision FROM tree_catalog WHERE project=? AND role='default' AND approved=1")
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
        const review = { project, role, tree, ...selection, snapshot };
        const approval = createHash("sha256")
          .update(JSON.stringify([input, review, native]))
          .digest("hex");
        if (expected !== undefined && expected !== approval)
          throw Error("Import changed. Review a new preview.");
        let proposal = null;
        if (expected !== undefined) {
          // Reserve the sole default before any upload. A crash after this
          // write is discoverable even if the native reply never arrives.
          const claim = this.#db
            .prepare("UPDATE tree_catalog SET approved=1 WHERE tree=? AND approval=?")
            .run(tree, approval);
          if (!claim.changes) throw Error("Import no longer available");
          proposal = await this.#call<string>({ action: "prepare", tree, ...paths, approval: native });
        }
        return { review: { ...review, approval }, proposal };
      },
    );
  }

  async preview(request: ImportRequest) {
    const input = structuredClone(request);
    this.#role(input);
    const tree = randomUUID();
    const { review } = await this.#inspect(tree, input);
    this.#db
      .prepare(
        `INSERT INTO tree_catalog(tree,project,role,provenance,root,approval,request)
      VALUES(?,?,?,?,?,?,?)`,
      )
      .run(
        tree,
        input.project,
        input.role,
        JSON.stringify(review.provenance),
        review.snapshot.root,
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
      r.proposal = await this.#call<string>({ action: "recover", tree, root: r.root });
      this.#prepared(r, r.proposal);
    }
    if (!r.revision) {
      const revision = await this.#call<RevisionId>({ action: "publish", tree, proposal: r.proposal });
      this.#db
        .prepare("UPDATE tree_catalog SET revision=? WHERE tree=? AND revision IS NULL")
        .run(revision, tree);
    }
    return entry(this.#row(project, tree));
  }
}
