// The directory owns names and admission. No client can address an arbitrary
// bucket, prefix or Durable Object by supplying a name.
import { z } from "zod";
import type { CloudProject } from "../../protocol/thread/v2.ts";
import { commandKey, DirectoryError } from "../native/templates.ts";
import type { Atomic, Sql } from "../native/types.ts";

export const original = "working";
export const projectId = z.string().regex(/^p-[0-9a-f]{20}$/);
const create = z.strictObject({
  kind: z.literal("createProject"),
  key: commandKey,
  name: z
    .string()
    .min(1)
    .max(80)
    .refine(
      (s) =>
        s === s.trim() &&
        s.isWellFormed() &&
        !/[\p{Cc}\p{Cf}\/\\]/u.test(s) &&
        !/^(?:working|working tree|personal|p-[\da-f]{20}|\.{1,2})$/i.test(s),
    ),
});
const row = (r: Record<string, unknown>): CloudProject => ({
  id: projectId.parse(r.id),
  name: String(r.name),
  createdAt: Number(r.created),
});

export function projects(sql: Sql, atomic: Atomic) {
  sql(
    "CREATE TABLE IF NOT EXISTS cloud_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, folded TEXT UNIQUE, created INTEGER, request TEXT UNIQUE, ready INTEGER NOT NULL)",
  );
  function get(id: string) {
    const [r] = sql("SELECT * FROM cloud_projects WHERE id=? AND ready=1", projectId.parse(id));
    if (!r) throw new DirectoryError("Unknown Project.");
    return row(r);
  }

  // Persist the chosen ID before touching R2. A retry only finishes the
  // same genesis. A missing store for an accepted Project is never recreated.
  async function add(value: unknown, initialize: (project: CloudProject) => Promise<void>) {
    const input = create.safeParse(value);
    if (!input.success) throw new DirectoryError("Choose a Project name of up to 80 characters.");
    const { name, key } = input.data;
    const p = atomic(() => {
      const [prior] = sql("SELECT * FROM cloud_projects WHERE request=?", key);
      if (prior) {
        if (prior.name !== name) throw new DirectoryError("This key already names a different Project.");
        return prior;
      }
      const folded = name.normalize("NFC").toLowerCase();
      if (sql("SELECT 1 FROM cloud_projects WHERE folded=?", folded).length)
        throw new DirectoryError("Choose a different name. This Project already exists.");
      const id = "p-" + crypto.randomUUID().replaceAll("-", "").slice(0, 20);
      const created = Date.now();
      sql("INSERT INTO cloud_projects VALUES(?,?,?,?,?,0)", id, name, folded, created, key);
      return { id, name, created, ready: 0 };
    });
    const project = row(p);
    if (!p.ready) {
      await initialize(project);
      sql("UPDATE cloud_projects SET ready=1 WHERE id=? AND request=?", project.id, key);
    }
    return project;
  }
  return {
    get,
    add,
    list: () => sql("SELECT * FROM cloud_projects WHERE ready=1 ORDER BY created,id").map(row),
  };
}
