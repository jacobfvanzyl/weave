import { z } from "zod";
import type { TemplateDefinition, TemplateVersion } from "../../protocol/thread/v2.ts";
import type { BoundTemplate, Settings, Sql, Selection } from "./types.ts";
import { canonical } from "../../compute/canonical.ts";

export class DirectoryError extends Error {}
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const resource = z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/);
export const commandKey = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1F]+$/)
  .refine((s) => !!s.trim());
export const reference = z.string().regex(/^[a-z][a-z0-9_-]{0,47}@[1-9][0-9]{0,8}$/);
const fields = z.strictObject({
  instructions: z.string().max(4096),
  provider: resource,
  modelId: resource,
  tools: z
    .array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/))
    .max(64)
    .refine((tools) => new Set(tools).size === tools.length),
  environment: resource.nullable(),
  compute: resource.nullable(),
  requests: z.int().positive().max(10000),
  tokens: z.int().positive().max(100000000),
});
const withinLimits = (d: { tokens: number; requests: number }) => d.tokens >= d.requests * 16;
export const definitionSchema = fields.refine(withinLimits);
export const suggestionSchema = fields.omit({ environment: true, compute: true }).refine(withinLimits);
const publish = z.strictObject({
  kind: z.literal("publishTemplate"),
  key: commandKey,
  name,
  base: z.int().min(0).max(999999998),
  definition: definitionSchema,
});

export type Allow = (definition: BoundTemplate["definition"]) => boolean;

// Check the independent placement grant. The template can only narrow that
// grant. Tool and resource access are checked again at the operation itself.
export function capabilities(settings: Settings, tools: string[], resources: Selection): Allow {
  return (d) =>
    d.provider === settings.model.provider &&
    d.modelId === settings.model.modelId &&
    (settings.requests === null
      ? d.requests === null && d.tokens === null
      : d.requests !== null &&
        d.tokens !== null &&
        settings.tokens !== null &&
        d.requests <= settings.requests &&
        d.tokens <= settings.tokens) &&
    d.tools.every((t) => tools.includes(t)) &&
    (!d.environment || d.environment === resources.environment) &&
    (!d.compute || d.compute === resources.compute);
}

export function compatible(parent: TemplateDefinition, child: TemplateDefinition) {
  return (
    parent.provider === child.provider &&
    parent.modelId === child.modelId &&
    parent.requests >= child.requests &&
    parent.tokens >= child.tokens &&
    child.tools.every((t) => parent.tools.includes(t)) &&
    (!parent.environment || child.environment === parent.environment) &&
    (!parent.compute || child.compute === parent.compute)
  );
}

export function templates(sql: Sql) {
  sql(`CREATE TABLE IF NOT EXISTS templates (
    name TEXT NOT NULL, version INTEGER NOT NULL, request TEXT UNIQUE NOT NULL,
    definition TEXT NOT NULL, PRIMARY KEY(name, version))`);
  function get(id: string): TemplateVersion | undefined {
    if (!reference.safeParse(id).success) return;
    const [name, version] = id.split("@");
    const [row] = sql("SELECT definition FROM templates WHERE name=? AND version=?", name, Number(version));
    if (row) return { id, definition: definitionSchema.parse(JSON.parse(String(row.definition))) };
  }
  function list() {
    return sql("SELECT name,version FROM templates ORDER BY name,version").map(
      (r) => r.name + "@" + r.version,
    );
  }
  // The caller supplies the same atomic transaction as the reservation store.
  function save(input: unknown): TemplateVersion {
    const { name, key, base, definition } = publish.parse(input);
    const id = name + "@" + (base + 1);
    const bytes = canonical(definition);
    const [prior] = sql("SELECT * FROM templates WHERE request=?", key);
    if (prior) {
      if (prior.name !== name || Number(prior.version) !== base + 1 || prior.definition !== bytes)
        throw new DirectoryError("Template creation key conflict");
    } else {
      const [row] = sql(
        "SELECT COALESCE(MAX(version),0) AS v,COUNT(*) AS n FROM templates WHERE name=?",
        name,
      );
      if (Number(row.v) !== base) throw new DirectoryError("Template head changed");
      if (Number(sql("SELECT COUNT(*) AS n FROM templates")[0].n) >= 4096)
        throw new DirectoryError("Template catalog full");
      sql("INSERT INTO templates VALUES(?,?,?,?)", name, base + 1, key, bytes);
    }
    return { id, definition };
  }
  return { get, list, save };
}
