import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { Devices } from "../devices.ts";
import { generateKeyPairSync } from "node:crypto";

test("an unused offer is a digest and expiry is enforced even before the alarm", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const d = new Devices(
    (q, ...vals) => db.prepare(q).all(...vals),
    (f) => f(),
  );
  const { code, expiresAt } = await d.offer("ws://127.0.0.1");
  const publicKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
    format: "jwk",
  });
  assert.equal(expiresAt, Date.now() + 300_000);
  assert.equal(d.deadline(), expiresAt);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM offers").all()).includes(code));
  t.mock.timers.setTime(expiresAt);
  await assert.rejects(d.pair({ method: "pair", code, device: { name: "Test", publicKey } }), /refused/);
  d.expire();
  assert.equal(d.deadline(), Infinity);
  assert.deepEqual(
    d.list(() => 0),
    [],
  );
});
