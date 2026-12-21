import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ComputerPool } from "../../compute/engine/pool.ts";
import { controller, fixture, operation } from "./pool.ts";
import { request, until } from "./local-sprites.ts";

const { computer } = request;

async function retained(t: TestContext) {
  const a = await fixture(t);
  a.price.runMicros = 5;
  a.price.warmMinuteMicros = 2;
  a.flags.warmMs = 60000;
  a.flags.maxCostMicros = 7;
  const c = controller(t, [a.offer], 12, 60000);
  const service = c.pool.service("first", a.policy);
  const op = operation(service);
  assert.equal((await service.start(op))?.state, "retry");
  assert.equal(c.pool.spentMicros, 7);
  await a.exit(service, op);
  assert.equal((await service.publish!(op))?.state, "succeeded");
  assert.equal(c.pool.status(computer).retained, 1);
  assert.equal(c.pool.status(computer).running, 0);
  assert.equal(a.state.deletes, 0);
  return { a, c, op };
}

test("a paid idle period survives restart and replay cannot renew it, even after a lost delete reply", async (t) => {
  const { a, c, op } = await retained(t);
  c.advance(59000);
  await a.restart();
  await c.restart();
  const service = c.pool.service("first", a.policy);
  assert.equal((await service.publish!(op))?.state, "succeeded");
  await c.pool.sweep();
  assert.equal(a.state.deletes, 0);
  a.state.loseDelete = true;
  c.advance(1000);
  await c.pool.sweep();
  assert.equal(c.pool.status(computer).releasing, 1);
  assert.equal(a.state.deletes, 1);
  await a.restart();
  c.advance(1000);
  await c.restart();
  await until(() => c.pool.status(computer).releasing === 0);
  assert.equal(a.offer.provider.inventory().resident, false);
  assert.equal(c.pool.status(computer).retained, 0);
  assert.equal(c.pool.spentMicros, 7);
  assert.equal(a.state.deletes, 1);
  assert.equal(a.state.exec.length, 1);
  assert.equal(a.state.publications, 1);
});

for (const when of ["running", "unpublished"])
  test("idle release protects another Thread while " + when, async (t) => {
    const { a, c } = await retained(t);
    a.flags.revision = a.state.revision;
    a.flags.warmMs = 0;
    const next = c.pool.service("next", a.policy);
    const op = operation(next);
    assert.match(next.describe(op), /Reuse a ready Computer/);
    assert.equal((await next.start(op))?.state, "retry");
    assert.equal(a.state.creates, 1);
    assert.equal(a.state.exec.length, 2);
    assert.equal(c.pool.spentMicros, 12);
    if (when === "unpublished") {
      await a.exit(next, op);
      a.state.conflict = true;
      assert.equal((await next.publish!(op))?.state, "unknown");
      c.advance(61000);
      await c.pool.sweep();
    } else {
      await c.pool.sweep(computer);
      await a.exit(next, op);
    }
    assert.equal(c.pool.status(computer).retained, 0);
    assert.equal(c.pool.status(computer).running, 1);
    assert.equal(a.state.deletes, 0);
    a.state.conflict = false;
    a.flags.active = false;
    await a.restart();
    await c.restart();
    const recovery = c.pool.service("next", a.policy);
    assert.equal(await recovery.authorized(op), false);
    assert.equal((await recovery.reconcile!(op))?.state, "publish");
    assert.equal((await recovery.publish!(op))?.revision, 5);
    assert.equal(c.pool.status(computer).running, 0);
    assert.equal(a.state.deletes, 1);
    assert.equal(a.state.exec.length, 2);
  });

test("an independent lease blocks release and placement until its owner detaches", async (t) => {
  const { a, c } = await retained(t);
  const provider = a.offer.provider;
  a.flags.revision = a.state.revision;
  a.flags.warmMs = 0;
  const lease = await provider.acquire({ ...request, revision: a.state.revision });
  await provider.prepare(lease);
  await provider.attach(lease);
  const next = c.pool.service("next", a.policy);
  const op = operation(next);
  assert.match(next.describe(op), /busy Computer/);
  assert.equal((await next.start(op))?.state, "retry");
  await c.pool.sweep(computer);
  assert.equal(a.state.deletes, 0);
  assert.equal(c.pool.spentMicros, 7);
  await provider.detach(lease);
  await provider.release(lease);
  assert.equal(a.state.deletes, 1);
  assert.equal((await next.reconcile!(op))?.state, "retry");
  await a.exit(next, op);
  assert.equal((await next.publish!(op))?.state, "succeeded");
  assert.equal(a.state.creates, 2);
  assert.equal(a.state.deletes, 2);
});

test("cleanup runs on a real timer without another command or a live Thread", async (t) => {
  const a = await fixture(t);
  const db = new DatabaseSync(":memory:");
  const pool = new ComputerPool({ db, computers: [a.offer], maxWarmMs: 100 });
  t.after(async () => {
    await pool.close();
    db.close();
  });
  a.flags.warmMs = 50;
  const service = pool.service("first", a.policy);
  const op = operation(service);
  await service.start(op);
  await a.exit(service, op);
  await service.publish!(op);
  await until(() => a.state.deletes === 1 && pool.status(computer).releasing === 0);
  assert.equal(pool.status(computer).retained, 0);
});

test("failed preparation and a lost cleanup reply recover without launching or extending retention", async (t) => {
  const a = await fixture(t);
  const c = controller(t, [a.offer], 10, 60000);
  a.flags.warmMs = 60000;
  a.flags.maxCostMicros = 10;
  a.price.runMicros = 10;
  a.state.setup = "failed";
  a.state.loseDelete = true;
  const service = c.pool.service("caller", a.policy);
  const op = operation(service);
  assert.equal((await service.start(op))?.state, "retry");
  await a.restart();
  await c.restart();
  const recovery = c.pool.service("caller", a.policy);
  assert.equal((await recovery.reconcile!(op))?.state, "failed");
  assert.equal((await recovery.start(op))?.state, "failed");
  assert.equal(c.pool.spentMicros, 10);
  assert.equal(a.state.creates, 1);
  assert.equal(a.state.exec.length, 0);
  assert.equal(a.state.deletes, 1);
  assert.equal(c.pool.status(computer).running, 0);
  assert.equal(c.pool.status(computer).retained, 0);
});

test("a missing launch acknowledgement keeps the only copy fenced, even on restart", async (t) => {
  const a = await fixture(t);
  const c = controller(t, [a.offer]);
  a.state.loseHandshake = true;
  const service = c.pool.service("caller", a.policy);
  const op = operation(service);
  assert.equal((await service.start(op))?.state, "unknown");
  await a.restart();
  await c.restart();
  const recovery = c.pool.service("caller", a.policy);
  assert.equal((await recovery.start(op))?.state, "unknown");
  await c.pool.sweep(computer);
  assert.equal((await recovery.start(operation(recovery, "other")))?.state, "retry");
  assert.equal(a.state.exec.length, 1);
  assert.equal(a.state.deletes, 0);
});

test("a stalled delete cannot delay another deadline or start a second release", async (t) => {
  const a = await fixture(t),
    b = await fixture(t, "other");
  const c = controller(t, [a.offer, b.offer], 0, 60000);
  for (const [computer, f] of [
    ["linux", a],
    ["other", b],
  ] as const) {
    const service = c.pool.service(computer, {
      ...f.policy,
      resolve: (r) => ({ ...f.policy.resolve(r)!, override: computer, warmMs: 60000 }),
    });
    const op = operation(service);
    await service.start(op);
    await f.exit(service, op);
    await service.publish!(op);
  }
  const stalled = Promise.withResolvers<void>();
  const release = a.offer.provider.release.bind(a.offer.provider);
  let calls = 0;
  a.offer.provider.release = async (lease) => {
    calls++;
    await stalled.promise;
    await release(lease);
  };
  const first = c.pool.sweep("linux");
  try {
    c.advance(60000);
    const second = c.pool.sweep();
    await until(() => b.state.deletes === 1);
    assert.equal(calls, 1);
    assert.equal(a.state.deletes, 0);
    stalled.resolve();
    await second;
  } finally {
    stalled.resolve();
    await first;
  }
  assert.equal(a.state.deletes, 1);
});

test("a controller closing during a revision check leaves the approved queue recoverable", async (t) => {
  const a = await fixture(t);
  const c = controller(t, [a.offer]);
  const waiting = Promise.withResolvers<number>();
  a.offer.provider.revision = () => waiting.promise;
  const service = c.pool.service("caller", a.policy);
  const op = operation(service);
  const start = service.start(op);
  const close = c.pool.close();
  waiting.resolve(a.state.revision);
  await close;
  assert.equal((await start)?.state, "retry");
  assert.equal(a.state.creates, 0);
  await c.restart();
  const next = c.pool.service("caller", a.policy);
  assert.equal((await next.reconcile!(op))?.state, "retry");
  await a.exit(next, op);
  assert.equal((await next.publish!(op))?.state, "succeeded");
  assert.equal(a.state.exec.length, 1);
});

test("missing provider evidence is unknown and recovery waits for the original receipt", async (t) => {
  const a = await fixture(t);
  const c = controller(t, [a.offer]);
  const service = c.pool.service("caller", a.policy);
  const op = operation(service);
  await service.start(op);
  const receipt = a.offer.provider.reservation.bind(a.offer.provider);
  a.offer.provider.reservation = () => undefined;
  assert.equal((await service.reconcile!(op))?.state, "unknown");
  assert.equal((await service.start(op))?.state, "unknown");
  assert.equal(a.state.deletes, 0);
  a.offer.provider.reservation = receipt;
  await a.exit(service, op);
  assert.equal((await service.publish!(op))?.state, "succeeded");
  assert.equal(a.state.exec.length, 1);
});
