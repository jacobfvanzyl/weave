import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { account } from "../agent/account.ts";
import { options, budget } from "../agent/settings.ts";
import { configure } from "../native/model.ts";
import { grant, fixtures } from "../native/fixture.ts";
import { open } from "./native-client.ts";
import { simulatedAccount } from "../cloud/test/subscription.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-plan-"));
  const a = account(dir);
  const { configure: install, usage, capture } = simulatedAccount();
  // Drive the same synthetic endpoints as workerd through Node fetch.
  const outbound = {} as Parameters<typeof install>[1];
  install({ env: {}, exports: {} } as Parameters<typeof install>[0], outbound);
  const mock = outbound.outboundService as unknown as { handler(r: Request): Promise<Response> };
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.ok(["https://auth.openai.com", "https://api.openai.com"].includes(new URL(request.url).origin));
    const r = await mock.handler(request);
    return new Response(r.body, { status: r.status, headers: r.headers });
  });
  t.after(async () => {
    await a.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = () =>
    a.login(async (local) => {
      const response = await real(local, { redirect: "manual" });
      const url = response.headers.get("location")!;
      const { state, code, clientId } = capture(url);
      const cb = new URL(new URL(url).searchParams.get("redirect_uri")!);
      cb.search = new URLSearchParams({ state, code, client_id: clientId }).toString();
      await real(cb);
    });
  return { a, dir, usage, login };
}

test("a local installation verifies its own plan once and offers only supported efforts", async (t) => {
  const { a, dir, usage, login } = setup(t);
  const config = options.parse({ effort: "high" });
  const model = a.grant(config);
  assert.throws(() => options.parse({ effort: "persistent" }));
  assert.throws(() => options.parse({ requests: 24 }));
  assert.throws(() => options.parse({ output: 4096 }));
  assert.throws(() => configure(model, "worker"));
  assert.throws(() => configure({ ...model, apiKey: "sk-test" }, "local"));
  assert.equal(statSync(join(dir, "plan.sqlite")).mode & 0o077, 0);
  assert.equal(a.status().configured, false);
  const client = await open(t, fixtures, model);
  assert.equal((await client.submit("unauthorized", "test")).reason, "inferenceBlocked");
  assert.equal(await login(), true);
  assert.equal(a.status().ready, false);
  const results = await Promise.all([a.check(), a.check()]);
  assert.ok(results.some((r) => r.ready));
  assert.equal((await a.check()).ready, true);
  assert.equal(usage.refresh, 1);
  assert.equal(usage.checks, 1);
  await client.submit("authorized", "test");
  assert.equal((await client.wait("turnEnded")).outcome.kind, "completed");
  assert.equal(usage.requests.length, 1);
  assert.equal(usage.requests[0].model, "gpt-6.3-astra");
  assert.equal((usage.requests[0] as { reasoning?: { effort: string } }).reasoning?.effort, "high");
  const totals = await client.thread.usage();
  assert.equal(totals.reserved, 1);
  assert.equal(totals.models["openai/gpt-6.3-astra"].output, 8);
  assert.doesNotMatch(JSON.stringify([a.status(), client.frames, totals]), /synthetic[.-]|test-auth-code/);
  const again = account(dir);
  assert.equal(again.status().ready, true);
  assert.deepEqual(await again.logout(), { revoked: true });
  assert.equal((await client.submit("after", "test")).reason, "inferenceBlocked");
  assert.equal(usage.revoked, 1);
  await again.close();
});

test("model and effort change together at the next turn, across a parked question and restart", async (t) => {
  const { a, login, usage } = setup(t);
  await login();
  await a.check();
  usage.catalog.push(
    { slug: "gpt-6.2-astra", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] },
    { slug: "gpt-6.2-sol", visibility: "hidden" },
    { slug: "unknown", visibility: "list" },
  );
  const c = await open(t, fixtures, a.grant(options.parse({})));
  const { generation, models } = await c.thread.modelOptions();
  assert.deepEqual(
    models.map((m) => m.model),
    ["gpt-6.3-astra", "gpt-6.2-astra"],
  );
  assert.deepEqual(models[1].efforts, ["high"]);
  const choice = { model: "gpt-6.2-astra", effort: "high" } as const;
  await assert.rejects(c.thread.chooseModel(generation, 0, { ...choice, effort: "max" }));
  await assert.rejects(c.thread.chooseModel(generation, 0, { ...choice, model: "gpt-6.2-sol" }));
  await assert.rejects(c.thread.chooseModel("wrong", 0, choice));
  usage.reply = () =>
    usage.requests.length === 1
      ? { name: "weave_ask", call_id: "call_1", arguments: JSON.stringify({ question: "Continue?" }) }
      : "done";
  await c.submit("a", "ask");
  const { requestId } = await c.wait("question");
  await c.submit("b", "queued");
  const prefs = await c.thread.chooseModel(generation, 0, choice);
  assert.deepEqual(prefs.next, choice);
  assert.equal(prefs.current.effort, "medium");
  await assert.rejects(c.thread.chooseModel(generation, 0, choice));
  await c.restart();
  assert.deepEqual((await c.thread.usage()).inference, prefs);
  await c.command("ok", "a", { kind: "answer", requestId, answer: { kind: "text", text: "yes" } });
  await c.wait("turnEnded", 2);
  assert.deepEqual(
    usage.requests.map((r) => [r.model, r.reasoning?.effort]),
    [
      ["gpt-6.3-astra", "medium"],
      ["gpt-6.3-astra", "medium"],
      ["gpt-6.2-astra", "high"],
    ],
  );
  await c.restart();
  assert.deepEqual((await c.thread.usage()).inference, { revision: 1, current: choice });
  await c.thread.chooseModel(generation, 1, { model: "gpt-6.3-astra", effort: "max" });
  await c.submit("c", "third");
  await c.wait("turnEnded", 3);
  assert.equal(usage.requests.at(-1)?.reasoning?.effort, "max");
  assert.equal(usage.requests.at(-1)?.model, "gpt-6.3-astra");
  assert.equal((await c.thread.usage()).reserved, 4);
});

test("personal turns pass 24 requests and both old output guards, including across recovery", async (t) => {
  const { a, login, usage } = setup(t);
  await login();
  await a.check();
  const model = a.grant(options.parse({}));
  const c = await open(t, fixtures, model);
  const reply = "▓".repeat(44000);
  usage.reply = () => {
    const n = usage.requests.length;
    if (n <= 25)
      return {
        name: "weave_ask",
        call_id: "call_" + n,
        arguments: JSON.stringify({ question: "Continue?" }),
      };
    usage.reportedOutput = 44000;
    return reply;
  };
  await c.submit("long", "work");
  for (let n = 1; n <= 25; n++) {
    const { requestId } = await c.wait("question", n);
    if (n === 24) await c.restart();
    assert.deepEqual((await c.thread.usage()).turn, { id: "long", spent: n });
    await c.command("yes-" + n, "long", { kind: "answer", requestId, answer: { kind: "text", text: "yes" } });
  }
  assert.equal((await c.wait("turnEnded")).outcome.kind, "completed");
  assert.equal((await c.wait("assistant")).text.length, reply.length);
  assert.equal((await c.thread.usage()).reserved, 26);
  assert.equal(usage.requests.length, 26);
  assert.ok(usage.requests.every((r) => r.max_output_tokens === undefined));
});

test("existing personal bindings drop only their own limits and keep pinned guidance", async (t) => {
  const { a, login, usage } = setup(t);
  await login();
  await a.check();
  const config = options.parse({ effort: "high" });
  const previous = { requests: 1, output: 256 };
  const model = a.grant(config, previous);
  const c = await open(t, fixtures, model, undefined, {
    standing: () => "Pinned before\n\n" + budget(previous) + "\n\nPinned after",
    initialTemplate: {
      id: "coding@1",
      definition: {
        ...model.settings.model,
        requests: 1,
        tokens: 256,
        tools: ["weave_ask"],
        instructions: "",
        compute: null,
        environment: null,
      },
    },
  });
  await c.submit("old", "start");
  assert.equal((await c.wait("turnEnded")).outcome.kind, "completed");
  assert.match(JSON.stringify(usage.requests[0]), /provider requests per turn/);
  Object.assign(model, a.grant(config, undefined, previous));
  await c.restart();
  await c.restart();
  usage.reply = () =>
    usage.requests.length === 2
      ? { name: "weave_ask", call_id: "call_1", arguments: JSON.stringify({ question: "Continue?" }) }
      : "▓".repeat(6000);
  await c.submit("new", "continue");
  const { requestId } = await c.wait("question");
  await c.command("yes", "new", { kind: "answer", requestId, answer: { kind: "text", text: "yes" } });
  assert.equal((await c.wait("turnEnded", 2)).outcome.kind, "completed");
  const prompt = JSON.stringify(usage.requests[1]);
  assert.doesNotMatch(prompt, /provider requests per turn/);
  assert.match(prompt, /Pinned before.*Pinned after/);
  assert.equal(usage.requests.length, 3);
});

test("a benchmark streamed output cut-off reports the limit and never retries after restart", async (t) => {
  const { a, login, usage } = setup(t);
  await login();
  await a.check();
  const c = await open(t, fixtures, a.grant(options.parse({}), { requests: 60, output: 256 }));
  usage.reply = () => "▓".repeat(342); // 1,026 bytes, just over the 1,024 byte guard
  await c.submit("long", "long response");
  const failure = { kind: "failed", message: "Model output limit reached." };
  assert.deepEqual((await c.wait("turnEnded")).outcome, failure);
  await c.restart();
  assert.deepEqual((await c.wait("turnEnded")).outcome, failure);
  assert.equal(usage.requests.length, 1);
  usage.reply = () => "Short response";
  await c.submit("short", "short response");
  assert.equal((await c.wait("turnEnded", 2)).outcome.kind, "completed");
  assert.equal(usage.requests.length, 2);
});

test("a failed or over-budget check cannot authorize a turn or retry after restart", async (t) => {
  const { a, dir, usage, login } = setup(t);
  usage.fault = "too-many";
  assert.equal(await login(), true);
  assert.equal((await a.check()).check.state, "failed");
  usage.fault = "";
  const again = account(dir);
  assert.equal((await again.check()).ready, false);
  assert.equal(usage.checks, 1);
  await again.close();
});

test("Pi's result-only compaction request reserves once and shares the turn limit", async () => {
  const model = grant();
  let reserved = 0;
  const models = configure(model, "local").install(async () => (++reserved === 1 ? {} : false));
  const ref = models.getModel("faux", "faux-1")!;
  const context = { messages: [{ role: "user" as const, content: "summary", timestamp: Date.now() }] };
  const first = models.streamSimple(ref, context);
  const answers = await Promise.all([first.result(), first.result()]);
  assert.equal(answers[0].stopReason, "stop");
  assert.deepEqual(answers[0], answers[1]);
  assert.equal(reserved, 1);
  await assert.rejects(models.completeSimple(ref, context), /Request limit/);
});

test("blocking Pi compaction keeps the journal and charges the same turn", async (t) => {
  const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
  const fake = fauxProvider({ models: [{ id: "faux-1", contextWindow: 36000 }] });
  const model = grant();
  model.provider = fake.provider;
  let summary = false,
    used = false;
  fake.setResponses([
    fauxAssistantMessage("short answer"),
    (ctx) => {
      summary = JSON.stringify(ctx.messages).includes("structured summary");
      return fauxAssistantMessage("checkpoint marker");
    },
    (ctx) => {
      used = JSON.stringify(ctx.messages).includes("checkpoint marker");
      return fauxAssistantMessage("after compaction");
    },
  ]);
  const c = await open(t, fixtures, model);
  await c.submit("first", "original user request");
  await c.wait("turnEnded");
  await c.submit("second", "next ".repeat(19000));
  assert.equal((await c.wait("turnEnded", 2)).outcome.kind, "completed");
  assert.ok(summary && used);
  assert.equal((await c.thread.usage()).reserved, 3);
  await c.restart();
  assert.ok(c.events().some((e) => e.kind === "input" && e.text === "original user request"));
  assert.equal((await c.thread.usage()).reserved, 3);
});

test("personal requests count temporary refusals and never replay a dropped connection", async (t) => {
  const { a, login, usage } = setup(t);
  await login();
  await a.check();
  const c = await open(t, fixtures, a.grant(options.parse({})));
  const send = globalThis.fetch;
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    attempts++;
    if (attempts === 1) return new Response(null, { status: 429 });
    if (attempts >= 3) throw Error("private connection error");
    return send(input, init);
  });
  await c.submit("one", "work");
  assert.equal((await c.wait("turnEnded")).outcome.kind, "completed");
  assert.equal((await c.thread.usage()).reserved, 2);
  assert.equal(usage.requests.length, 1);
  await c.submit("two", "work");
  const end = (await c.wait("turnEnded", 2)).outcome;
  assert.ok(end.kind === "failed");
  assert.match(end.message, /Delivery is uncertain/);
  assert.equal(attempts, 3);
});

test("the personal timeout follows streaming activity and expires on silence", async (t) => {
  const { interactive, failures } = await import("../native/interactive.ts");
  const client = interactive(async () => true, 100);
  let push!: () => void;
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            push = () => controller.enqueue(new Uint8Array([42]));
            init.signal!.addEventListener("abort", () => controller.error(Error("stalled")));
          },
        }),
      ),
  );
  const reader = (await client.request("https://example.invalid", {})).body!.getReader();
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    push();
    assert.equal((await reader.read()).done, false);
  }
  await assert.rejects(reader.read(), /stalled/);
  assert.equal(client.error(), failures.idle);
});
