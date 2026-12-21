import { test } from "node:test";
import assert from "node:assert/strict";
import { controller, fixture, operation, selection } from "./pool.ts";
import { request } from "./local-sprites.ts";
import { TransferPending } from "../../compute/engine/receipts.ts";

const { computer } = request;

for (const outcome of ["finish", "cancel", "revoke", "stale", "stalled", "uncertain"] as const)
  test("checkout checkpoint and restart · " + outcome, async (t) => {
    const a = await fixture(t);
    a.price.runMicros = a.flags.maxCostMicros = 3;
    const c = controller(t, [a.offer], 3);
    const service = () => c.pool.service("caller", a.policy);
    const op = operation(service());
    function pause(remaining: number) {
      Object.defineProperty(a.offer.provider, "materialize", {
        value: async () => {
          throw new TransferPending(remaining);
        },
      });
    }
    pause(8);
    assert.equal((await service().start!(op))?.state, "retry");
    const key = c.pool.process("caller", op)!.key;
    const first = a.offer.provider.reservation(key)!;
    assert.equal(first.state, "installing");
    assert.equal(a.state.exec.length, 0);
    await a.restart();
    await c.restart();
    if (outcome === "stalled") pause(8);
    if (outcome === "revoke") a.flags.active = false;
    if (outcome === "stale") a.state.revision++;
    if (outcome === "uncertain") a.state.loseHandshake = true;
    const result = await service().reconcile!(op, outcome === "cancel" ? AbortSignal.abort() : undefined);
    const proof = a.offer.provider.reservation(key)!;
    assert.deepEqual(proof.lease, first.lease);
    assert.equal(c.pool.spentMicros, 3);
    assert.equal(a.state.creates, 1);
    if (outcome === "finish") {
      assert.equal(result?.state, "retry");
      assert.equal(proof.confirmed, true);
      await a.exit(service(), op);
      assert.equal((await service().publish!(op))?.state, "succeeded");
    } else if (outcome === "uncertain") {
      assert.equal(result?.state, "unknown");
      a.state.loseHandshake = false;
      await a.restart();
      await c.restart();
      assert.equal((await service().reconcile!(op))?.state, "unknown");
    } else {
      assert.equal(result?.state, outcome === "cancel" ? "cancelled" : "failed");
      assert.equal(proof.state, "released");
    }
    assert.equal(a.state.exec.length, outcome === "finish" || outcome === "uncertain" ? 1 : 0);
  });

test("an explicit Computer stays pinned offline and cannot override the grant or Environment", async (t) => {
  const a = await fixture(t);
  const b = await fixture(t, "other");
  const c = controller(t, [a.offer, b.offer], 100);
  b.flags.online = false;
  const service = c.pool.service("caller", a.policy);
  const pin = { ...selection, computer: "other", environmentVersion: request.environment.version };
  assert.equal(service.resolve(selection)?.placement?.computer, computer);
  const target = service.resolve(pin);
  assert.equal(target?.placement?.computer, "other");
  assert.equal(target?.decision?.availability, "offline");
  assert.equal(service.resolve({ ...pin, environmentVersion: "changed" }), null);
  for (const limit of [{ override: computer }, { computers: [computer] }]) {
    const restricted = c.pool.service("caller", {
      ...a.policy,
      resolve: (r) => ({ ...a.policy.resolve(r)!, ...limit }),
    });
    assert.equal(restricted.resolve(pin), null);
  }
  assert.equal(c.pool.status(computer).queued, 0);
  assert.equal(c.pool.status("other").queued, 0);
});

test("approval explains placement without acquiring, paying, or accepting substituted inputs", async (t) => {
  const a = await fixture(t);
  const b = await fixture(t, "other");
  const c = controller(t, [b.offer, a.offer], 100, 90000);
  a.price.runMicros = 8;
  a.price.warmMinuteMicros = 3;
  a.flags.maxCostMicros = 14;
  a.flags.warmMs = 61000;
  const service = c.pool.service("caller", {
    ...a.policy,
    resolve: (r) => ({ ...a.policy.resolve(r)!, override: computer }),
  });
  const op = operation(service);
  const text = service.describe(op);
  for (const part of [
    "explicit selection",
    "Computer linux",
    "Start a new Computer",
    "amd64",
    "bash",
    "small",
    "private",
    "a/my dir at revision 3",
    request.environment.version,
    "61 s",
    "0.000014",
    "printf pool",
  ])
    assert.ok(text.includes(part), text);
  assert.ok(!text.includes("original"));
  assert.equal(await service.authorized(op), true);
  assert.equal(await service.authorized({ ...op, key: "new-call" }), false);
  for (const target of [
    { ...op.target, home: "b" },
    { ...op.target, tree: "b" },
    { ...op.target, revision: 4 },
    { ...op.target, directory: "elsewhere" },
    { ...op.target, placement: { ...op.target.placement!, computer: "other" } },
    { ...op.target, decision: { ...op.target.decision!, costMicros: 0 } },
  ])
    assert.equal(await service.authorized({ ...op, target }), false);
  assert.equal(await service.authorized({ ...op, args: { command: "different" } }), false);
  assert.equal(await c.pool.service("other", a.policy).authorized(op), false);
  assert.equal((await service.reconcile!(op))?.state, "unknown");
  assert.equal(service.resolve({ ...selection, directory: "../a" }), null);
  assert.equal(service.resolve({ ...selection, environment: "other" }), null);
  assert.equal(service.resolve({ ...selection, minimumRevision: 4 }), null);
  assert.equal(service.resolve({ ...selection, name: "weave_read" }), null);
  assert.equal(service.resolve({ ...selection, name: "mcp_sample" }), null);
  a.price.runMicros++;
  assert.equal((await service.start(op))?.state, "failed");
  assert.equal(c.pool.spentMicros, 0);
  assert.equal(a.state.creates + b.state.creates, 0);
  assert.equal(c.pool.status(computer).queued, 0);
});

test("FIFO persists across restarts, does not block other Computers, and never runs against a newer tree", async (t) => {
  const a = await fixture(t),
    b = await fixture(t, "other");
  a.flags.online = false;
  const c = controller(t, [a.offer, b.offer]);
  const service = (id: string) =>
    c.pool.service(id, { ...a.policy, resolve: (r) => ({ ...a.policy.resolve(r)!, override: computer }) });
  const one = operation(service("alice")),
    two = operation(service("bob"));
  assert.match(service("alice").describe(one), /come online/);
  assert.equal((await service("alice").start(one))?.state, "retry");
  assert.equal((await service("bob").start(two))?.state, "retry");
  assert.equal(c.pool.status(computer).queued, 2);
  assert.ok(!JSON.stringify(c.db.prepare("SELECT * FROM compute_queue").all()).includes("printf pool"));
  const free = c.pool.service("third", b.policy);
  const other = operation(free);
  assert.equal(other.target.placement?.computer, "other");
  assert.equal((await free.start(other))?.state, "retry");
  await b.exit(free, other);
  assert.equal((await free.publish!(other))?.revision, 4);
  assert.equal(b.state.deletes, 1);
  await a.restart();
  await c.restart();
  a.flags.online = true;
  assert.equal((await service("bob").reconcile!(two))?.state, "retry");
  assert.equal(a.state.creates, 0);
  const first = service("alice");
  assert.equal((await first.reconcile!(one))?.state, "retry");
  assert.equal(a.state.exec.length, 1);
  assert.equal((await first.start(one))?.state, "retry");
  assert.equal((await first.start({ ...one, args: { command: "different" } }))?.state, "unknown");
  assert.equal((await service("bob").reconcile!(two))?.state, "retry");
  await a.exit(first, one, 7);
  const out = await first.publish!(one);
  assert.equal(out?.state, "failed");
  assert.equal(out?.revision, 4);
  assert.equal(a.state.deletes, 1);
  assert.match((await service("bob").reconcile!(two))?.text ?? "", /Working Tree changed/);
  assert.equal(a.state.exec.length, 1);
  assert.equal(a.state.creates, 1);
  assert.equal(c.pool.status(computer).queued, 0);
});

test("cancel, expiry, revocation and provider replacement withdraw queued work without a debit", async (t) => {
  const a = await fixture(t);
  const offers = [a.offer];
  const c = controller(t, offers, 6);
  a.price.runMicros = a.flags.maxCostMicros = 6;
  a.state.revision = 2;
  let service = c.pool.service("caller", a.policy);
  for (const change of ["cancel", "expire", "revoke", "replace"]) {
    const op = operation(service, change);
    assert.equal((await service.start(op))?.state, "retry");
    const signal = new AbortController();
    if (change === "cancel") signal.abort();
    if (change === "expire") {
      c.advance(60001);
      await c.pool.sweep();
    }
    if (change === "revoke") a.flags.active = false;
    if (change === "replace") {
      offers[0] = (await fixture(t)).offer;
      await c.restart();
      service = c.pool.service("caller", a.policy);
      assert.equal(await service.authorized(op), false);
    }
    assert.equal(
      (await service.reconcile!(op, signal.signal))?.state,
      change === "cancel" ? "cancelled" : "failed",
    );
    a.flags.active = true;
    assert.equal(c.pool.status(computer).queued, 0);
    assert.equal(c.pool.spentMicros, 0);
  }
  assert.equal(a.state.creates, 0);
  assert.equal(offers[0].provider.inventory().resident, false);
});

test("two concurrent approvals cannot overspend or debit a duplicate, even on different Computers", async (t) => {
  const a = await fixture(t),
    b = await fixture(t, "other");
  const c = controller(t, [a.offer, b.offer], 7);
  a.price.runMicros = b.price.runMicros = a.flags.maxCostMicros = 7;
  const one = c.pool.service("one", {
    ...a.policy,
    resolve: (r) => ({ ...a.policy.resolve(r)!, override: computer }),
  });
  const two = c.pool.service("two", {
    ...a.policy,
    resolve: (r) => ({ ...a.policy.resolve(r)!, override: "other" }),
  });
  const left = operation(one),
    right = operation(two);
  const results = await Promise.all([one.start(left), two.start(right), one.start(left)]);
  assert.equal(results.filter((r) => r?.state === "failed").length, 1);
  assert.equal(c.pool.spentMicros, 7);
  assert.equal(a.state.exec.length + b.state.exec.length, 1);
  const [winner, service, op] = a.state.exec.length ? ([a, one, left] as const) : ([b, two, right] as const);
  await winner.exit(service, op);
  assert.equal((await service.publish!(op))?.state, "succeeded");
  await c.restart();
  assert.equal(c.pool.spentMicros, 7);
  assert.equal(c.pool.service("again", a.policy).resolve(selection), null);
});

test("a lagging replica waits without charge and only a still-approved quote proceeds", async (t) => {
  const a = await fixture(t);
  const c = controller(t, [a.offer], 10);
  a.price.runMicros = 4;
  a.flags.maxCostMicros = 10;
  a.state.revision = 2;
  const service = c.pool.service("caller", a.policy);
  const first = operation(service);
  assert.equal((await service.start(first))?.state, "retry");
  a.price.runMicros = 5;
  assert.equal((await service.reconcile!(first))?.state, "failed");
  const second = operation(service, "two");
  assert.equal((await service.start(second))?.state, "retry");
  assert.equal(c.pool.spentMicros, 0);
  assert.equal(a.state.creates, 0);
  a.state.revision = 3;
  assert.equal((await service.reconcile!(second))?.state, "retry");
  assert.equal(c.pool.spentMicros, 5);
  await a.exit(service, second);
  assert.equal((await service.publish!(second))?.state, "succeeded");
  assert.equal(a.state.exec.length, 1);
});
