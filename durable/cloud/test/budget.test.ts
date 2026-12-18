import { test } from "node:test";
import assert from "node:assert/strict";
import { limits } from "../budget.ts";
import { command, sprites } from "./sprites.ts";
import { control, edit } from "./process.ts";
import { pair } from "./client.ts";

const options = { skip: !process.env.WEAVE_TEST_PANDOFS, timeout: 30000 };

test("the local meter requires two positive, finite and consistent whole-cent limits", () => {
  const parse = (pool?: string, run?: string) =>
    limits({ SPRITES_TEST_POOL_CENTS: pool, SPRITES_TEST_LIMIT_CENTS: run });
  assert.deepEqual(parse("20", "20"), { pool: 20, perRun: 20 });
  assert.deepEqual(parse("100000000", "1"), { pool: 100000000, perRun: 1 });
  for (const n of [undefined, "", "0", "01", "-1", "1.2", "+3", "1e4", "Infinity", "40 ", "100000001"]) {
    assert.equal(parse(n, "1"), undefined);
    assert.equal(parse("100000000", n), undefined);
  }
  assert.equal(parse("3", "4"), undefined);
});

test("missing budget disables compute, file tools still work", options, async (t) => {
  const simulation = await sprites(t, "");
  const { p, state } = simulation;
  const owner = await pair(p);
  assert.equal((await p.post("compute/budget")).ok, false);
  await assert.rejects(() => control(owner).plan(command));
  await edit(simulation, owner, await owner.create("direct"));
  assert.equal(state.calls, 0);
});

test("two approved plans race for the final reservation across devices and restart", options, async (t) => {
  const simulation = await sprites(t, "10");
  const { p, state } = simulation;
  const first = await pair(p);
  const a = control(first);
  const b = control(await pair(p));
  const budget = () => p.operator("compute/budget");
  const expected = {
    units: "simulated-cents",
    invoiceCap: false,
    pool: 10,
    perRun: 10,
    reserved: 0,
    remaining: 10,
  };
  const [left, right] = await Promise.all([a.plan(command, "left"), b.plan(command, "right")]);
  assert.deepEqual(await budget(), expected);
  assert.equal((await p.post("compute/budget", {}, "wrong-key")).ok, false);
  assert.equal(state.calls, 0);
  const attempts = [left, right].map(({ id, approval }) => ({ kind: "start" as const, id, approval }));
  await Promise.all([a.action(attempts[0]), b.action(attempts[1])]);
  const jobs = await Promise.all(attempts.map(({ id }) => b.until(id, (info) => info.state === "failed")));
  assert.equal(jobs.filter((j) => j.exitCode === 7).length, 1);
  assert.equal(jobs.filter((j) => /budget/i.test(j.detail)).length, 1);
  const spent = { ...expected, reserved: 10, remaining: 0 };
  assert.deepEqual(await budget(), spent);
  await p.restart();
  await Promise.all(attempts.map((start) => b.action(start)));
  assert.deepEqual(await budget(), spent);
  await assert.rejects(() => a.plan(command, "no-credit"));
  await edit(simulation, first, await first.create("uncharged"));
  assert.deepEqual(state.commands, [command]);
  assert.deepEqual(state.limits, [10]);
  assert.deepEqual(state.failures, []);
});

test("changing the pool ceiling invalidates unclaimed approvals", options, async (t) => {
  const { p, state, setPool } = await sprites(t);
  const { action, plan } = control(await pair(p));
  const { id, approval } = await plan(command);
  setPool("40");
  await p.restart();
  assert.equal((await p.operator<{ pool: number }>("compute/budget")).pool, 40);
  await assert.rejects(() => action({ kind: "start", id, approval }));
  assert.equal(state.calls, 0);
});

for (const fault of [
  "denied",
  "lost",
  "higher",
  "over",
  "reached",
  "wrongVM",
  "drift",
  "unsupported",
] as const) {
  test("no Sprite start or setup on spend check failure · " + fault, options, async (t) => {
    const { p, state, token, provisioner } = await sprites(t);
    const { action, plan, until } = control(await pair(p));
    state.spendFault = fault;
    const { id, approval } = await plan(command);
    await action({ kind: "start", id, approval });
    const info = await until(id, (i) => i.state === "failed");
    const report = await p.operator<{ reserved: number }>("compute/budget");
    assert.equal(report.reserved, 10);
    assert.deepEqual(state.failures, []);
    assert.equal(state.starts, 0);
    assert.equal(state.installs, 0);
    assert.deepEqual(state.limits, fault === "unsupported" ? [] : [10]);
    assert.deepEqual(state.commands, []);
    for (const key of [token, provisioner]) assert.ok(!JSON.stringify([info, report]).includes(key));
  });
}
