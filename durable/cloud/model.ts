import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { decode } from "./devices.ts";
import type { Env } from "./dispatcher.ts";
import {
  callback,
  challenge,
  exchange,
  GrantFailure,
  renew,
  revoke,
  start,
  supportsModel,
  type Attempt,
  type Identity,
  type Login,
} from "./chatgpt.ts";
import { checkPlan, plan, type Access } from "./plan.ts";

// A different named object isolates this OAuth registration from the
// retired Codex device grant. No path reads, refreshes or falls back to it.
export const planHost = "personal-chatgpt";
const permitted = (env: Env) => env.CHATGPT_INFERENCE === "verified";
const empty = z.strictObject({});
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
type Evidence =
  | { state: "pending" | "failed"; phase: string; status?: number }
  | { state: "passed"; input: number; output: number };
type Vault = { identity?: Identity; login?: Login; attempt?: Attempt; evidence?: Evidence };
const fault = (e: unknown, phase: string): Evidence => ({
  state: "failed",
  phase: e instanceof GrantFailure ? e.phase : phase,
  ...(e instanceof GrantFailure && e.status ? { status: e.status } : {}),
});

export async function blocked(env: Env) {
  if (!permitted(env) || !env.MODEL) return true;
  try {
    return !(await env.MODEL.getByName(planHost).ready());
  } catch {
    return true;
  }
}

export function brokered(env: Env) {
  return plan(
    async () => (permitted(env) && env.MODEL ? env.MODEL.getByName(planHost).access() : null),
    () => blocked(env),
  );
}

export class ModelGrant extends DurableObject<Env> {
  private pending = Promise.resolve();
  private epoch = 0;
  private host: string;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!env.MODEL || !ctx.id.equals(env.MODEL.idFromName(planHost))) throw Error("Unknown installation");
    const sql = ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS installation(id INTEGER PRIMARY KEY CHECK(id=1),host TEXT NOT NULL,iv BLOB,data BLOB,verified INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec("INSERT OR IGNORE INTO installation(id,host) VALUES(1,?)", "urn:uuid:" + crypto.randomUUID());
    this.host = sql.exec<{ host: string }>("SELECT host FROM installation").one().host;
  }
  private async key() {
    const key = decode(this.env.MODEL_SEAL ?? "");
    if (key.byteLength !== 32) throw Error("Missing seal");
    return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  private cipher(iv: ArrayBuffer) {
    return { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(this.host) };
  }
  private async load(): Promise<Vault> {
    const row = this.ctx.storage.sql
      .exec<{ iv: ArrayBuffer; data: ArrayBuffer }>("SELECT iv,data FROM installation WHERE data IS NOT NULL")
      .toArray()[0];
    if (!row) return {};
    const raw = await crypto.subtle.decrypt(this.cipher(row.iv), await this.key(), row.data);
    return JSON.parse(new TextDecoder().decode(raw));
  }
  private async save(v: Vault, epoch: number) {
    const iv = crypto.getRandomValues(new Uint8Array(12)).buffer;
    const bytes = await crypto.subtle.encrypt(
      this.cipher(iv),
      await this.key(),
      new TextEncoder().encode(JSON.stringify(v)),
    );
    if (epoch !== this.epoch) throw new GrantFailure("revoked");
    this.ctx.storage.sql.exec(
      "UPDATE installation SET iv=?,data=?,verified=? WHERE id=1",
      iv,
      bytes,
      v.login && v.evidence?.state === "passed" ? 1 : 0,
    );
  }
  // Never hold a Durable Object input gate across an upstream request.
  // A concurrent revoke fences a late exchange, probe or refresh immediately.
  private serial<T>(action: (v: Vault, epoch: number) => Promise<T>): Promise<T> {
    const epoch = this.epoch;
    const result = this.pending.then(async () => {
      const v = await this.load();
      if (epoch !== this.epoch) throw new GrantFailure("revoked");
      return action(v, epoch);
    });
    this.pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  ready() {
    return (
      permitted(this.env) &&
      this.ctx.storage.sql.exec<{ verified: number }>("SELECT verified FROM installation").one().verified ===
        1
    );
  }
  private async token(v: Vault, epoch: number): Promise<Access> {
    if (!v.login) throw new GrantFailure("login");
    if (v.login.expires < Date.now() + 310_000) {
      v.login = await renew(v.login);
      await this.save(v, epoch);
    }
    if (this.epoch !== epoch || v.login.expires <= Date.now() + 300_000) throw new GrantFailure("expired");
    return { access: v.login.access, expires: v.login.expires };
  }
  async access(): Promise<Access | null> {
    if (!this.ready()) return null;
    return this.serial(async (v, epoch) => {
      if (!this.ready() || v.evidence?.state !== "passed") return null;
      return this.token(v, epoch);
    }).catch(() => null);
  }
  private async verify(v: Vault, epoch: number) {
    if (!permitted(this.env) || !v.login) throw new GrantFailure("disabled");
    // A retry, lost reply or restart must never spend a second request.
    if (v.evidence) return json(v.evidence);
    try {
      const value = await this.token(v, epoch);
      if (!(await supportsModel(value.access))) return json(fault(null, "model-unavailable"));
      v.evidence = { state: "pending", phase: "response" };
      await this.save(v, epoch);
      await this.ctx.storage.sync();
      if (this.epoch !== epoch) throw new GrantFailure("revoked");
      const usage = await checkPlan(async () => (this.epoch === epoch ? value : null));
      v.evidence = { state: "passed", ...usage };
    } catch (e) {
      const result = fault(e, v.evidence ? "response" : "catalog");
      if (!v.evidence) return json(result);
      v.evidence = result;
    }
    await this.save(v, epoch);
    return json(v.evidence);
  }

  async operator(method: string, params: unknown) {
    if (method === "model/status") {
      empty.parse(params);
      const v = await this.load();
      return json({
        configured: !!v.login,
        signingIn: !!v.attempt && v.attempt.expires > Date.now(),
        inference: this.ready() ? "enabled" : "blocked",
        ...(v.evidence ? { check: v.evidence } : {}),
      });
    }
    if (method === "model/revoke") {
      empty.parse(params);
      this.epoch++;
      this.ctx.storage.sql.exec("UPDATE installation SET verified=0");
      return this.serial(async (v, epoch) => {
        await this.save({ identity: v.identity }, epoch);
        const revoked = v.login ? await revoke(v.login).catch(() => false) : null;
        return json({ configured: false, revoked });
      });
    }
    return this.serial(async (v, epoch) => {
      if (method === "model/begin") {
        const { port } = start.parse(params);
        if (v.login && v.evidence?.state === "passed") return json({ error: "Revoke first" }, 409);
        const { attempt, url } = await challenge(this.host, port, v.identity);
        v.attempt = attempt;
        await this.save(v, epoch);
        return json({ url, expires: attempt.expires });
      }
      if (method === "model/complete") {
        const input = callback.parse(params);
        const a = v.attempt;
        if (!a || a.state !== input.state || a.expires <= Date.now())
          return json({ error: "Unknown attempt" }, 409);
        delete v.attempt;
        await this.save(v, epoch);
        try {
          const login = await exchange(a, input, v.identity);
          const { subject, clientId } = login;
          await this.save({ login, identity: { subject, clientId } }, epoch);
          return json({ configured: true });
        } catch (e) {
          return json(fault(e, "verification"));
        }
      }
      if (method === "model/check") {
        z.strictObject({ confirm: z.literal("one-subscription-request") }).parse(params);
        return this.verify(v, epoch);
      }
      throw new GrantFailure("unknown");
    });
  }
}
