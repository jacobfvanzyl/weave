// Dedicated, single-owner Sign in with ChatGPT for a local installation.
// The Thread sees an access-only Pi AI provider, never the renewal record.
// No lookup of API keys, vendor logins, Dispatcher or Worker credentials.
import { randomUUID } from "node:crypto";
import { budget, effort as levels, limits, outputTokens, type Limits } from "./settings.ts";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { ModelOption } from "../native/types.ts";
import { privateDatabase } from "../platform/subscription.ts";
import { signIn } from "../scripts/chatgpt-login.ts";
import {
  callback,
  challenge,
  exchange,
  GrantFailure,
  planModel,
  planCatalog,
  renew,
  revoke,
  start,
  supportsModel,
  type Attempt,
  type Identity,
  type Login,
} from "../cloud/chatgpt.ts";
import { checkPlan, plan, type Access } from "../cloud/plan.ts";

export { effort, limits, type Limits } from "./settings.ts";
type Record = {
  host: string;
  epoch: number;
  identity: string | null;
  login: string | null;
  probe: string | null;
};

export function account(path: string) {
  const db = privateDatabase(path, "plan.sqlite");
  db.exec(`CREATE TABLE IF NOT EXISTS installation (
    id INTEGER PRIMARY KEY CHECK(id=1), host TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
    identity TEXT, login TEXT, probe TEXT)`);
  db.prepare("INSERT OR IGNORE INTO installation(id,host) VALUES (1,?)").run("urn:uuid:" + randomUUID());
  const load = () => db.prepare("SELECT * FROM installation").get() as Record;
  const status = () => {
    const row = db.prepare("SELECT login IS NOT NULL AS configured, probe FROM installation").get()!;
    const check = row.probe ? JSON.parse(String(row.probe)) : null;
    return {
      model: planModel,
      configured: !!row.configured,
      ready: !!row.configured && check?.state === "passed",
      check,
    };
  };

  // Serialize refreshes across Threads. The only transaction held across I/O
  // is on this private database, never on Pi's journal or the Thread directory.
  let pending = Promise.resolve();
  function access(probeEpoch?: number): Promise<Access | null> {
    const run = pending.then(async () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = load();
        if (!row.login || (probeEpoch === undefined ? !status().ready : row.epoch !== probeEpoch))
          return null;
        let login: Login = JSON.parse(row.login);
        if (login.expires < Date.now() + 310_000) {
          login = await renew(login);
          db.prepare("UPDATE installation SET login=?").run(JSON.stringify(login));
        }
        if (login.expires <= Date.now() + 300_000) return null;
        return { access: login.access, expires: login.expires };
      } finally {
        db.exec("COMMIT");
      }
    });
    pending = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  // Only cache public model metadata. A new grant must fetch its own catalogue.
  let catalog: { epoch: number; until: number; models: ModelOption[] } | undefined;
  async function choices(provider: ReturnType<typeof plan>["provider"]) {
    const epoch = Number(db.prepare("SELECT epoch FROM installation").get()!.epoch);
    if (!status().ready) throw new GrantFailure("unavailable");
    if (catalog?.epoch === epoch && catalog.until > Date.now()) return catalog.models;
    const credential = await access();
    if (!credential) throw new GrantFailure("unavailable");
    const listed = await planCatalog(credential.access);
    const known = provider.getModels();
    const models = listed.flatMap(({ id, levels: allowed }) => {
      const model = known.find((m) => m.id === id && m.api === "openai-responses");
      if (!model) return [];
      const supported = getSupportedThinkingLevels(model);
      const efforts = levels.options.filter(
        (e) => supported.includes(e) && (!allowed || allowed.includes(e)),
      );
      return efforts.length ? [{ model: id, efforts }] : [];
    });
    if (!models.length || db.prepare("SELECT epoch FROM installation").get()!.epoch !== epoch)
      throw new GrantFailure("catalog");
    catalog = { epoch, until: Date.now() + 60_000, models };
    return models;
  }

  async function login(offer: (local: string) => void) {
    const row = load();
    if (row.login) throw Error("Already signed in. Sign out before replacing this grant.");
    const previous: Identity | undefined = row.identity ? JSON.parse(row.identity) : undefined;
    let attempt: Attempt | undefined;
    return signIn(async (method, data) => {
      if (method === "model/begin") {
        const value = await challenge(row.host, start.parse(data).port, previous);
        attempt = value.attempt;
        return Response.json({ url: value.url, expires: attempt.expires });
      }
      if (method !== "model/complete" || !attempt) throw Error("Invalid sign-in");
      const grant = await exchange(attempt, callback.parse(data), previous);
      const { subject, clientId } = grant;
      const saved = db
        .prepare(
          "UPDATE installation SET epoch=epoch+1,login=?,identity=?,probe=NULL WHERE epoch=? AND login IS NULL",
        )
        .run(JSON.stringify(grant), JSON.stringify({ subject, clientId }), row.epoch);
      return Response.json({ configured: saved.changes === 1 });
    }, offer);
  }

  async function check() {
    const row = load();
    if (!row.login) throw Error("Sign in first");
    if (row.probe) return status();
    const credential = await access(row.epoch);
    if (!credential || !(await supportsModel(credential.access))) throw new GrantFailure("model-unavailable");
    // Record the single allowed attempt before transport. A crash leaves
    // pending evidence and cannot spend another request on a retry.
    const claim = db
      .prepare("UPDATE installation SET probe=? WHERE epoch=? AND probe IS NULL AND login IS NOT NULL")
      .run(JSON.stringify({ state: "pending" }), row.epoch);
    if (claim.changes === 1) {
      const evidence = await checkPlan(() => access(row.epoch), "local").then(
        (usage) => ({ state: "passed", ...usage }),
        (error) => ({
          state: "failed",
          phase: error instanceof GrantFailure ? error.phase : "response",
          status: error instanceof GrantFailure ? error.status : 0,
        }),
      );
      db.prepare("UPDATE installation SET probe=? WHERE epoch=?").run(JSON.stringify(evidence), row.epoch);
    }
    return status();
  }

  return {
    status,
    login,
    check,
    async logout() {
      await pending;
      db.exec("BEGIN IMMEDIATE");
      const row = load();
      db.exec("UPDATE installation SET login=NULL,probe=NULL,epoch=epoch+1; COMMIT");
      return { revoked: row.login ? await revoke(JSON.parse(row.login)).catch(() => false) : null };
    },
    grant(config: Limits) {
      const { effort, requests, output } = limits.parse(config);
      const grant = plan(
        () => access(),
        async () => !status().ready,
        "local",
      );
      Object.assign(grant.settings, { thinkingLevel: effort, requests, tokens: requests * output });
      grant.choices = () => choices(grant.provider);
      grant.outputPolicy = {
        allows: (tokens) => outputTokens.safeParse(tokens).success,
        // Keep the pinned project guides unchanged. Replace only Weave's
        // own budget sentence in the request, including on older Threads.
        instructions: (standing, tokens) =>
          standing.replace(budget(requests, output), budget(requests, tokens)),
      };
      return grant;
    },
    async close() {
      await pending;
      db.close();
    },
  };
}
