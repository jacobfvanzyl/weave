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
    assert.deepEqual(await p.operator("model/status"), {
      configured: false,
      signingIn: false,
      inference: "enabled",
    });
    const api = await owner.connect();
    assert.deepEqual(await api.request("projects/list"), { projects: [] });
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
    assert.deepEqual(await p.operator("model/status"), {
      configured: true,
      signingIn: false,
      inference: "enabled",
    });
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
  assert.deepEqual(await p.operator("model/status"), {
    configured: false,
    signingIn: false,
    inference: "enabled",
  });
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
  assert.deepEqual(await p.operator("model/status"), {
    configured: false,
    signingIn: false,
    inference: "enabled",
  });
  assert.equal(usage.requests.length, 0);
  assert.deepEqual(usage.rejected, []);
  th.close();
});

test(
  "promotion changes the next turn only, with two paired clients, queued work and a restart",
  { timeout: 20000 },
  async (t) => {
    const { configure, usage } = simulatedAccount();
    const p = await stage(t, "../entry.ts", configure);
    assert.match(await (await p.post("model/login", { confirm: "device-code" })).text(), /"configured":true/);
    const mac = await pair(p);
    const pad = await pair(p);
    const id = await mac.create("work");
    const first = await mac.thread(id);
    const proposal = {
      kind: "turnIntoBot",
      threadId: id,
      key: "promote",
      name: "Scout",
      instructions: "Speak privately in short sentences.",
    } as const;
    usage.reply = () => ({
      call_id: "clarify",
      name: "weave_ask",
      arguments: JSON.stringify({ question: "Continue?" }),
    });
    await first.submit("one", "My original private title");
    const pending = await first.until("state", (s) => !!s.pending);
    await first.submit("two", "Queued work");
    const before = await first.until("state", (s) => s.queued.length === 1);
    const receipt = await pad.catalog(proposal);
    assert.deepEqual(receipt, { kind: "bot", key: "promote", bot: { threadId: id, name: "Scout" } });
    const overview = await mac.catalog({ kind: "overview", before: null });
    assert.equal(overview.kind, "overview");
    assert.equal(overview.threads.length, 1);
    assert.equal(overview.threads[0].bot, "Scout");
    assert.equal(overview.threads[0].decision?.requestId, pending.pending);
    assert.doesNotMatch(JSON.stringify(overview), /private title|short sentences/);
    assert.equal(usage.requests.length, 1);
    first.close();
    await p.restart();
    assert.deepEqual(await mac.catalog(proposal), receipt);
    const tab = await pad.thread(id);
    assert.deepEqual(tab.initial, before);
    usage.reply = () => "Done.";
    tab.send({
      kind: "command",
      generation: tab.generation,
      key: "answer",
      turnId: "one",
      action: { kind: "answer", requestId: pending.pending!, answer: { kind: "text", text: "Yes." } },
    });
    await tab.until("entry", (b) => b.item.kind === "turnEnded" && b.item.turnId === "two");
    assert.equal(usage.requests.length, 3);
    for (const early of usage.requests.slice(0, 2))
      assert.doesNotMatch(JSON.stringify(early), /short sentences/);
    assert.match(JSON.stringify(usage.requests[2]), /short sentences/);
    assert.doesNotMatch(JSON.stringify(tab.log), /short sentences/);
    tab.close();
    await p.restart();
    const next = await mac.thread(id);
    await next.submit("three", "After recovery");
    await next.until("entry", (b) => b.item.kind === "turnEnded" && b.item.turnId === "three");
    assert.equal(JSON.stringify(usage.requests[3]).split("short sentences").length, 2);
    assert.doesNotMatch(JSON.stringify(next.log), /short sentences/);
    assert.doesNotMatch(
      JSON.stringify(await pad.catalog({ kind: "overview", before: null })),
      /private title|short sentences/,
    );
    assert.deepEqual(usage.rejected, []);
    next.close();
  },
);

test(
  "missing inference permission leaves the grant sealed, rejects prompts and never queues them",
  { timeout: 30_000 },
  async (t) => {
    const { configure, usage } = simulatedAccount();
    const p = await stage(t, "../entry.ts", (cfg, dev) => {
      configure(cfg, dev);
      delete cfg.env!.CHATGPT_INFERENCE;
    });
    await (await p.post("model/login", { confirm: "device-code" })).text();
    assert.deepEqual(await p.operator("model/status"), {
      configured: true,
      signingIn: false,
      inference: "blocked",
    });
    const owner = await pair(p);
    const id = await owner.create("paused");
    const thread = await owner.thread(id);
    thread.send({
      kind: "command",
      generation: thread.generation,
      key: "paused",
      turnId: "paused",
      action: { kind: "submit", prompt: [{ kind: "text", text: "private prompt" }] },
    });
    assert.deepEqual(await thread.until("rejected"), {
      kind: "rejected",
      key: "paused",
      reason: "inferenceBlocked",
    });
    thread.close();
    await p.restart();
    const back = await owner.thread(id);
    assert.doesNotMatch(JSON.stringify(back.log), /private prompt/);
    assert.equal(usage.refresh, 0);
    assert.equal(usage.requests.length, 0);
    assert.deepEqual(usage.rejected, []);
    back.close();
  },
);
