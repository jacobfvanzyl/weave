import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { ComputePolicy, ComputeResult } from "../../protocol/thread/v2.ts";
import type { Offer } from "../../compute/engine/proposal.ts";
import { execution, filesOnly } from "../../compute/engine/resources.ts";
import { Processes } from "../../compute/processes/index.ts";
import { ComputeGrants, verifier, type Decision, type ExternalResult } from "../../compute/processes/grants/index.ts";
import type { Plan } from "../../compute/processes/contract.ts";
import { controller } from "./pool.ts";
import { localSprites, request, until } from "./local-sprites.ts";

const { tree, computer, profile, environment } = request;
const scope = { id: "project", name: "Example", tree };
const denied = /Process or permission unavailable/;
const defaults: ComputePolicy = {
  computers: [computer],
  permissions: ["run", "inspect", "logs", "stop"],
  treeAccess: "write",
  expiresAt: 1000000,
  maxConcurrent: 1,
  maxSeconds: 29,
  maxRuns: 4,
  budgetMicros: 20,
  automatic: false,
  trustShared: false,
  allowMetered: false,
};
const token = () => "Bearer weave_compute_" + randomBytes(32).toString("base64url");
const command = { kind: "plan", key: "repeat", command: "printf result" } as const;
const start = ({ id, approval }: Plan) => ({ kind: "start", id, approval }) as const;
const decide = ({ id, approval }: Plan, allow = true): Decision => ({
  kind: "decide",
  id,
  approval,
  allow,
});
const grant = (response: ComputeResult) => {
  assert.equal(response.kind, "grant");
  return response.grant;
};
const proposal = async (reply: Promise<ExternalResult>) => {
  const value = await reply;
  assert.equal(value.kind, "plan");
  return value;
};

async function fixture(t: TestContext, price: Offer["price"] = { runMicros: 10, warmMinuteMicros: 0 }) {
  const sprite = await localSprites(t);
  const { state } = sprite;
  const flags = { online: true, time: 1000, select: async () => state.revision };
  const offer = { provider: sprite.provider, price, online: () => flags.online };
  const db = controller(t, [offer], 100);
  const options = [
    ...execution(filesOnly("files", tree, "Example", "src"), environment, "default", [computer, "hidden"]),
    ...execution(filesOnly("private", "other", "Confidential"), environment, "default", [computer]),
  ];
  const now = () => flags.time;
  function open() {
    const grants = new ComputeGrants(db.pool.database, now);
    const jobs = new Processes({
      pool: db.pool,
      now,
      pollMs: 0,
      resources: () => ({ options }),
      clients: grants.hooks(() => ({ options })),
      select: async (_caller, r) => (r.tree === tree ? { tree, atRevision: await flags.select() } : null),
      policy: (_caller, revision) => ({
        resolve: () => ({
          tree,
          environment,
          profile,
          grant: "fixture",
          revision: revision!,
          maxCostMicros: 100,
        }),
        current: (op) => op.target.tree === tree && op.target.grant === "fixture",
      }),
    });
    return { grants, jobs };
  }
  let { grants, jobs } = open();
  t.after(() => jobs.close());
  function issue(changes: Partial<ComputePolicy> = {}, authorization = token()) {
    const action = {
      kind: "issue",
      project: scope.id,
      name: "T3",
      policy: { ...defaults, ...changes },
      fingerprint: verifier(authorization),
    } as const;
    const issued = grant(grants.manage(action, scope));
    return {
      id: issued.id,
      issued,
      authorization,
      action,
      read: () => grant(grants.manage({ kind: "grant", id: issued.id })),
      call: async (raw: unknown) =>
        grants.request(jobs, grants.authenticate(verifier(authorization)).id, raw),
      narrow: (p: Partial<ComputePolicy>, version = 1) =>
        grant(grants.manage({ kind: "narrow", policy: { ...issued.policy, ...p }, version, id: issued.id })),
      revoke: () => grant(grants.manage({ kind: "revoke", id: issued.id })),
    };
  }
  return {
    issue,
    db,
    state,
    flags,
    sprite,
    get grants() {
      return grants;
    },
    get jobs() {
      return jobs;
    },
    approvals: () => {
      const reply = grants.approvals({ kind: "approvals" });
      assert.equal(reply.kind, "approvals");
      return reply.approvals;
    },
    async answer(action: Decision) {
      const g = grants.decide(action);
      if (g) await jobs.approveClient(g.id, action.id, action.approval);
    },
    async restart() {
      await jobs.close();
      offer.provider = await sprite.restart();
      await db.restart();
      ({ grants, jobs } = open());
    },
    async settle(id: string, wanted: string) {
      await until(async () => {
        await jobs.tick();
        return jobs.store.read(id).info.state === wanted;
      });
    },
  };
}
test("a connection shares one durable subject, independent approvals and spending across sessions", async (t) => {
  const f = await fixture(t);
  const a = f.issue(),
    again = f.issue({}, a.authorization),
    b = f.issue();
  assert.equal(a.id, again.id);
  assert.notEqual(b.id, a.id);
  assert.throws(() => f.issue({ automatic: true }, a.authorization), denied);
  assert.throws(() => f.grants.authenticate(verifier(token())), denied);
  for (const input of [
    null,
    a.id,
    "Bearer " + a.action.fingerprint,
    a.authorization + " ",
    "bearer " + a.authorization.slice(7),
  ])
    assert.throws(() => verifier(input), denied);
  const resources = await a.call({ kind: "resources" });
  assert.equal(resources.kind, "resources");
  assert.deepEqual(
    resources.choices.options.map((o) => [o.computer, o.tree]),
    [[computer, tree]],
  );
  assert.doesNotMatch(JSON.stringify(resources), /hidden|Confidential/);
  const plan = await proposal(a.call(command));
  assert.deepEqual(await again.call(command), plan);
  const other = await proposal(b.call(command));
  assert.notEqual(plan.id, other.id);
  assert.notEqual(plan.approval, other.approval);
  const { id } = plan;
  for (const bad of [
    { ...command, tree: "other" },
    { ...command, project: "other" },
    { ...command, caller: b.id },
    { ...command, subject: "person" },
    { ...command, role: "owner" },
    { ...command, grant: a.id },
    { ...command, command: "substitute" },
    { ...command, key: "bg", background: true },
    { ...command, key: "choice", choice: "hidden", expected: resources.choices.revision },
    { ...start(plan), approved: true },
    { ...start(plan), paired: true },
    { ...start(plan), command: "substitute" },
    { ...start(plan), approval: other.approval },
    decide(plan),
    { kind: "grants" },
    a.action,
    { kind: "plan", shell: "bash", key: "terminal" },
    { kind: "handoff", id, key: "h" },
    { kind: "input", key: "i", id, text: "bad", epoch: 0 },
    { kind: "extend", key: "e", id, hours: 1 },
  ])
    await assert.rejects(a.call(bad), denied);
  await assert.rejects(b.call(start(plan)), denied);
  await assert.rejects(f.jobs.person(start(plan)), denied);
  await assert.rejects(f.jobs.client(a.id).request(start(plan)), denied);
  await assert.rejects(f.answer(decide(plan)), denied);
  assert.deepEqual(await a.call(start(plan)), { kind: "waiting", id });
  assert.deepEqual(await again.call(start(plan)), { kind: "waiting", id });
  assert.equal(f.state.creates, 0);
  assert.equal(f.db.pool.spentMicros, 0);
  assert.equal(a.read().admitted, 0);
  const pending = f.approvals();
  assert.deepEqual(pending, [
    {
      id,
      approval: plan.approval,
      grant: a.id,
      version: 1,
      name: "T3",
      project: "project",
      projectName: "Example",
      tree,
      directory: "src",
      revision: 3,
      computer,
      environment: environment.id + "@" + environment.version,
      profile: profile.id,
      command: command.command,
      background: false,
      limitMs: 29000,
      costMicros: 10,
      billing: "fixed",
      monthlyLimitMicros: null,
      shared: false,
      createdAt: 1000,
      expiresAt: defaults.expiresAt,
    },
  ]);
  await f.restart();
  assert.deepEqual(f.approvals(), pending);
  await assert.rejects(f.answer({ ...decide(plan), approval: other.approval }), denied);
  await Promise.all([f.answer(decide(plan)), f.answer(decide(plan))]);
  await f.answer(decide(plan));
  await assert.rejects(f.answer(decide(plan, false)), denied);
  assert.equal(f.approvals().length, 0);
  assert.equal((await again.call(start(plan))).kind, "status");
  assert.equal(again.read().reservedMicros, 10);
  assert.equal(again.read().admitted, 1);
  assert.equal(a.read().active, 1);
  assert.equal(b.read().reservedMicros, 0);
  await f.settle(id, "running");
  const info = f.jobs.store.read(id).info;
  assert.equal(info.deadline! - info.startedAt!, 29000);
  assert.equal(info.hourMicros, null);
  for (const bad of [
    { kind: "inspect", id },
    { kind: "logs", id },
    { kind: "stop", key: "stop", id },
    start(plan),
  ])
    await assert.rejects(b.call(bad), denied);
  assert.deepEqual(await b.call({ kind: "list" }), { kind: "list", processes: [], before: null });
  assert.equal((await a.call({ kind: "logs", id })).kind, "logs");
  assert.equal((await again.call({ kind: "inspect", id })).kind, "status");
  const visible = JSON.stringify([
    pending,
    plan,
    a.read(),
    f.jobs.store.read(id),
    await a.call({ kind: "list" }),
  ]);
  for (const secret of [a.authorization.slice(7), a.action.fingerprint, "only-a-local-test-token"])
    assert.equal(visible.includes(secret), false);
  assert.equal(
    JSON.stringify(f.db.db.prepare("SELECT * FROM compute_grants").all()).includes(a.authorization.slice(7)),
    false,
  );
  await again.call({ kind: "stop", key: "stop", id });
  await f.jobs.tick();
  f.state.socket!.send(Buffer.from([3, 143]));
  await f.settle(id, "cancelled");
  assert.equal(a.read().active, 0);
  assert.equal(f.state.exec.length, 1);
});

test("narrowing is monotonic and durable, invalidates old plans, and keeps usage", async (t) => {
  const f = await fixture(t);
  const a = f.issue({ maxConcurrent: 2, computers: [computer, "other"] });
  for (const change of [
    { automatic: true },
    { allowMetered: true },
    { trustShared: true },
    { budgetMicros: 21 },
    { maxRuns: 5 },
    { maxConcurrent: 3 },
    { maxSeconds: 30 },
    { expiresAt: defaults.expiresAt + 1 },
    { computers: ["unknown"] },
    { permissions: [...defaults.permissions, "background" as const] },
  ])
    assert.throws(() => a.narrow(change), denied);
  assert.throws(() => a.narrow({ maxRuns: 3 }, 2), denied);
  const first = await proposal(a.call(command));
  await a.call(start(first));
  assert.equal(f.approvals().length, 1);
  const changes = {
    permissions: ["inspect", "run"] as Array<"inspect" | "run">,
    computers: [computer],
    maxConcurrent: 1,
    maxRuns: 2,
  };
  const revision = a.narrow(changes);
  assert.equal(revision.version, 2);
  assert.deepEqual(a.narrow(changes), revision);
  assert.equal(f.approvals().length, 0);
  await f.restart();
  await assert.rejects(a.call(start(first)), denied);
  await assert.rejects(f.answer(decide(first)), denied);
  await assert.rejects(a.call(command), denied);
  const next = await proposal(a.call({ ...command, key: "fresh" }));
  await a.call(start(next));
  await f.answer(decide(next));
  await f.settle(next.id, "running");
  for (const action of [
    { kind: "logs", id: next.id },
    { kind: "stop", id: next.id, key: "stop" },
  ])
    await assert.rejects(a.call(action), denied);
  const limited = a.narrow({ ...changes, permissions: ["inspect"], treeAccess: "none", budgetMicros: 0 }, 2);
  assert.equal(limited.version, 3);
  assert.equal(limited.reservedMicros, 10);
  assert.equal(limited.admitted, 1);
  assert.equal((await a.call({ kind: "inspect", id: next.id })).kind, "status");
  await assert.rejects(a.call({ ...command, key: "next" }), denied);
  f.state.socket!.send(Buffer.from([3, 0]));
  await f.settle(next.id, "succeeded");
  assert.equal(f.state.revision, 4);
  assert.equal(f.state.exec.length, 1);
});

test("denied reviews and decisions survive retries while stale inputs remain unapproved", async (t) => {
  const f = await fixture(t);
  const a = f.issue();
  const plan = await proposal(a.call(command));
  await a.call(start(plan));
  await f.answer(decide(plan, false));
  await f.restart();
  await f.answer(decide(plan, false));
  assert.deepEqual(await a.call(start(plan)), { kind: "denied", id: plan.id });
  await assert.rejects(f.answer(decide(plan)), denied);
  const old = await proposal(a.call({ ...command, key: "changed" }));
  await a.call(start(old));
  f.state.revision++;
  await assert.rejects(f.answer(decide(old)), denied);
  assert.equal(a.read().admitted, 0);
  await f.answer(decide(old, false));
  const current = await proposal(a.call({ ...command, key: "moved" }));
  await a.call(start(current));
  f.db.db
    .prepare("UPDATE processes SET data=json_set(data,'$.op.args.command',?) WHERE id=?")
    .run("substituted command", current.id);
  await assert.rejects(f.answer(decide(current)), denied);
  assert.equal(f.state.creates, 0);
  assert.equal(f.db.pool.spentMicros, 0);
});

test("only one racing decision can reserve a slot or the remaining fixed charge", async (t) => {
  for (const limits of [
    { maxConcurrent: 1 },
    { maxConcurrent: 2, budgetMicros: 10 },
    { maxConcurrent: 2, maxRuns: 1 },
  ]) {
    const f = await fixture(t);
    const a = f.issue(limits);
    const plans = await Promise.all(["one", "two"].map((key) => proposal(a.call({ ...command, key }))));
    await Promise.all(plans.map((plan) => a.call(start(plan))));
    const result = await Promise.allSettled(plans.map((plan) => f.answer(decide(plan))));
    assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(f.approvals().length, 1);
    assert.equal(a.read().active, 1);
    assert.equal(a.read().admitted, 1);
    assert.equal(a.read().reservedMicros, 10);
    assert.equal(f.db.pool.spentMicros, 0);
    const admitted = plans.find((p) => p.id !== f.approvals()[0].id)!;
    f.flags.online = false;
    await f.jobs.tick();
    assert.equal(f.jobs.store.read(admitted.id).info.state, "queued");
    const revoked = a.revoke();
    assert.equal(revoked.state, "revoked");
    assert.deepEqual(a.revoke(), revoked);
    assert.equal(f.approvals().length, 0);
    await f.restart();
    f.flags.online = true;
    await f.jobs.tick();
    assert.equal(f.db.pool.spentMicros, 0);
    assert.equal(f.state.creates, 0);
    assert.equal(a.read().active, 0);
    assert.equal(f.issue(limits, a.authorization).read().state, "revoked");
    await assert.rejects(a.call({ kind: "list" }), denied);
  }
});

test("failed storage commit rolls back approval and allowance, retry starts once", async (t) => {
  const f = await fixture(t);
  const a = f.issue();
  const plan = await proposal(a.call(command));
  await a.call(start(plan));
  const save = t.mock.method(f.jobs.store, "save", () => {
    throw Error("injected disk failure");
  });
  await assert.rejects(f.answer(decide(plan)), /injected disk failure/);
  save.mock.restore();
  assert.equal(f.approvals().length, 1);
  assert.equal(a.read().reservedMicros, 0);
  assert.equal(a.read().admitted, 0);
  await f.restart();
  await f.answer(decide(plan));
  assert.equal(f.approvals().length, 0);
  assert.equal(a.read().reservedMicros, 10);
  assert.equal(a.read().admitted, 1);
});

test("approval races with denial, narrowing or expiration cannot authorize a launch", async (t) => {
  for (const change of ["deny", "narrow", "expire", "revoke"]) {
    const f = await fixture(t);
    const a = f.issue();
    const plan = await proposal(a.call(command));
    await a.call(start(plan));
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<number>();
    f.flags.select = () => {
      paused.resolve();
      return resume.promise;
    };
    const pending = f.answer(decide(plan));
    await paused.promise;
    if (change === "deny") await f.answer(decide(plan, false));
    else if (change === "narrow") a.narrow({ maxSeconds: 1 });
    else if (change === "revoke") a.revoke();
    else f.flags.time = defaults.expiresAt;
    resume.resolve(f.state.revision);
    await assert.rejects(pending, denied);
    await f.restart();
    assert.deepEqual(f.approvals(), []);
    if (change === "expire") {
      assert.equal(a.read().state, "expired");
      await assert.rejects(a.call({ kind: "resources" }), denied);
    }
    assert.equal(f.state.creates, 0);
    assert.equal(a.read().admitted, 0);
  }
});

test("explicit automatic policy still checks price, permission, execution time and revocation", async (t) => {
  const f = await fixture(t, {
    metered: "USD",
    runMicros: 0,
    warmMinuteMicros: 0,
    monthlyLimitMicros: 5_000_000,
  });
  const read = f.sprite.provider.inventory.bind(f.sprite.provider);
  t.mock.method(f.sprite.provider, "inventory", () => ({ ...read(), sharedMachine: true }));
  for (const p of [{}, { trustShared: true }, { allowMetered: true }])
    await assert.rejects(f.issue(p).call(command), denied);
  const trusted = { allowMetered: true, trustShared: true };
  const pending = f.issue(trusted);
  const review = await proposal(pending.call(command));
  await pending.call(start(review));
  assert.equal(f.approvals()[0].shared, true);
  assert.equal(f.approvals()[0].billing, "metered");
  assert.equal(f.approvals()[0].monthlyLimitMicros, 5_000_000);
  await f.answer(decide(review, false));
  const auto = f.issue({
    ...trusted,
    automatic: true,
    maxRuns: 1,
    maxSeconds: 20,
    budgetMicros: 0,
    permissions: ["inspect", "run", "background"],
  });
  const plan = await proposal(auto.call({ ...command, background: true }));
  await Promise.all([auto.call(start(plan)), auto.call(start(plan))]);
  assert.deepEqual(f.approvals(), []);
  assert.equal(auto.read().admitted, 1);
  await assert.rejects(auto.call({ ...command, key: "next" }), denied);
  await f.settle(plan.id, "running");
  const job = f.jobs.store.read(plan.id);
  assert.equal(job.info.mode, "background");
  assert.equal(job.info.deadline! - job.info.startedAt!, 20000);
  auto.revoke();
  for (const action of [
    start(plan),
    { kind: "list" },
    { kind: "logs", id: plan.id },
    { kind: "stop", id: plan.id, key: "stop" },
  ])
    await assert.rejects(auto.call(action), denied);
  f.state.socket!.send(Buffer.from([3, 0]));
  await f.settle(plan.id, "succeeded");
  assert.equal(f.state.revision, 4);
  assert.equal(f.state.exec.length, 1);
});

test("a Computer becoming shared after review invalidates the placement without a price change", async (t) => {
  const f = await fixture(t);
  const a = f.issue();
  const plan = await proposal(a.call(command));
  await a.call(start(plan));
  const inventory = f.sprite.provider.inventory.bind(f.sprite.provider);
  t.mock.method(f.sprite.provider, "inventory", () => ({ ...inventory(), sharedMachine: true }));
  await assert.rejects(f.answer(decide(plan)), denied);
  await assert.rejects(a.call({ ...command, key: "second" }), denied);
  assert.equal(a.read().reservedMicros, 0);
  assert.equal(f.state.creates, 0);
});

test("a permission change while stop is queued cannot leave a delayed cancellation", async (t) => {
  const f = await fixture(t);
  const a = f.issue({ automatic: true });
  const plan = await proposal(a.call(command));
  await a.call(start(plan));
  await f.settle(plan.id, "running");
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<undefined>();
  const sync = t.mock.method(f.sprite.provider, "synchronize", () => {
    paused.resolve();
    return resume.promise;
  });
  const tick = f.jobs.tick();
  await paused.promise;
  const seen = Promise.withResolvers<void>();
  const check = f.jobs.store.duplicate.bind(f.jobs.store);
  t.mock.method(f.jobs.store, "duplicate", (...args: Parameters<typeof check>) => {
    seen.resolve();
    return check(...args);
  });
  const stop = a.call({ kind: "stop", id: plan.id, key: "stop" });
  await seen.promise;
  a.narrow({ permissions: ["inspect", "logs", "run"] });
  resume.resolve(undefined);
  await tick;
  sync.mock.restore();
  await assert.rejects(stop, denied);
  await f.jobs.tick();
  assert.equal(f.jobs.store.read(plan.id).stop, undefined);
  assert.deepEqual(f.state.signals, []);
  f.state.socket!.send(Buffer.from([3, 0]));
  await f.settle(plan.id, "succeeded");
});

test("expiry while waiting for a dispatch revision cannot debit the provider", async (t) => {
  const f = await fixture(t);
  const a = f.issue({ automatic: true });
  const plan = await proposal(a.call(command));
  await a.call(start(plan));
  const revision = f.sprite.provider.revision.bind(f.sprite.provider);
  t.mock.method(f.sprite.provider, "revision", async () => {
    f.flags.time = defaults.expiresAt;
    return revision();
  });
  await f.jobs.tick();
  assert.equal(a.read().state, "expired");
  assert.equal(f.state.creates, 0);
  assert.equal(f.db.pool.spentMicros, 0);
  assert.equal(f.jobs.store.read(plan.id).info.state, "failed");
});

test("owner-only methods and closed policy schemas never let Pi issue grants", async (t) => {
  const f = await fixture(t);
  const a = f.issue();
  const { catalog } = await import("../../protocol/api/operations.ts");
  const owner = catalog("person").filter((x) => x.name.startsWith("compute."));
  assert.deepEqual(
    owner.map((x) => x.name).sort(),
    [
      "approvals",
      "attach",
      "attachments",
      "commands",
      "computers",
      "connect",
      "decide",
      "detach",
      "exec",
      "extend",
      "grant",
      "grants",
      "handoff",
      "input",
      "inventory",
      "issue",
      "link",
      "lookup",
      "narrow",
      "output",
      "reconnect",
      "register",
      "resize",
      "revoke",
      "status",
      "stop",
      "unregister",
      "wait",
    ].map((name) => "compute." + name),
  );
  assert.ok(owner.every((x) => x.access === "owner"));
  for (const role of ["agent", "parent"] as const)
    assert.equal(
      catalog(role, true).some((x) => x.name.startsWith("compute.")),
      false,
    );
  for (const bad of [
    { treeAccess: "read" },
    { permissions: ["background"] },
    { permissions: ["control"] },
    { permissions: ["terminal"], treeAccess: "read" },
    { permissions: ["editFiles"], treeAccess: "read" },
    { permissions: ["readFiles"], treeAccess: "none" },
    { permissions: ["editFiles", "readFiles", "inspect"], computers: [] },
    { permissions: ["inspect"], automatic: true },
    { permissions: ["inspect", "inspect"] },
    { permissions: ["admin"] },
    { personal: true },
    { computers: [] },
    { maxSeconds: 0 },
    { maxSeconds: 3601 },
    { maxConcurrent: 0 },
    { budgetMicros: -1 },
    { budgetMicros: Number.MAX_SAFE_INTEGER + 1 },
    { maxRuns: 0 },
    { expiresAt: 0 },
    { caller: "person" },
  ])
    assert.throws(() =>
      f.grants.manage({ ...a.action, policy: { ...a.action.policy, ...bad } as ComputePolicy }, scope),
    );
  assert.throws(() => f.grants.manage(a.action, { ...scope, id: "other" }), denied);
  assert.throws(() => f.grants.manage(a.action, { ...scope, tree: "other" }), denied);
  assert.throws(() => f.issue({ expiresAt: f.flags.time }), denied);
});

test("grant and review pages remain bounded and stable as new work arrives", async (t) => {
  const f = await fixture(t);
  const a = f.issue();
  for (let i = 0; i < 32; i++) f.issue();
  const front = f.grants.manage({ kind: "grants" });
  assert.equal(front.kind, "grants");
  assert.equal(front.grants.length, 32);
  f.issue();
  const last = f.grants.manage({ kind: "grants", before: front.before });
  assert.equal(last.kind, "grants");
  assert.deepEqual(last.grants, [a.read()]);
  assert.equal(last.before, null);
  const pending = async (key: string) => {
    const plan = await proposal(a.call({ ...command, key }));
    await a.call(start(plan));
    return plan.id;
  };
  const first = await pending("first");
  for (let i = 0; i < 6; i++) await pending("" + i);
  const reviews = f.grants.approvals({ kind: "approvals" });
  assert.equal(reviews.kind, "approvals");
  assert.equal(reviews.approvals.length, 6);
  await pending("newest");
  const oldest = f.grants.approvals({ kind: "approvals", before: reviews.before });
  assert.equal(oldest.kind, "approvals");
  assert.deepEqual(
    oldest.approvals.map((r) => r.id),
    [first],
  );
  assert.equal(oldest.before, null);
});

test("a permitted target and requirements are part of the durable request identity", async (t) => {
  const f = await fixture(t);
  const a = f.issue();
  const resources = await a.call({ kind: "resources" });
  assert.equal(resources.kind, "resources");
  const pin = { choice: resources.choices.options[0].id, expected: resources.choices.revision };
  const requirements = { computer, tools: ["bash"], os: "linux", revision: 3 };
  const wanted = { ...command, ...pin, requirements };
  for (const bad of [
    { computer: "hidden" },
    { os: "darwin" },
    { revision: 4 },
    { tools: ["missing"] },
    { tree: "private" },
    { profile: "other" },
  ])
    await assert.rejects(a.call({ ...wanted, requirements: { ...requirements, ...bad } }), denied);
  const first = await proposal(a.call(wanted));
  assert.equal(f.state.creates, 0);
  assert.equal(f.approvals().length, 0);
  assert.equal(first.placement.project, "project");
  assert.equal(first.placement.tree, tree);
  assert.equal(first.placement.computer, computer);
  assert.equal(first.placement.requiresApproval, true);
  await f.restart();
  assert.deepEqual(await a.call(wanted), first);
  await assert.rejects(a.call({ ...wanted, requirements: { computer } }), denied);
  await assert.rejects(a.call({ ...start(first), requirements }), denied);
});

test("Terminal control needs separate approval even for an automatic grant and ends on the owner's first input", async (t) => {
  const f = await fixture(t);
  const a = f.issue({ automatic: true, permissions: [...defaults.permissions, "terminal", "control"] });
  const other = f.issue({ permissions: ["terminal", "control", "inspect"] });
  const action = { kind: "plan", key: "shell", shell: "bash" };
  const p = await proposal(a.call(action));
  const { id } = p;
  assert.deepEqual(await a.call(start(p)), { kind: "waiting", id });
  assert.equal(f.state.creates, 0);
  assert.equal(f.approvals()[0].terminalControl, true);
  assert.equal(f.approvals()[0].command, "/bin/bash");
  await assert.rejects(f.jobs.client(a.id).request(start(p)), denied);
  await assert.rejects(f.answer(decide(p)), denied);
  assert.equal(f.state.creates, 0);
  await f.answer({ ...decide(p), allowControl: true });
  await f.settle(id, "running");
  assert.equal(f.jobs.store.read(id).info.controller, "client:" + a.id);
  const input = { kind: "input", id, key: "typed-once", epoch: 0, text: "hello\n" } as const;
  await assert.rejects(other.call(input), denied);
  await assert.rejects(a.call({ ...input, epoch: 1 }), denied);
  await a.call(input);
  await a.call(input);
  await until(() => f.state.input.length === 1);
  const resize = { kind: "resize", id, key: "size", epoch: 0, columns: 66, rows: 19 };
  await a.call(resize);
  await until(() => f.state.input.length === 2);
  assert.equal(f.jobs.store.read(id).info.columns, 66);
  await f.jobs.person({ ...input, key: "owner", text: "taking over\n" });
  await until(() => f.state.input.length === 3);
  const current = f.jobs.store.read(id).info;
  assert.equal(current.controller, null);
  assert.equal(current.epoch, 1);
  for (const epoch of [0, 1]) {
    await assert.rejects(a.call({ ...input, key: "later", epoch }), denied);
    await assert.rejects(a.call({ ...resize, key: "another", epoch }), denied);
  }
  assert.equal(f.state.input.length, 3);
  f.state.socket!.send(JSON.stringify({ type: "exit", exit_code: 0 }));
  await f.settle(id, "succeeded");
  assert.equal(f.state.publications, 1);
});

test("a Terminal without control cannot write and narrowing withdraws input before delivery", async (t) => {
  for (const control of [false, true]) {
    const f = await fixture(t);
    const a = f.issue({
      permissions: control ? ["terminal", "control", "inspect", "logs"] : ["terminal", "inspect", "logs"],
    });
    const p = await proposal(a.call({ kind: "plan", key: "term", shell: "sh" }));
    await a.call(start(p));
    assert.equal(f.approvals()[0].terminalControl, control);
    await f.answer({ ...decide(p), allowControl: control });
    await f.settle(p.id, "running");
    if (control) a.narrow({ permissions: ["terminal", "inspect", "logs"] });
    await assert.rejects(a.call({ kind: "input", key: "send", epoch: 0, id: p.id, text: "blocked" }), denied);
    await assert.rejects(
      a.call({ kind: "resize", key: "size", epoch: 0, id: p.id, columns: 35, rows: 23 }),
      denied,
    );
    assert.equal(f.state.input.length, 0);
    assert.equal((await a.call({ kind: "logs", id: p.id })).kind, "logs");
    f.state.socket!.send(JSON.stringify({ type: "exit", exit_code: 0 }));
    await f.settle(p.id, "succeeded");
  }
});

test("a pending personal link cannot authenticate before redemption, widen another grant or recover after expiry", async (t) => {
  const f = await fixture(t);
  const pending = { kind: "link", request: "mc-" + "a".repeat(22), name: "Personal" } as const;
  const fingerprint = verifier(token());
  const personal = grant(f.grants.link(pending, fingerprint));
  const scoped = f.issue();
  assert.equal(personal.signInUntil, f.flags.time + 600000);
  assert.throws(() => f.grants.authenticate(fingerprint), denied);
  assert.throws(() => f.grants.authenticate(fingerprint, scoped.id), denied);
  assert.throws(() => f.grants.link(pending, scoped.action.fingerprint), denied);
  assert.throws(
    () => f.grants.manage({ kind: "narrow", id: personal.id, version: 1, policy: defaults }),
    denied,
  );
  assert.throws(() => f.grants.link({ ...pending, name: "Changed" }, fingerprint), denied);
  await f.restart();
  f.flags.time += 600000;
  assert.equal(f.grants.read(personal.id).state, "expired");
  assert.throws(() => f.grants.authenticate(fingerprint, personal.id), denied);
  assert.equal(grant(f.grants.link(pending, fingerprint)).state, "expired");
  assert.equal(scoped.read().state, "active");
  assert.equal(scoped.read().personal, undefined);
});

test("a trusted connection cannot authorize additional per-run spending", async (t) => {
  const f = await fixture(t);
  const fingerprint = verifier(token());
  const pending = grant(
    f.grants.link({ kind: "link", request: "mc-" + "b".repeat(22), name: "Personal" }, fingerprint),
  );
  const live = f.grants.authenticate(fingerprint, pending.id);
  assert.equal(live.signInUntil, undefined);
  assert.equal(live.policy.budgetMicros, 0);
  const input = { ...command, requirements: { computer, revision: f.state.revision } };
  await assert.rejects(f.grants.request(f.jobs, live.id, input), denied);
  assert.equal(f.grants.active(live.id).admitted, 0);
  assert.equal(f.grants.active(live.id).reservedMicros, 0);
});
