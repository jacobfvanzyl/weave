import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { simulate } from "./cloudflare-simulation.mjs";
import { managed } from "./cloudflare-pilot.ts";

test("pilot restricts credentials, instance ownership, receipts and cold starts", async (t) => {
  const send = await simulate(t);
  const a = "/a/" + randomUUID() + "/",
    b = "/b/" + randomUUID() + "/",
    other = "/a/" + randomUUID() + "/";
  const id = randomUUID();
  assert.throws(() => managed("https://weave.example.workers.dev", "0".repeat(64)));
  assert.equal((await send(a + "start", undefined, "no")).status, 404);
  assert.equal((await send(a + "exec")).status, 404);
  assert.equal((await send("/c/" + randomUUID() + "/start")).status, 404);
  assert.deepEqual(await (await send(a + "status")).json(), { running: false });
  for (const p of [a, b]) assert.equal((await send(p + "start")).status, 200);
  assert.equal((await send(other + "stop")).status, 409);
  const sources = [["canonical.ts", "export const n: number = 1;"]];
  const digest = createHash("sha256").update(JSON.stringify(sources)).digest("hex");
  const body = JSON.stringify({ sources, digest, notes: "first" });
  const result = await send(a + "cold/" + id, body);
  assert.equal(result.status, 200);
  const receipt = (await result.json()) as { code: number; value: string };
  assert.equal(receipt.code, 0);
  assert.equal(receipt.value, "ok\n");
  assert.equal((await send(a + "cold/" + id, body)).status, 409);
  assert.equal((await send(a + "cold/" + randomUUID(), body)).status, 409);
  assert.deepEqual(await (await send(a + "lookup/" + id)).json(), receipt);
  assert.equal((await send(b + "lookup/" + id)).status, 404);
  const invalid = JSON.stringify({ sources, digest: "0".repeat(64), notes: "first" });
  assert.equal((await send(b + "cold/" + id, invalid)).status, 422);
  assert.equal((await send(b + "cold/" + id, body)).status, 409);
  assert.equal((await send(a + "stop")).status, 200);
  assert.equal((await send(a + "start")).status, 409);
  assert.equal((await send(other + "start")).status, 200);
  assert.equal((await send(a + "stop")).status, 409);
  for (const p of [other, b]) {
    assert.deepEqual(await (await send(p + "stop")).json(), { running: false });
    assert.deepEqual(await (await send(p + "status")).json(), { running: false });
  }
});
