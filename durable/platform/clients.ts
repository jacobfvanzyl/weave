import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Applications, Scope } from "./applications.ts";
import type { Store } from "./store.ts";
import type { Operation, Receipt, Services } from "../native/types.ts";
import { canonical } from "../../compute/canonical.ts";
import { matches, clientName } from "./definitions.ts";

const id = z.string().regex(/^[a-zA-Z0-9_-]{22}$/);
const threadId = z.string().regex(/^wt-d_[a-zA-Z0-9_-]{20}$/);
const actions = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("register"),
    threadId,
    label: z.string().regex(/^[A-Za-z0-9 _.-]{1,48}$/),
    tools: z
      .array(clientName)
      .min(1)
      .max(16)
      .refine((v) => v.length === new Set(v).size),
  }),
  z.strictObject({ kind: z.literal("select"), threadId, instance: id }),
  z.strictObject({ kind: z.literal("state"), threadId }),
  z.strictObject({ kind: z.literal("poll") }),
  z.strictObject({ kind: z.literal("offline") }),
  z.strictObject({
    kind: z.literal("result"),
    call: id,
    receipt: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("succeeded"), value: z.record(z.string(), z.unknown()) }),
      z.strictObject({ state: z.literal("failed") }),
      z.strictObject({ state: z.literal("unknown") }),
    ]),
  }),
]);
const digest = (v: string) =>
  createHash("sha256")
    .update("weave-client-v1\n" + v)
    .digest("hex");
const random = () => randomBytes(16).toString("base64url");
const deny = (): never => {
  throw Error("Invalid Client operation");
};

// Never dispatch from a transcript. Poll is a transactional, one-time claim
// on one machine. Further polls can reconcile a receipt but never get the
// payload again, even after a service restart or a lost HTTP response.
export function clients({ sql, atomic }: Store, apps: Applications, now = Date.now) {
  sql(`CREATE TABLE IF NOT EXISTS client_instances(
    id TEXT PRIMARY KEY, secret TEXT UNIQUE NOT NULL, thread_id TEXT NOT NULL REFERENCES application_threads(thread_id),
    label TEXT NOT NULL, tools TEXT NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS client_selection(
    thread_id TEXT PRIMARY KEY, instance TEXT NOT NULL REFERENCES client_instances(id))`);
  sql(`CREATE TABLE IF NOT EXISTS client_calls(
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, operation TEXT NOT NULL, instance TEXT NOT NULL REFERENCES client_instances(id),
    name TEXT NOT NULL, args TEXT NOT NULL, claimed INTEGER, receipt TEXT, UNIQUE(thread_id, operation))`);
  sql("CREATE INDEX IF NOT EXISTS client_pending ON client_calls(instance) WHERE receipt IS NULL");
  sql(`CREATE TABLE IF NOT EXISTS client_state(
    thread_id TEXT NOT NULL, name TEXT NOT NULL, call TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(thread_id,name))`);
  // Presence is deliberately forgotten on restart. Selection and dispatch survive.
  const online = new Map<string, number>();
  const touch = (instance: string) => online.set(instance, now() + 15000);
  const registered = (thread: string, instance: string) =>
    sql("SELECT id,label,tools FROM client_instances WHERE thread_id=? AND id=?", thread, instance)[0];
  function current(thread: string) {
    return sql(
      `SELECT c.id,c.label,c.tools FROM client_selection s JOIN client_instances c
      ON s.instance=c.id AND s.thread_id=c.thread_id WHERE s.thread_id=?`,
      thread,
    )[0];
  }
  function access(thread: string) {
    const scope = apps.scope(thread);
    if (!scope?.active() || !scope.binding.actions.includes("client")) return deny();
    return scope;
  }
  function request(token: string, body: unknown): object {
    const a = actions.parse(body);
    return atomic(() => {
      if ("threadId" in a) {
        const thread = a.threadId;
        if (!apps.authorize(token, thread)) return deny();
        const scope = access(thread);
        if (a.kind === "state") {
          const selected = current(thread);
          const shared = Object.fromEntries(
            sql("SELECT name,value FROM client_state WHERE thread_id=?", thread).map((r) => [
              r.name,
              JSON.parse(String(r.value)),
            ]),
          );
          return { selected: selected?.id ?? null, shared };
        }
        if (a.kind === "select") {
          if (!registered(thread, a.instance)) return deny();
          sql("UPDATE client_selection SET instance=? WHERE thread_id=?", a.instance, thread);
          return { selected: a.instance };
        }
        if (
          a.tools.some((name) => !scope.binding.clients?.some((d) => d.name === name)) ||
          Number(sql("SELECT count(*) AS n FROM client_instances WHERE thread_id=?", thread)[0].n) >= 32
        )
          return deny();
        const instance = random(),
          secret = randomBytes(32).toString("base64url");
        sql(
          "INSERT INTO client_instances VALUES(?,?,?,?,?)",
          instance,
          digest(secret),
          thread,
          a.label,
          canonical(a.tools),
        );
        sql("INSERT OR IGNORE INTO client_selection VALUES(?,?)", thread, instance);
        touch(instance);
        return { instance, secret };
      }
      const [owner] = sql("SELECT thread_id,id FROM client_instances WHERE secret=?", digest(token));
      if (!owner) return deny();
      const thread = String(owner.thread_id),
        instance = String(owner.id);
      const scope = access(thread);
      if (a.kind === "offline") {
        online.delete(instance);
        return { offline: true };
      }
      if (a.kind === "poll") {
        touch(instance);
        const [row] = sql(
          "SELECT * FROM client_calls WHERE instance=? AND receipt IS NULL ORDER BY rowid LIMIT 1",
          instance,
        );
        if (!row) return { kind: "idle" };
        if (!scope.allows(String(row.name))) return deny();
        if (row.claimed != null) return { kind: "reconcile", call: row.id };
        sql("UPDATE client_calls SET claimed=? WHERE id=?", now(), String(row.id));
        return { kind: "execute", call: row.id, name: row.name, args: JSON.parse(String(row.args)) };
      }
      const [row] = sql(
        "SELECT * FROM client_calls WHERE id=? AND instance=? AND claimed IS NOT NULL",
        a.call,
        instance,
      );
      if (!row) return deny();
      const def = scope.binding.clients?.find((d) => d.name === row.name);
      const receipt = canonical(a.receipt);
      if (
        !def ||
        !scope.allows(def.name) ||
        (a.receipt.state === "succeeded" && !matches(def.outputSchema, a.receipt.value)) ||
        (row.receipt != null && row.receipt !== receipt)
      )
        return deny();
      if (!row.receipt) {
        sql("UPDATE client_calls SET receipt=? WHERE id=?", receipt, a.call);
        if (def.shared && a.receipt.state === "succeeded")
          sql(
            "INSERT OR REPLACE INTO client_state VALUES(?,?,?,?)",
            thread,
            def.name,
            a.call,
            canonical(a.receipt.value),
          );
      }
      return { ack: a.call };
    });
  }

  function service(caller: string, scope?: Scope): Services["client"] {
    const definitions = scope?.binding.clients;
    if (!scope || !definitions?.length) return;
    function authorized(op: Operation) {
      const info = registered(caller, op.target.instance ?? "");
      const def = definitions?.find((d) => d.name === op.name);
      return (
        !!info &&
        !!def &&
        scope!.allows(op.name) &&
        matches(def.inputSchema, op.args) &&
        JSON.parse(String(info.tools)).includes(op.name) &&
        op.target.approval === (def.approval === "owner")
      );
    }
    function settle(op: Operation, signal?: AbortSignal): Receipt {
      return atomic(() => {
        const [row] = sql("SELECT * FROM client_calls WHERE thread_id=? AND operation=?", caller, op.key);
        const args = canonical(op.args);
        if (row && (row.instance !== op.target.instance || row.args !== args || row.name !== op.name))
          return { state: "unknown" };
        if (row?.receipt) {
          const saved = JSON.parse(String(row.receipt));
          return saved.state === "succeeded"
            ? { state: "succeeded", text: canonical(saved.value) }
            : { state: saved.state };
        }
        if (
          signal?.aborted ||
          !authorized(op) ||
          (row?.claimed != null && now() - Number(row.claimed) >= 120000)
        ) {
          const result: Receipt = { state: row?.claimed != null ? "unknown" : "cancelled" };
          if (row) sql("UPDATE client_calls SET receipt=? WHERE id=?", canonical(result), String(row.id));
          return result;
        }
        // Recovery may safely insert an absent intent. The UNIQUE operation
        // tombstone survives cancellation and lost receipts.
        if (!row)
          sql(
            "INSERT INTO client_calls VALUES(?,?,?,?,?,?,NULL,NULL)",
            random(),
            caller,
            op.key,
            op.target.instance!,
            op.name,
            args,
          );
        return { state: "retry" };
      });
    }
    return {
      caller,
      tools: definitions.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      available(name) {
        const target = current(caller);
        return (
          !!target &&
          (online.get(String(target.id)) ?? 0) > now() &&
          JSON.parse(String(target.tools)).includes(name)
        );
      },
      resolve({ name, args }) {
        const def = definitions.find((d) => d.name === name);
        const target = current(caller);
        if (
          !def ||
          !scope.allows(name) ||
          !target ||
          !JSON.parse(String(target.tools)).includes(name) ||
          !matches(def.inputSchema, args)
        )
          return null;
        return { instance: String(target.id), approval: def.approval === "owner" };
      },
      describe(op) {
        const label = registered(caller, op.target.instance!)?.label;
        const def = definitions.find((d) => d.name === op.name)!;
        return (
          op.name +
          " on " +
          label +
          " (" +
          op.target.instance!.slice(0, 8) +
          ") · " +
          def.scope +
          (op.target.approval ? " · " + canonical(op.args) : "")
        );
      },
      authorized,
      start: settle,
      reconcile: settle,
    };
  }
  return { request, service };
}
