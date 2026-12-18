import { test } from "node:test";
import assert from "node:assert/strict";
import { simulatedAccount } from "./subscription.ts";
import { stage } from "./runtime.ts";
import { pair } from "./client.ts";

test(
  "dedicated Pi device login, single refresh, restart and revocation across live Threads",
  { timeout: 30_000 },
  async (t) => {
    const { configure, usage } = simulatedAccount();
    const p = await stage(t, "../entry.ts", configure);
    const owner = await pair(p);
    assert.equal((await p.post("model/login", {})).status, 400);
    assert.deepEqual(await p.operator("model/status"), { configured: false, signingIn: false });
    const api = await owner.connect();
    await assert.rejects(api.request("model/login", { confirm: "device-code" }), /Method not found/);
    assert.equal(usage.signIn, 0);
    const a = await owner.create("one"),
      b = await owner.create("two");
    const signedOut = await owner.thread(a);
    await signedOut.submit("noauth", "Without a login");
    await signedOut.until("entry", (e) => e.item.kind === "turnEnded");
    assert.equal(usage.requests.length, 0);
    signedOut.close();
    const login = await p.post("model/login", { confirm: "device-code" });
    assert.equal(login.status, 200);
    const text = await login.text();
    assert.deepEqual(
      text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [{ url: "https://auth.openai.com/codex/device", code: "TEST-1234" }, { configured: true }],
    );
    assert.equal((await p.post("model/login", { confirm: "device-code" })).status, 409);
    api.close();
    await p.restart();
    assert.deepEqual(await p.operator("model/status"), { configured: true, signingIn: false });
    const threads = await Promise.all([owner.thread(a), owner.thread(b)]);
    await Promise.all(
      threads.map(async (thread, i) => {
        await thread.submit("prompt" + i, "Synthetic request " + i);
        await thread.until("entry", (e) => e.item.kind === "turnEnded");
      }),
    );
    assert.deepEqual(usage.rejected, []);
    assert.equal(usage.refresh, 1);
    assert.equal(usage.requests.length, 2);
    for (const log of threads.map((th) => JSON.stringify(th.log))) {
      assert.match(log, /From the pilot/);
      assert.doesNotMatch(log, /synthetic-refresh|synthetic\.|TEST-1234|auth.openai|synthetic-account/);
    }
    for (const request of usage.requests) {
      assert.equal(request.model, "gpt-6.3-astra");
      assert.equal(request.max_output_tokens, 4096);
    }
    await p.operator("model/revoke");
    await threads[1].submit("revoked", "Access was withdrawn");
    await threads[1].until("entry", (e) => e.item.kind === "turnEnded");
    assert.equal(usage.requests.length, 2);
    assert.deepEqual(usage.rejected, []);
    for (const th of threads) th.close();
  },
);

test("revocation wins when a device login or refresh completes late", { timeout: 20_000 }, async (t) => {
  const { configure, usage } = simulatedAccount();
  const p = await stage(t, "../entry.ts", configure);
  const gate = Promise.withResolvers<void>();
  usage.gate = gate.promise;
  const waiting = await p.post("model/login", { confirm: "device-code" });
  const reader = waiting.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /TEST-1234/);
  await p.operator("model/revoke");
  gate.resolve();
  while (!(await reader.read()).done) {
    /* drain the aborted attempt */
  }
  assert.deepEqual(await p.operator("model/status"), { configured: false, signingIn: false });
  const again = await p.post("model/login", { confirm: "device-code" });
  assert.match(await again.text(), /"configured":true/);
  const owner = await pair(p);
  const th = await owner.thread(await owner.create());
  const refresh = Promise.withResolvers<void>();
  usage.renew = refresh.promise;
  try {
    await th.submit("late", "Synthetic");
    await t.waitFor(() => assert.equal(usage.refresh, 1), { timeout: 3000, interval: 10 });
    await p.operator("model/revoke");
  } finally {
    refresh.resolve();
  }
  await th.until("entry", (e) => e.item.kind === "turnEnded");
  assert.deepEqual(await p.operator("model/status"), { configured: false, signingIn: false });
  assert.equal(usage.requests.length, 0);
  assert.deepEqual(usage.rejected, []);
  th.close();
});
