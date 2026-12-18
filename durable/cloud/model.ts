import { DurableObject } from "cloudflare:workers";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { z } from "zod";
import { subscription } from "../native/subscription.ts";
import { decode } from "./devices.ts";
import type { Env } from "./dispatcher.ts";

// Pi 1.10 normally resolves OAuth adapters through a dynamic file URL.
// Use its public static registration hook. Only the Codex device flow is
// selected. No local callback server, automatic browser or fallback key.
registerBunOAuthFlows();

const provider = "openai-codex";
const blocked = (env: Env) => env.CHATGPT_INFERENCE !== "enabled";
const deny = () => new Error("Dedicated ChatGPT sign-in required");
const empty = z.strictObject({});
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });

export function brokered(env: Env) {
  const credentials: CredentialStore = {
    async list() {
      return [];
    },
    async read(id, options) {
      if (blocked(env) || id !== provider || !env.MODEL) throw deny();
      options?.signal?.throwIfAborted();
      const result = await env.MODEL.getByName("subscription").access();
      options?.signal?.throwIfAborted();
      if (!result) throw deny();
      // Re-resolve through the broker on every invocation. Only the broker
      // can rotate credentials. Never return its refresh token to a Thread.
      return { type: "oauth", ...result, refresh: "" };
    },
    async modify() {
      throw deny();
    },
    async delete() {
      throw deny();
    },
  };
  return { ...subscription(credentials).grant(), brokered: true as const, blocked: blocked(env) };
}

const valid = (c?: Credential) => {
  if (c?.type !== "oauth" || !c.refresh || !c.access || !Number.isFinite(c.expires)) throw deny();
  return c;
};

export class ModelGrant extends DurableObject<Env> {
  private pending = Promise.resolve();
  private attempt?: AbortController;
  private revision = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!env.MODEL || !ctx.id.equals(env.MODEL.idFromName("subscription"))) throw deny();
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS grant_value(id INTEGER PRIMARY KEY CHECK(id=1), iv BLOB, data BLOB)",
    );
  }

  private async seal() {
    const key = decode(this.env.MODEL_SEAL ?? "");
    if (key.byteLength !== 32) throw deny();
    return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  private record() {
    return this.ctx.storage.sql
      .exec<{ iv: ArrayBuffer; data: ArrayBuffer }>("SELECT iv,data FROM grant_value WHERE id=1")
      .toArray()[0];
  }

  // Serialize read/refresh/rotation in one DO without holding an input gate
  // over a network call. Revocation wins even during a login or a refresh.
  private store(revision: number): CredentialStore {
    const check = () => {
      if (this.revision !== revision) throw deny();
    };
    const read = async (id: string) => {
      check();
      const row = this.record();
      if (id !== provider || !row) return undefined;
      const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv }, await this.seal(), row.data);
      check();
      return valid(JSON.parse(new TextDecoder().decode(raw)));
    };
    return {
      read,
      async delete() {
        throw deny();
      },
      list: async () => (this.record() ? [{ providerId: provider, type: "oauth" as const }] : []),
      modify: (id, fn, options) => {
        const updating = this.pending.then(async () => {
          if (id !== provider) throw deny();
          options?.signal?.throwIfAborted();
          const current = await read(id);
          const next = await fn(current);
          check();
          if (!next) return current;
          const raw = new TextEncoder().encode(JSON.stringify(valid(next)));
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.seal(), raw);
          check();
          this.ctx.storage.sql.exec("INSERT OR REPLACE INTO grant_value VALUES(1,?,?)", iv.buffer, data);
          return next;
        });
        this.pending = updating.then(
          () => {},
          () => {},
        );
        return updating;
      },
    };
  }

  async access() {
    if (blocked(this.env)) return null;
    try {
      const revision = this.revision;
      const credentials = this.store(revision);
      const models = createModels({
        credentials,
        authContext: { env: async () => undefined, fileExists: async () => false },
      });
      models.setProvider(subscription(credentials).grant().provider);
      const resolved = await models.getAuth(provider, { minOAuthValidityMs: 310_000 });
      const { access, expires } = valid(await credentials.read(provider));
      if (revision !== this.revision || resolved?.auth.apiKey !== access) return null;
      return { access, expires };
    } catch {
      return null;
    }
  }

  async operator(method: string, params: unknown) {
    if (method === "model/status") {
      empty.parse(params);
      return json({
        configured: !!this.record(),
        signingIn: !!this.attempt,
        inference: blocked(this.env) ? "blocked" : "enabled",
      });
    }
    if (method === "model/revoke") {
      empty.parse(params);
      this.revision++;
      this.attempt?.abort();
      this.ctx.storage.sql.exec("DELETE FROM grant_value");
      return json({ configured: false });
    }
    if (method !== "model/login") throw deny();
    z.strictObject({ confirm: z.literal("device-code") }).parse(params);
    if (this.attempt || this.record()) return json({ error: "Revoke the current grant first" }, 409);
    const revision = this.revision;
    await this.seal();
    if (revision !== this.revision) throw deny();
    if (this.attempt || this.record()) return json({ error: "Already active" }, 409);
    const session = new AbortController();
    this.attempt = session;
    const login = subscription(this.store(this.revision));
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (event: object) =>
          controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n"));
        const signal = AbortSignal.any([session.signal, AbortSignal.timeout(900_000)]);
        this.ctx.waitUntil(
          login
            .login((url, code) => send({ url, code }), signal)
            .then(() => {
              if (!session.signal.aborted) send({ configured: !!this.record() });
            })
            .catch(() => {
              if (!session.signal.aborted) send({ configured: false });
            })
            .finally(() => {
              this.attempt = undefined;
              if (controller.desiredSize !== null) controller.close();
            }),
        );
      },
      cancel: () => session.abort(),
    });
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" },
    });
  }
}
