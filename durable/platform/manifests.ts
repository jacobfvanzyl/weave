import { createHash } from "node:crypto";
import { z } from "zod";
import type { TemplateVersion } from "../../protocol/thread/v2.ts";
import { canonical } from "../../compute/canonical.ts";
import { reference, suggestionSchema } from "../native/templates.ts";
import { bindingSchema, budgetSchema, name, type Applications, type Install } from "./applications.ts";
import type { Store } from "./store.ts";

const version = z.int().positive();
const binding = bindingSchema.shape;
const requests = z.strictObject({
  name,
  requires: z.strictObject({ tree: z.boolean(), environment: z.boolean(), compute: z.boolean() }),
  template: suggestionSchema,
  actions: binding.actions,
  children: binding.children,
  clients: binding.clients.unwrap(),
});
const unique = (rows: { name: string }[]) => new Set(rows.map((b) => b.name)).size === rows.length;
const manifestSchema = z.strictObject({
  format: z.literal("weave.application.v1"),
  id: name,
  release: version,
  budget: budgetSchema,
  bindings: z.array(requests).min(1).max(32).refine(unique),
});
const choice = z.strictObject({
  name,
  tree: binding.tree,
  environment: binding.environment,
  compute: binding.compute,
  template: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("accept") }),
    z.strictObject({ kind: z.literal("customize"), definition: suggestionSchema }),
    z.strictObject({ kind: z.literal("replace"), id: reference }),
  ]),
  actions: binding.actions.optional(),
  children: binding.children.optional(),
  clients: binding.clients,
});
const choices = z.strictObject({
  budget: budgetSchema.optional(),
  bindings: z.array(choice).min(1).max(32).refine(unique),
});
export const proposalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("review"), manifest: manifestSchema, choices }),
  z.strictObject({ kind: z.literal("rollback"), id: name, version }),
]);
export type Proposal = z.infer<typeof proposalSchema>;
const sha = (value: unknown) =>
  createHash("sha256")
    .update("weave-install-v1\n" + canonical(value))
    .digest("hex");
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

// Only author-supplied suggestions have a portable representation. An
// installation, review or rollback receipt has no export path.
export function exportManifest(value: unknown) {
  const m = manifestSchema.parse(value);
  for (const b of m.bindings) {
    const clients = b.clients.map((c) => c.name);
    const tools = b.template.tools;
    check(
      new Set(clients).size === clients.length &&
        clients.every((c) => tools.includes(c)) &&
        clients.length === tools.filter((t) => t.startsWith("client_")).length &&
        !!clients.length === b.actions.includes("client") &&
        (!b.children || tools.includes("weave_api")),
      "Inconsistent manifest capabilities",
    );
  }
  const json = canonical(m);
  check(Buffer.byteLength(json) <= 262144, "Manifest too large");
  return json;
}

type Effective = ReturnType<typeof effective>;
function effective(install: Install, get: (id: string) => TemplateVersion | undefined) {
  return {
    id: install.id,
    budget: install.budget,
    bindings: Object.fromEntries(
      install.bindings.map((b) => {
        const v = get(b.template);
        check(v, "Unknown Template");
        return [b.name, { ...b, definition: v.definition }];
      }),
    ),
  };
}
// Show changed fields by Binding name. Full definitions (including the
// approval policy and shared results) accompany every preview.
function differences(before: Effective | null, after: Effective) {
  const changes: Array<{ path: string; before: unknown; after: unknown }> = [];
  function walk(path: string, a: unknown, b: unknown) {
    if (canonical(a) === canonical(b)) return;
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
        walk(
          path + "/" + k,
          Object.hasOwn(a, k) ? Reflect.get(a, k) : null,
          Object.hasOwn(b, k) ? Reflect.get(b, k) : null,
        );
    } else changes.push({ path: path || "/", before: a, after: b });
  }
  walk("", before, after);
  return changes;
}

export function manifests(store: Store, apps: Applications) {
  const { sql, directory } = store;
  sql(`CREATE TABLE IF NOT EXISTS application_sources (
  app TEXT NOT NULL, version INTEGER NOT NULL, release INTEGER, digest TEXT, rollback INTEGER,
  PRIMARY KEY(app,version),FOREIGN KEY(app,version) REFERENCES application_versions(app,version) DEFERRABLE INITIALLY DEFERRED)`);
  function prepare(value: unknown) {
    const p = proposalSchema.parse(value);
    const id = p.kind === "review" ? p.manifest.id : p.id;
    const current = apps.inspect(id);
    const expected = current?.version ?? 0;
    const pending = new Map<string, TemplateVersion>();
    const get = (ref: string) => pending.get(ref) ?? directory.versions.get(ref);
    let spec: Install;
    let source:
      { release: number; digest: string; rollback: null } | { release: null; digest: null; rollback: number };
    if (p.kind === "rollback") {
      check(p.version < expected, "Select a previous installation");
      const old = apps.config(id, p.version);
      spec = { id, budget: old.budget, bindings: old.bindings };
      source = { release: null, digest: null, rollback: p.version };
    } else {
      const { manifest: m, choices: owner } = p;
      const digest = sha(JSON.parse(exportManifest(m)));
      const [last] = sql(
        "SELECT release,digest FROM application_sources WHERE app=? AND release IS NOT NULL ORDER BY release DESC LIMIT 1",
        id,
      );
      check(
        !last || m.release > Number(last.release) || (m.release === last.release && last.digest === digest),
        "Changed or superseded release",
      );
      source = { release: m.release, digest, rollback: null };
      check(m.bindings.length === owner.bindings.length, "Select each Binding");
      spec = {
        id,
        budget: owner.budget ?? m.budget,
        bindings: m.bindings.map((b) => {
          const c = owner.bindings.find((s) => s.name === b.name);
          check(
            c &&
              !!c.tree === b.requires.tree &&
              !!c.environment === b.requires.environment &&
              !!c.compute === b.requires.compute,
            "Check local resource choices for " + b.name,
          );
          let v: TemplateVersion;
          if (c.template.kind === "replace") {
            const found = directory.versions.get(c.template.id);
            check(found, "Missing replacement Template");
            v = found;
          } else {
            const definition = {
              ...(c.template.kind === "customize" ? c.template.definition : b.template),
              environment: c.environment,
              compute: c.compute,
            };
            const ref = "app-" + sha(definition).slice(0, 40) + "@1";
            const prior = get(ref);
            check(!prior || canonical(prior.definition) === canonical(definition), "Template conflict");
            v = { id: ref, definition };
            if (!prior) pending.set(ref, v);
          }
          return {
            name: b.name,
            tree: c.tree,
            compute: c.compute,
            environment: c.environment,
            template: v.id,
            actions: c.actions ?? b.actions,
            tools: v.definition.tools,
            clients: c.clients ?? b.clients,
            children: c.children ?? b.children,
          };
        }),
      };
    }
    const input = apps.validate(spec, (ref, clients = []) => directory.eligible(get(ref), clients));
    const before = current ? effective(current, directory.versions.get) : null;
    const after = effective(input, get);
    const plan = {
      id,
      version: expected + 1,
      source,
      previous: current
        ? {
            version: expected,
            enabled: current.enabled,
            uninstalled: current.uninstalled,
            used: current.used,
          }
        : null,
      consequence: current
        ? "Revoke previous access, retain pinned history and usage"
        : "Create a dedicated Application",
      effective: after,
      changes: differences(before, after),
    };
    return { input, pending, expected, review: { ...plan, approval: sha(plan) } };
  }
  function install(value: unknown, approval: string) {
    return apps.commit(() => {
      const { input, pending, expected, review } = prepare(value);
      check(review.approval === approval, "Review required");
      for (const { id, definition } of pending.values()) {
        directory.versions.save({
          kind: "publishTemplate",
          key: "manifest/" + id,
          name: id.split("@")[0],
          base: 0,
          definition,
        });
      }
      const { release, digest, rollback } = review.source;
      sql(
        "INSERT INTO application_sources VALUES(?,?,?,?,?)",
        input.id,
        expected + 1,
        release,
        digest,
        rollback,
      );
      return { input, expected };
    });
  }
  return {
    preview: (value: unknown) => prepare(value).review,
    install,
    inspect: apps.inspect,
    disable: apps.disable,
    uninstall(id: string, expected: number, retention: "retainHistory") {
      check(retention === "retainHistory", "Choose retention explicitly");
      apps.disable(id, expected, retention);
    },
  };
}
