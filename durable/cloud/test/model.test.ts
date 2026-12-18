import { test } from "node:test";
import assert from "node:assert/strict";
import { check, passed, simulatedAccount } from "./subscription.ts";
import { stage } from "./runtime.ts";
import { signIn } from "../../scripts/chatgpt-login.ts";
import { pair } from "./client.ts";

test(
  "Pi ChatGPT subscription only, single refresh, restart and revocation across live Threads",
  { timeout: 30_000 },
  async (t) => {
    const { configure, usage, login } = simulatedAccount();
    const p = await stage(t, "../entry.ts", configure);
    const owner = await pair(p);
    assert.equal((await p.post("model/login", {})).status, 400);
    assert.deepEqual(await p.operator("model/status"), {
      configured: false,
      signingIn: false,
      inference: "blocked",
    });
    const api = await owner.connect();
    assert.deepEqual(await api.request("projects/list"), { projects: [] });
    await assert.rejects(api.request("model/login", { confirm: "device-code" }), /Method not found/);
    assert.equal(usage.signIn, 0);
    const a = await owner.create("one"),
      b = await owner.create("two");
    const signedOut = await owner.thread(a);
    signedOut.send({
      kind: "command",
      key: "noauth",
      generation: signedOut.generation,
      turnId: "noauth",
      action: { kind: "submit", prompt: [{ kind: "text", text: "Without a login" }] },
    });
    assert.equal((await signedOut.until("rejected")).reason, "inferenceBlocked");
    assert.equal(usage.requests.length, 0);
    signedOut.close();
    await login(p);
    assert.equal((await p.post("model/begin", { port: 1455 })).status, 409);
    api.close();
    await p.restart();
    assert.deepEqual(await p.operator("model/status"), {
      configured: true,
      signingIn: false,
      inference: "enabled",
      check: passed,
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
      assert.equal(request.max_output_tokens, undefined);
    }
    await p.operator("model/revoke");
    threads[1].send({
      kind: "command",
      generation: threads[1].generation,
      key: "revoked",
      turnId: "revoked",
      action: { kind: "submit", prompt: [{ kind: "text", text: "Access was withdrawn" }] },
    });
    assert.equal((await threads[1].until("rejected")).reason, "inferenceBlocked");
    assert.equal(usage.requests.length, 2);
    assert.deepEqual(usage.rejected, []);
    for (const th of threads) th.close();
  },
);

test("revocation fences a late authorization or renewal", { timeout: 30000 }, async (t) => {
  for (const late of ["login", "renew"]) {
    const { configure, usage, begin } = simulatedAccount();
    const p = await stage(t, "../entry.ts", configure);
    const gate = Promise.withResolvers<void>();
    const { input } = await begin(p);
    if (late === "login") usage.gate = gate.promise;
    else {
      await p.operator("model/complete", input);
      usage.renew = gate.promise;
    }
    const waiting = late === "login" ? p.post("model/complete", input) : p.post("model/check", check);
    await t.waitFor(() => assert.equal(late === "login" ? usage.signIn : usage.refresh, 1), {
      timeout: 5000,
      interval: 10,
    });
    const removed = p.post("model/revoke");
    await new Promise((r) => setTimeout(r, 80));
    gate.resolve();
    await Promise.all([removed, waiting]);
    await p.restart();
    assert.deepEqual(await p.operator("model/status"), {
      configured: false,
      signingIn: false,
      inference: "blocked",
    });
    assert.equal(usage.checks, 0);
    assert.deepEqual(usage.rejected, []);
  }
});

test(
  "promotion changes the next turn only, with two paired clients, queued work and a restart",
  { timeout: 60_000 },
  async (t) => {
    const { configure, usage, login } = simulatedAccount();
    const p = await stage(t, "../entry.ts", configure);
    await login(p);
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
    const { configure, usage, login } = simulatedAccount();
    const p = await stage(t, "../entry.ts", (cfg, dev) => {
      configure(cfg, dev);
      delete cfg.env!.CHATGPT_INFERENCE;
    });
    await login(p, false);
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

test(
  "loopback owner sign-in binds the port, registration and host, never exposing tokens",
  { timeout: 60000 },
  async (t) => {
    const { usage, configure, capture, begin } = simulatedAccount();
    const p = await stage(t, "production", configure);
    const offered = Promise.withResolvers<string>();
    const pending = signIn(p.post, offered.resolve);
    const local = await offered.promise;
    const redirect = await fetch(local, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    const auth = new URL(redirect.headers.get("location")!);
    const input = capture(auth.href);
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    assert.equal(callback.origin, new URL(local).origin);
    assert.equal(auth.searchParams.get("client_id"), "dynamic_agent_client");
    assert.equal(auth.searchParams.get("agent_name_hint"), "Weave");
    assert.ok(!local.includes(input.state));
    callback.searchParams.set("code", input.code);
    callback.searchParams.set("client_id", input.clientId);
    callback.searchParams.set("state", "mismatch");
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set("state", input.state);
    callback.searchParams.append("code", "duplicate");
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set("code", input.code);
    assert.equal(usage.signIn, 0);
    await p.restart();
    const reply = await fetch(callback);
    assert.equal(reply.status, 200);
    assert.doesNotMatch(await reply.text(), /test-auth|weave-test|synthetic|access_token|refresh_token/);
    assert.ok(await pending);
    assert.equal((await p.post("model/complete", input)).status, 409);
    assert.equal((await p.post("model/check", check, "wrong")).status, 404);
    assert.equal((await p.post("model/check", { ...check, prompt: "substitute" })).status, 400);
    const owner = await pair(p);
    const features = async () => {
      const r = await owner.catalog({ kind: "features" });
      assert.equal(r.kind, "features");
      return r.features;
    };
    assert.ok((await features()).includes("inferenceBlocked"));
    assert.equal(usage.checks, 0);
    assert.deepEqual(
      await Promise.all([p.operator("model/check", check), p.operator("model/check", check)]),
      [passed, passed],
    );
    assert.ok(!(await features()).includes("inferenceBlocked"));
    await p.restart();
    assert.deepEqual(await p.operator("model/check", check), passed);
    assert.equal(usage.checks, 1);
    assert.equal(usage.lists, 1);
    assert.deepEqual(await p.operator("model/revoke"), { configured: false, revoked: true });
    assert.equal(usage.revoked, 1);
    const next = await begin(p);
    assert.equal(next.url.searchParams.get("client_id"), input.clientId);
    assert.equal(next.url.searchParams.get("ext_agent_host_id"), auth.searchParams.get("ext_agent_host_id"));
    assert.equal(next.url.searchParams.get("agent_name_hint"), null);
    assert.notEqual(next.input.state, input.state);
    const wrong = await p.operator<{ state: string }>("model/complete", { ...next.input, clientId: "other" });
    assert.equal(wrong.state, "failed");
    assert.equal(usage.signIn, 1);
    usage.subject = "different-account";
    const nextTry = await begin(p);
    assert.deepEqual(
      await p.operator("model/complete", { state: nextTry.input.state, code: nextTry.input.code }),
      { state: "failed", phase: "identity" },
    );
    assert.equal((await p.post("model/check", check)).status, 400);
    assert.deepEqual(usage.rejected, []);
  },
);

test(
  "admission rejects invalid identity, API keys, denied scopes, hidden models and a 403",
  { timeout: 90000 },
  async (t) => {
    const { usage, configure, begin, login } = simulatedAccount();
    const p = await stage(t, "production", configure);
    for (const fault of ["key", "nonce", "audience", "issuer", "expiry", "scope", "api", "exchange"]) {
      usage.fault = fault;
      const { input } = await begin(p);
      const result = await p.operator<{ state: string }>("model/complete", input);
      assert.equal(result.state, "failed", fault);
      assert.doesNotMatch(JSON.stringify(result), /sensitive|synthetic|access_token|refresh_token/);
      assert.equal((await p.post("model/check", check)).status, 400);
    }
    assert.equal(usage.refresh, 0);
    usage.fault = "";
    await login(p, false);
    for (const fault of ["model", "catalog", "response"]) {
      usage.fault = fault;
      const response = await p.operator<{ state: string; status?: number }>("model/check", check);
      assert.equal(response.state, "failed");
      if (fault !== "model") assert.equal(response.status, 403);
      assert.doesNotMatch(JSON.stringify(response), /sensitive|private detail|synthetic/);
      assert.equal(usage.checks, fault === "response" ? 1 : 0);
    }
    await p.restart();
    usage.fault = "";
    assert.deepEqual(await p.operator("model/check", check), {
      state: "failed",
      phase: "response",
      status: 403,
    });
    assert.equal(usage.checks, 1);
    assert.equal((await p.operator<{ inference: string }>("model/status")).inference, "blocked");
    assert.deepEqual(usage.rejected, []);
  },
);

test(
  "one attempt only and no activation for redirected, over-budget, ambiguous or unexpected output",
  { timeout: 60000 },
  async (t) => {
    const { usage, configure, login } = simulatedAccount();
    const p = await stage(t, "production", configure);
    usage.firstExpiry = 3600;
    for (const [index, fault] of ["retry", "too-many", "redirect", "wrong", "long"].entries()) {
      usage.fault = fault;
      usage.probed =
        fault === "wrong" ? "OK" : fault === "long" ? " ".repeat(16384) + "WEAVE_OK" : "WEAVE_OK";
      await login(p, false);
      const report = await p.operator<{ state: string }>("model/check", check);
      assert.equal(report.state, "failed", fault);
      assert.equal((await p.operator<{ inference: string }>("model/status")).inference, "blocked");
      assert.deepEqual(await p.operator("model/check", check), report);
      assert.equal(usage.checks, index + 1);
      await p.operator("model/revoke");
    }
    assert.deepEqual(usage.rejected, []);
  },
);
