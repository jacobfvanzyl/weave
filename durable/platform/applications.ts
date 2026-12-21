import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { ApplicationRef, TemplateVersion } from "../../protocol/thread/v2.ts";
import type { AgentScope, Selection } from "../native/types.ts";
import { commandKey, reference } from "../native/templates.ts";
import type { Authorize } from "../ag-ui/gateway.ts";
import type { Parent } from "../native/directory.ts";
import type { Store } from "./store.ts";
import { clientDefinition } from "./definitions.ts";
import { canonical } from "../../compute/canonical.ts";

export const name = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const resource = z
  .string()
  .regex(/^[A-Za-z0-9._:/-]{1,128}$/)
  .nullable();
const action = z.enum(["create", "read", "submit", "question", "steer", "cancel", "client"]);
export const budgetSchema = z.strictObject({
  threads: z.int().positive().max(4096),
  requests: z.int().positive().max(1000000),
  tokens: z.int().positive().max(1000000000),
});
export const bindingSchema = z.strictObject({
  name,
  template: reference,
  tree: resource,
  compute: resource,
  environment: resource,
  actions: z
    .array(action)
    .min(1)
    .max(7)
    .refine((xs) => new Set(xs).size === xs.length && xs.includes("read")),
  tools: z
    .array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/))
    .max(64)
    .refine((xs) => new Set(xs).size === xs.length),
  children: z.boolean(),
  clients: z.array(clientDefinition).max(16).optional(),
});
export const installSchema = z.strictObject({
  id: name,
  budget: budgetSchema,
  bindings: z
    .array(bindingSchema)
    .min(1)
    .max(32)
    .refine((xs) => new Set(xs.map((b) => b.name)).size === xs.length),
});
export type Install = z.infer<typeof installSchema>;
export type Binding = z.infer<typeof bindingSchema>;
type Installation = Install & { version: number };
export type Scope = AgentScope & { binding: Binding; selection: Selection };
export type Resources = (binding: Binding, template: TemplateVersion) => boolean;

const digest = (value: string) =>
  createHash("sha256")
    .update("weave-application-v1\n" + value)
    .digest("hex");
const refused = (): never => {
  throw Error("Application access denied");
};

// Only the owner can install or change a Binding. A bearer identifies an
// Application, never a person. Neither a prompt nor the Application supplies
// a Thread's role, Template or resource IDs.
export function applications(store: Store, resources: Resources) {
  const { sql, atomic, directory } = store;
  sql(`CREATE TABLE IF NOT EXISTS applications (
    id TEXT PRIMARY KEY, secret TEXT UNIQUE, version INTEGER NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, threads INTEGER NOT NULL DEFAULT 0)`);
  sql(`CREATE TABLE IF NOT EXISTS application_versions (
    app TEXT NOT NULL REFERENCES applications(id), version INTEGER NOT NULL,
    config TEXT NOT NULL, PRIMARY KEY(app,version))`);
  sql(`CREATE TABLE IF NOT EXISTS application_threads (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id), app TEXT NOT NULL, version INTEGER NOT NULL,
    binding TEXT NOT NULL, creator TEXT NOT NULL, request TEXT NOT NULL,
    FOREIGN KEY(app,version) REFERENCES application_versions(app,version), UNIQUE(app,creator,request))`);
  sql(`CREATE TABLE IF NOT EXISTS application_uninstalls (
    app TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(app, version),
    FOREIGN KEY(app,version) REFERENCES application_versions(app,version))`);
  const signals = new Map<string, AbortController>();
  function lifetime(app: string, version: number) {
    const key = app + "/" + version;
    let ctrl = signals.get(key);
    if (!ctrl) {
      ctrl = new AbortController();
      signals.set(key, ctrl);
    }
    return ctrl;
  }
  function config(id: string, version: number): Installation {
    const [row] = sql("SELECT config FROM application_versions WHERE app=? AND version=?", id, version);
    if (!row) return refused();
    return { ...installSchema.parse(JSON.parse(String(row.config))), version };
  }
  function inspect(id: string) {
    const [row] = sql(
      "SELECT version,secret IS NOT NULL AS enabled,threads,requests,tokens FROM applications WHERE id=?",
      id,
    );
    if (!row) return;
    return {
      ...config(id, Number(row.version)),
      enabled: !!row.enabled,
      uninstalled: !!sql(
        "SELECT 1 FROM application_uninstalls WHERE app=? AND version=?",
        id,
        Number(row.version),
      )[0],
      used: { threads: Number(row.threads), requests: Number(row.requests), tokens: Number(row.tokens) },
    };
  }
  function validate(input: unknown, resolve = directory.resolve): Install {
    const value = installSchema.parse(input);
    for (const b of value.bindings) {
      const clients = (b.clients ?? []).map((d) => d.name);
      const v = resolve(b.template, clients);
      if (
        new Set(clients).size !== clients.length ||
        clients.length !== b.tools.filter((t) => t.startsWith("client_")).length ||
        clients.some((tool) => !b.tools.includes(tool)) ||
        !!clients.length !== b.actions.includes("client")
      )
        throw Error("Client definitions must exactly match the approved Binding");
      if (
        !v ||
        !resources(b, v) ||
        !v.definition.tools.every((tool) => b.tools.includes(tool)) ||
        !b.tools.every((tool) => v.definition.tools.includes(tool)) ||
        (v.definition.environment && v.definition.environment !== b.environment) ||
        (v.definition.compute && v.definition.compute !== b.compute) ||
        (b.children && !b.tools.includes("weave_api"))
      )
        throw Error("Binding requirements unavailable");
    }
    return value;
  }
  function install(input: Install, expected = 0) {
    return commit(() => ({ input, expected }));
  }
  // The owner can stage Templates and a version receipt in this same
  // transaction. Invalidate live views only after the commit succeeds.
  function commit(prepare: () => { input: Install; expected: number }) {
    const token = randomBytes(32).toString("base64url");
    const { id, version, expected } = atomic(() => {
      const { input, expected } = prepare();
      const value = validate(input);
      const { id } = value;
      const version = expected + 1;
      const current = inspect(id);
      if ((current?.version ?? 0) !== expected) throw Error("Application changed");
      if (current) sql("UPDATE applications SET secret=?,version=? WHERE id=?", digest(token), version, id);
      else sql("INSERT INTO applications(id,secret,version) VALUES(?,?,?)", id, digest(token), version);
      sql("INSERT INTO application_versions VALUES(?,?,?)", id, version, canonical(value));
      return { id, version, expected };
    });
    if (expected) lifetime(id, expected).abort();
    return { id, version, token };
  }
  function disable(id: string, expected: number, uninstall?: "retainHistory") {
    if (uninstall !== undefined && uninstall !== "retainHistory") throw Error("Choose retention explicitly");
    atomic(() => {
      if (inspect(id)?.version !== expected) throw Error("Application changed");
      sql("UPDATE applications SET secret=NULL WHERE id=?", id);
      if (uninstall) sql("INSERT OR IGNORE INTO application_uninstalls VALUES(?,?)", id, expected);
    });
    lifetime(id, expected).abort();
  }
  function principal(bearer: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(bearer)) return;
    const [row] = sql("SELECT id,version FROM applications WHERE secret=?", digest(bearer));
    return row && { id: String(row.id), version: Number(row.version) };
  }
  function origin(threadId: string): ApplicationRef | undefined {
    const [row] = sql("SELECT app,binding,version FROM application_threads WHERE thread_id=?", threadId);
    if (row)
      return { application: String(row.app), binding: String(row.binding), version: Number(row.version) };
  }
  function selected(ref: ApplicationRef) {
    const installation = config(ref.application, ref.version);
    const binding = installation.bindings.find((b) => b.name === ref.binding);
    return binding ? { binding, budget: installation.budget } : refused();
  }
  function enabled(ref: ApplicationRef, binding: Binding) {
    const [row] = sql(
      "SELECT 1 FROM applications WHERE id=? AND version=? AND secret IS NOT NULL",
      ref.application,
      ref.version,
    );
    if (!row) return false;
    const version = directory.resolve(
      binding.template,
      binding.clients?.map((c) => c.name),
    );
    return !!version && resources(binding, version);
  }
  function reserve(ref: ApplicationRef, key: string, parent?: Parent) {
    const { binding, budget } = selected(ref);
    if (
      !enabled(ref, binding) ||
      !commandKey.safeParse(key).success ||
      (parent ? !binding.children : !binding.actions.includes("create"))
    )
      return refused();
    const creator = parent ? parent.threadId + "/" + parent.generation : "";
    const [old] = sql(
      "SELECT * FROM application_threads WHERE app=? AND creator=? AND request=?",
      ref.application,
      creator,
      key,
    );
    if (old) {
      if (old.version !== ref.version || old.binding !== ref.binding) return refused();
      return String(old.thread_id);
    }
    if (
      !sql(
        "UPDATE applications SET threads=threads+1 WHERE id=? AND threads<? RETURNING id",
        ref.application,
        budget.threads,
      ).length
    )
      return refused();
    const id = directory.reserveApplication(
      key,
      ref.application + "/" + ref.version,
      binding.template,
      parent,
      binding.clients?.map((c) => c.name),
    );
    sql(
      "INSERT INTO application_threads VALUES(?,?,?,?,?,?)",
      id,
      ref.application,
      ref.version,
      ref.binding,
      creator,
      key,
    );
    return id;
  }
  function create(bearer: string, binding: string, key: string) {
    return atomic(() => {
      const p = principal(bearer);
      if (!p) return refused();
      const threadId = reserve({ application: p.id, version: p.version, binding }, key);
      return { threadId, key };
    });
  }
  function child(parent: Parent, key: string, template?: string) {
    return atomic(() => {
      const ref = origin(parent.threadId);
      if (!ref || (template && template !== selected(ref).binding.template)) return refused();
      return reserve(ref, key, parent);
    });
  }
  function scope(threadId: string): Scope | undefined {
    const ref = origin(threadId);
    if (!ref) return;
    const { binding, budget } = selected(ref);
    const ctrl = lifetime(ref.application, ref.version);
    const active = () => !ctrl.signal.aborted && enabled(ref, binding);
    if (
      !active() &&
      !sql(
        "SELECT 1 FROM applications WHERE id=? AND version=? AND secret IS NOT NULL",
        ref.application,
        ref.version,
      ).length
    )
      ctrl.abort();
    return {
      ref,
      binding,
      signal: ctrl.signal,
      active,
      selection: { tree: binding.tree, compute: binding.compute, environment: binding.environment },
      allows: (tool) => active() && binding.tools.includes(tool),
      reserve: (tokens: number) =>
        atomic(() => {
          if (!Number.isSafeInteger(tokens) || tokens < 1 || !active()) return false;
          return !!sql(
            `UPDATE applications SET requests=requests+1,tokens=tokens+?
          WHERE id=? AND version=? AND secret IS NOT NULL AND requests<? AND tokens+?<=? RETURNING id`,
            tokens,
            ref.application,
            ref.version,
            budget.requests,
            tokens,
            budget.tokens,
          ).length;
        }),
    };
  }
  const authorize: Authorize = (token, id) => {
    const p = principal(token);
    const ref = origin(id);
    if (!p || p.id !== ref?.application || p.version !== ref.version) return;
    const { binding } = selected(ref);
    if (!enabled(ref, binding)) return;
    const has = (s: Binding["actions"][number]) => binding.actions.includes(s);
    return {
      rights: {
        submit: has("submit"),
        question: has("question"),
        steer: has("steer"),
        cancel: has("cancel"),
        approve: false,
      },
      revoked: lifetime(p.id, p.version).signal,
    };
  };
  return {
    install,
    commit,
    disable,
    inspect,
    validate,
    config,
    origin,
    scope,
    authorize,
    create,
    child,
    principal,
  };
}
export type Applications = ReturnType<typeof applications>;
