// Only the personal Dispatcher owns the catalog. Project membership is not
// part of a tree's address, owner grant, revision, Thread key or command key.
import { z } from "zod";
import type {
  CloudProject,
  HostedTree,
  TreeGroup,
  TreeLibraryAction,
  TreeLibraryResult,
  TreeLink,
} from "../../protocol/thread/v2.ts";
import { canonical } from "../../compute/canonical.ts";
import { commandKey, DirectoryError } from "../native/templates.ts";
import type { Atomic, Sql } from "../native/types.ts";
import { original, projectId } from "./projects.ts";

export const treeId = z.union([z.literal(original), projectId]);
const group = z.string().regex(/^g-[0-9a-f]{20}$/);
const name = z
  .string()
  .min(1)
  .max(80)
  .refine(
    (s) => s.trim() === s && s.isWellFormed() && !/[\p{Cc}\p{Cf}\/\\]/u.test(s) && !/^\.{1,2}$/.test(s),
  );
const expected = z.int().positive();
const key = commandKey;
const params = { key, name, project: group.nullish() };
const actions = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list") }),
  z.strictObject({ kind: z.literal("head"), tree: treeId }),
  z.strictObject({ kind: z.literal("createProject"), key, name }),
  z.strictObject({ kind: z.literal("renameProject"), key, name, project: group, expected }),
  z.strictObject({ kind: z.literal("removeProject"), key, project: group, expected }),
  z.strictObject({ kind: z.literal("createTree"), ...params }),
  z.strictObject({
    kind: z.literal("forkTree"),
    ...params,
    source: treeId,
    revision: expected,
    revisionId: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({ kind: z.literal("renameTree"), tree: treeId, key, expected, name }),
  z.strictObject({ kind: z.literal("organize"), tree: treeId, key, expected, project: group.nullable() }),
  z.strictObject({
    kind: z.literal("thread"),
    key,
    tree: treeId.nullish(),
    template: z.string().max(256).nullish(),
  }),
]);
const token = (p = "p-") => p + crypto.randomUUID().replaceAll("-", "").slice(0, 20);
type Row = Record<string, unknown>;
type Base = { revision: number; revisionId: string };
type Store = {
  initialize(id: string, source?: { tree: string; base: Base }): Promise<void>;
  head(id: string): Promise<Base>;
  create(key: string, tree: string, template?: string | null): string;
  links(): { project: string; threadId: string }[];
};
const changed = () => new DirectoryError("The catalog changed. Refresh before trying again.");
const tree = (r: Row): HostedTree => ({
  id: treeId.parse(r.id),
  name: String(r.name),
  project: r.group_id == null ? null : group.parse(r.group_id),
  createdAt: Number(r.created),
  version: Number(r.version),
});
const project = (r: Row): TreeGroup => ({
  id: group.parse(r.id),
  name: String(r.name),
  createdAt: Number(r.created),
  version: Number(r.version),
});

export function library(sql: Sql, atomic: Atomic, store: Store) {
  sql(
    "CREATE TABLE IF NOT EXISTS tree_groups(id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, version INTEGER NOT NULL)",
  );
  sql(
    "CREATE TABLE IF NOT EXISTS tree_library(id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, group_id TEXT, version INTEGER NOT NULL, draft TEXT UNIQUE, ready INTEGER NOT NULL)",
  );
  sql("CREATE TABLE IF NOT EXISTS tree_choices(thread TEXT PRIMARY KEY, tree TEXT)");
  sql(
    "CREATE TABLE IF NOT EXISTS library_requests(key TEXT PRIMARY KEY, intent TEXT NOT NULL, id TEXT NOT NULL, result TEXT)",
  );
  sql("INSERT OR IGNORE INTO tree_library VALUES(?,?,0,NULL,1,NULL,1)", original, "Working Tree");
  function adopt() {
    if (
      !sql(
        "SELECT 1 FROM cloud_projects c WHERE ready=1 AND NOT EXISTS (SELECT 1 FROM tree_library l WHERE l.id=c.id) LIMIT 1",
      ).length
    )
      return;
    // Import old addresses once. A removed group must not reappear after eviction.
    atomic(() => {
      sql(`INSERT OR IGNORE INTO tree_groups
        SELECT 'g-'||substr(id,3),name,created,1 FROM cloud_projects c
        WHERE ready=1 AND NOT EXISTS(SELECT 1 FROM tree_library l WHERE l.id=c.id)`);
      sql(
        `INSERT OR IGNORE INTO tree_library SELECT id,name,created,'g-'||substr(id,3),1,NULL,1 FROM cloud_projects WHERE ready=1`,
      );
    });
  }
  adopt();
  function get(id: string, allowDraft = false) {
    const [r] = sql(
      "SELECT * FROM tree_library WHERE id=? AND (ready=1 OR (? AND draft IS NOT NULL))",
      treeId.parse(id),
      Number(allowDraft),
    );
    if (!r) throw new DirectoryError("Unknown Working Tree.");
    return tree(r);
  }
  function getGroup(id: string) {
    const [r] = sql("SELECT * FROM tree_groups WHERE id=?", group.parse(id));
    if (!r) throw new DirectoryError("Unknown Project.");
    return project(r);
  }
  function describe(id: string, allowDraft = false): CloudProject {
    const { name, createdAt } = get(id, allowDraft);
    return { id, name, createdAt };
  }
  function visible() {
    adopt();
    return sql("SELECT * FROM tree_library WHERE ready=1 ORDER BY created,id").map(tree);
  }
  function list() {
    const trees = visible();
    const known = new Set(trees.map((t) => t.id));
    const choices = new Map(store.links().map((x) => [x.threadId, x.project]));
    for (const { thread, tree } of sql("SELECT thread, tree FROM tree_choices")) {
      if (tree == null) choices.delete(String(thread));
      else choices.set(String(thread), String(tree));
    }
    const links: TreeLink[] = [...choices].flatMap(([threadId, tree]) =>
      known.has(tree) ? [{ threadId, tree }] : [],
    );
    return {
      kind: "list",
      trees,
      links,
      projects: sql("SELECT * FROM tree_groups ORDER BY created,id").map(project),
    } as const;
  }
  function draft(thread: string, id: string) {
    const [r] = sql("SELECT ready FROM tree_library WHERE id=? AND draft=?", id, thread);
    return !!r && !r.ready;
  }
  function ready(id: string) {
    const row = get(id, true);
    // The old directory remains a projection for existing clients. Its
    // immutable request and folded keys cannot be used by public callers.
    sql(
      "INSERT OR IGNORE INTO cloud_projects VALUES(?,?,?,?,?,1)",
      id,
      row.name,
      "\u001ftree/" + id,
      row.createdAt,
      "\u001ftree/" + id,
    );
    sql("UPDATE tree_library SET ready=1 WHERE id=?", id);
    return get(id);
  }
  const opening = new Map<string, Promise<void>>();
  async function materialize(thread: string, id: string) {
    if (!draft(thread, id)) return;
    const prior = opening.get(id);
    if (prior) return prior;
    const task = store
      .initialize(id)
      .then(() =>
        atomic(() => {
          if (draft(thread, id)) ready(id);
        }),
      )
      .finally(() => opening.delete(id));
    opening.set(id, task);
    await task;
  }
  async function handle(raw: TreeLibraryAction): Promise<TreeLibraryResult> {
    const parsed = actions.safeParse(raw);
    if (!parsed.success) throw new DirectoryError("Check the name, tree, Project and request key.");
    const a = parsed.data;
    if (a.kind === "list") return list();
    if (a.kind === "head") {
      const { id } = get(a.tree);
      return { kind: "head", tree: id, ...(await store.head(id)) };
    }
    const intent = canonical(a);
    const finish = (value: TreeLibraryResult) => {
      sql("UPDATE library_requests SET result=? WHERE key=?", JSON.stringify(value), a.key);
      return value;
    };
    const prior = () => {
      const [r] = sql("SELECT * FROM library_requests WHERE key=?", a.key);
      if (r && r.intent !== intent) throw new DirectoryError("This key belongs to another catalog request.");
      return r;
    };
    const result = atomic((): TreeLibraryResult | string => {
      const old = prior();
      if (old?.result) return JSON.parse(String(old.result));
      if (old) return String(old.id);
      const id = token(a.kind === "createProject" ? "g-" : "p-");
      sql("INSERT INTO library_requests VALUES(?,?,?,NULL)", a.key, intent, id);
      const now = Date.now();
      if ("project" in a && a.project) getGroup(a.project);
      switch (a.kind) {
        case "createProject":
          sql("INSERT INTO tree_groups VALUES(?,?,?,1)", id, a.name, now);
          return finish({ kind: "project", project: getGroup(id) });
        case "removeProject":
        case "renameProject": {
          if (getGroup(a.project).version !== a.expected) throw changed();
          if (a.kind === "removeProject") {
            sql("UPDATE tree_library SET group_id=NULL,version=version+1 WHERE group_id=?", a.project);
            sql("DELETE FROM tree_groups WHERE id=?", a.project);
            return finish({ kind: "removed", project: a.project });
          }
          sql("UPDATE tree_groups SET name=?,version=version+1 WHERE id=?", a.name, a.project);
          return finish({ kind: "project", project: getGroup(a.project) });
        }
        case "renameTree":
        case "organize": {
          if (get(a.tree).version !== a.expected) throw changed();
          if (a.kind === "organize")
            sql("UPDATE tree_library SET group_id=?,version=version+1 WHERE id=?", a.project, a.tree);
          else sql("UPDATE tree_library SET name=?,version=version+1 WHERE id=?", a.name, a.tree);
          return finish({ kind: "tree", tree: get(a.tree) });
        }
        case "thread": {
          if (a.tree) get(a.tree);
          const threadId = store.create(a.key, a.tree ?? id, a.template);
          if (!a.tree)
            sql(
              "INSERT INTO tree_library VALUES(?,?,?,NULL,1,?,0)",
              id,
              "Untitled " + id.slice(-8),
              now,
              threadId,
            );
          return finish({ kind: "thread", threadId, tree: a.tree ?? null });
        }
        case "createTree":
        case "forkTree": {
          if (a.kind === "forkTree") get(a.source);
          sql("INSERT INTO tree_library VALUES(?,?,?,?,1,NULL,0)", id, a.name, now, a.project ?? null);
          return id;
        }
      }
    });
    if (typeof result !== "string") return result;
    const source =
      a.kind === "forkTree"
        ? { tree: a.source, base: { revision: a.revision, revisionId: a.revisionId } }
        : undefined;
    await store.initialize(result, source);
    return atomic(() => {
      const existing = prior()?.result;
      if (existing) return JSON.parse(String(existing));
      // This is the first visibility point. Removing a group while copying
      // leaves the resulting tree unassigned.
      sql("UPDATE tree_library SET ready=1 WHERE id=?", result);
      return finish({ kind: "tree", tree: ready(result) });
    });
  }
  function report(thread: string, generation: string, entry: number, selected: string | null) {
    sql(
      `INSERT INTO tree_choices(thread,tree)
      SELECT id,? FROM thread_overview WHERE id=? AND generation=? AND entry=?
      ON CONFLICT(thread) DO UPDATE SET tree=excluded.tree
        WHERE tree IS NOT excluded.tree`,
      selected,
      thread,
      generation,
      entry,
    );
  }
  return { adopt, get, describe, list, visible, handle, draft, materialize, report };
}

// The Thread wire format reserves 96 KiB for a complete page. Filling
// that page must never withdraw an active or inherited resource grant.
export function resourcePage(
  offered: ReadonlyMap<string, CloudProject>,
  initial: string,
  selected: string | null | undefined,
  focus: string | null | undefined,
  options: (tree: CloudProject) => import("../../protocol/thread/v2.ts").ResourceOption[],
) {
  const pinned = new Set([initial, selected, focus]);
  const page = [...pinned].flatMap((id) => (id && offered.has(id) ? options(offered.get(id)!) : []));
  const encoder = new TextEncoder();
  let remaining = 96 * 1024 - encoder.encode(JSON.stringify(page)).length;
  if (!focus)
    for (const p of offered.values()) {
      if (pinned.has(p.id)) continue;
      const extra = options(p);
      remaining -= encoder.encode(JSON.stringify(extra)).length;
      if (remaining < 0) break;
      page.push(...extra);
    }
  return page;
}
