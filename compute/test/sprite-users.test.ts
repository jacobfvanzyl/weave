import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "./support.ts";
import { SpriteUsers } from "../engine/sprites/users.ts";
import type { AssignedMachine } from "../engine/sprites/assigned.ts";

const machine: AssignedMachine = {
  name: "assigned",
  id: "original",
  label: "test",
  reusable: true,
  spendCents: 500,
};

test("overlap survives eviction and a lost final stop fences other starts", async (t) => {
  const db = sandbox(t).db("claims");
  let warm = false,
    starts = 0,
    stops = 0;
  const api = {
    async assignedCold() {
      assert.equal(warm, false);
    },
    async ready() {
      if (!warm) starts++;
      warm = true;
    },
    async cold() {
      if (!warm) return;
      warm = false;
      if (++stops === 1) throw Error("lost reply");
    },
  };
  let users = new SpriteUsers(db, api, machine);
  await Promise.all([users.enter("run"), users.enter("upload"), users.enter("return")]);
  assert.throws(() => new SpriteUsers(db, api, { ...machine, id: "other" }), /Another machine/);
  users = new SpriteUsers(db, api, machine);
  await Promise.all([users.leave("upload"), users.leave("run"), users.leave("run")]);
  assert.equal(stops, 0);
  await assert.rejects(users.leave("return"), /lost reply/);
  users = new SpriteUsers(db, api, machine);
  await assert.rejects(users.enter("new"), /Stop pending/);
  assert.equal(users.busy(), true);
  await Promise.all([users.leave("return"), users.enter("new"), users.leave("return")]);
  assert.ok(warm);
  assert.equal(starts, 2);
  assert.equal(stops, 1);
  await users.leave("new");
  assert.equal(stops, 2);
  assert.equal(users.busy(), false);
});

test("an arriving user waits for the final stop, even across an ambiguous wake", async (t) => {
  const db = sandbox(t).db("race");
  const stopping = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let attempts = 0;
  const users = new SpriteUsers(
    db,
    {
      async assignedCold() {},
      async cold() {
        stopping.resolve();
        await stopped.promise;
      },
      async ready() {
        if (++attempts === 1) throw Error("wake unconfirmed");
      },
    },
    machine,
  );
  await assert.rejects(users.enter("first"), /wake unconfirmed/);
  assert.ok(users.busy());
  const release = users.leave("first");
  await stopping.promise;
  const wake = users.enter("second");
  await new Promise((r) => setImmediate(r));
  assert.equal(attempts, 1);
  stopped.resolve();
  await Promise.all([release, wake]);
  assert.equal(attempts, 2);
  assert.ok(users.busy());
  await users.leave("second");
  assert.equal(users.busy(), false);
});
