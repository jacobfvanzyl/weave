import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  fauxAssistantMessage as say,
  fauxToolCall,
  fauxProvider,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { grant, fixtures } from "../native/fixture.ts";
import { clientInstance, type ReceiptStore, type ClientResult } from "../ag-ui/sdk.ts";
import { platform, live, spec, review as base, until } from "./platform.ts";
import { review, viewer, names } from "../examples/review.ts";
import { reviewTools } from "../examples/review-tools.ts";
import { editorReceipts } from "../examples/review-receipts.ts";

const definition = { ...base, tools: ["weave_read", ...names] };
function installation() {
  const input = spec();
  const b = input.bindings[0];
  b.clients = structuredClone(reviewTools);
  b.actions.push("client", "cancel");
  b.tools = [...definition.tools];
  b.children = false;
  return input;
}
function receipts(): ReceiptStore {
  const ledger = new Map<string, ClientResult | undefined>();
  return {
    async begin(id) {
      if (ledger.has(id)) return false;
      ledger.set(id, undefined);
      return true;
    },
    async load(id) {
      return ledger.get(id);
    },
    async save(id, r) {
      ledger.set(id, r);
    },
  };
}
const call = (name: string, args: Record<string, string | number> = {}) =>
  say(fauxToolCall(name, args), { stopReason: "toolUse" });
async function setup(t: TestContext) {
  const catalog: string[][] = [];
  const inputs: string[] = [];
  const editor = { path: "sample.ts", line: 2 };
  const model = () => {
    const fake = fauxProvider();
    const run: FauxResponseFactory = (context) => {
      const last = context.messages.findLast((m) => m.role !== "system")!;
      const available = new Set<string>();
      for (const m of context.messages)
        if (m.role === "system") {
          for (const item of m.toolsRemoved ?? []) available.delete(item.name);
          for (const item of m.toolsAdded ?? []) available.add(item.name);
        }
      catalog.push([...available]);
      if (last.role === "user") {
        if (last.content === "catalog") return say("Observed");
        if (last.content === "go") return call("client_navigate", editor);
        return call("client_context");
      }
      if (last.role === "toolResult" && !last.isError) {
        const text = last.content[0];
        if (text.type !== "text") throw Error("Expected text");
        inputs.push(text.text);
        if (last.toolName === "client_context")
          return call("weave_read", { path: JSON.parse(text.text).path });
        if (last.toolName === "weave_read") return call("client_navigate", editor);
        return say("Line 2 logs an access token. Remove the log.");
      }
      return say("Stopped");
    };
    fake.setResponses(Array(64).fill(run));
    return { ...grant(), provider: fake.provider };
  };
  const code = "const token = getToken();\nconsole.log(token);";
  const w = await platform(t, {
    definition,
    model,
    services: () => (sql, atomic) => {
      const tools = fixtures(sql, atomic);
      tools.files.start = (op) =>
        op.name === "weave_read" && op.args.path === editor.path && op.target.tree === "a"
          ? { state: "succeeded", text: code, revision: 1 }
          : { state: "failed" };
      return tools;
    },
  });
  const { token } = w.state.apps.install(installation());
  const connect = () => review(w.state.origin, token, "review-one");
  const app = await connect();
  const id = app.threadId;
  const send = async (text: string) => {
    await w.cli("thread", "prompt", id, text);
    return w.wait(id, text === "go");
  };
  const client = (secret: string) => clientInstance({ origin: w.state.origin, token: secret });
  const decide = async (choice = "allow") => {
    const { state } = await w.wait(id, true);
    await w.cli("thread", "decide", id, state.active, state.pending, choice);
    return state.active;
  };
  const queued = () =>
    until(async () => w.state.store.sql("SELECT id FROM client_calls WHERE receipt IS NULL")[0]?.id);
  return { w, app, token, connect, id, send, decide, client, queued, catalog, inputs, editor, code };
}

test(
  "the public review example uses the chosen editor, reads the file, then waits across restart for owner approval and the original Mac",
  live,
  async (t) => {
    const { w, app, id, send, connect, catalog, inputs, code, decide, client, queued, editor } =
      await setup(t);
    await send("catalog");
    assert.deepEqual(catalog.at(-1), ["weave_read"]);
    const mac = await app.register("Mac"),
      pad = await app.register("iPad");
    let opened = 0;
    const ui = {
      selectedPath: () => editor.path,
      async showLine(path: string, line: number) {
        assert.deepEqual({ path, line }, editor);
        opened++;
      },
    };
    const local = receipts();
    const first = viewer(w.state.origin, mac.secret, local, ui);
    const run = app.start("review", "input");
    await until(() => first.step());
    const agent = await run;
    assert.equal(agent.pendingInterrupts.length, 1);
    assert.match(agent.pendingInterrupts[0].message!, /Mac .*sample.ts/);
    assert.deepEqual(catalog.at(-1)?.sort(), [...definition.tools].sort());
    assert.deepEqual(inputs, [JSON.stringify({ path: editor.path }), code]);
    assert.deepEqual((await app.state()).shared, {});
    await first.offline();
    await app.select(pad.instance);
    await w.restart();
    const turn = await decide();
    await queued();
    assert.equal((await client(pad.secret).poll()).kind, "idle");
    const again = await connect();
    assert.equal((await again.state()).selected, pad.instance);
    let drop = true;
    const lost = viewer(w.state.origin, mac.secret, local, ui, async (url, init) => {
      const response = await fetch(url, init);
      if (drop && JSON.parse(String(init?.body)).kind === "result") {
        drop = false;
        assert.equal(response.status, 200);
        await response.text();
        throw Error("Lost acknowledgement");
      }
      return response;
    });
    await assert.rejects(lost.step(), /Lost acknowledgement/);
    assert.equal(await lost.step(), true);
    assert.equal(opened, 1);
    await again.agent.follow(turn);
    assert.match((await w.inspect(id)).lastAssistant, /logs an access token/);
    assert.deepEqual((await again.state()).shared, { client_navigate: editor });
    await again.agent.connectAgent();
    await again.agent.connectAgent();
    assert.equal((await client(mac.secret).poll()).kind, "idle");
    assert.equal(opened, 1);
    assert.equal((await w.run("thread", "events", id)).match(/toolStarted/g)?.length, 3);
  },
);

test(
  "invalid definitions, dynamic schema substitutions, wrong instances and altered receipts are denied",
  live,
  async (t) => {
    const { w, app, token, id, send, client, decide, queued, editor } = await setup(t);
    const input = installation(),
      binding = input.bindings[0];
    binding.clients!.push(...reviewTools);
    assert.throws(() => w.state.apps.install(input, 1));
    binding.clients = structuredClone(reviewTools);
    binding.clients[0].name = "weave_read";
    assert.throws(() => w.state.apps.install(input, 1));
    assert.throws(() => w.state.store.directory.create("personal", undefined, "review@1"));
    await assert.rejects(w.sdk(token).registerClient(id, "Mac", ["client_unknown"]), /403/);
    assert.equal(
      (
        await w.post(
          token,
          { kind: "register", threadId: id, label: "Mac", tools: names, schema: {} },
          "/v1/clients",
        )
      ).status,
      403,
    );
    const a = await app.register("Mac"),
      b = await app.register("iPad");
    await send("go");
    await decide("deny");
    assert.equal((await w.wait(id)).lastAssistant, "Stopped");
    assert.equal((await client(a.secret).poll()).kind, "idle");
    await send("go");
    await decide();
    await queued();
    const c = client(a.secret);
    const pair = await Promise.all([c.poll(), c.poll()]);
    const claim = pair.find((p) => p.kind === "execute")!;
    assert.ok(claim);
    assert.deepEqual(
      pair.find((p) => p.kind === "reconcile"),
      { kind: "reconcile", call: claim.call },
    );
    const ok = { state: "succeeded" as const, value: editor };
    for (const invalid of [token, b.secret])
      await assert.rejects(client(invalid).report(claim.call, ok), /403/);
    await assert.rejects(c.report(claim.call, { ...ok, value: { ...editor, extra: true } }), /403/);
    await c.report(claim.call, ok);
    await c.report(claim.call, ok);
    await assert.rejects(c.report(claim.call, { state: "failed" }), /403/);
    await w.wait(id);
    w.state.apps.disable("reviewer", 1);
    await assert.rejects(c.poll(), /403/);
    await assert.rejects(app.state(), /403/);
  },
);

test("cancellation withdraws an unclaimed call, a lost claim never executes on recovery", live, async (t) => {
  const { w, id, app, send, client, queued, decide, catalog } = await setup(t);
  const a = await app.register("Mac");
  const c = client(a.secret);
  await send("go");
  await c.offline();
  const turn = await decide();
  await queued();
  await app.agent.connectAgent();
  await app.agent.send(app.agent.prepare({ kind: "cancel" }, turn));
  await w.wait(id);
  assert.equal((await c.poll()).kind, "idle");
  await c.offline();
  await send("catalog");
  assert.deepEqual(catalog.at(-1), ["weave_read"]);
  await c.poll();
  await send("go");
  await decide();
  await queued();
  const lost = await c.poll();
  assert.equal(lost.kind, "execute");
  await w.restart();
  const restored = client(a.secret);
  let effects = 0;
  await restored.step(receipts(), async () => {
    effects++;
    return { state: "failed" };
  });
  await w.wait(id);
  assert.match(await w.run("thread", "events", id), /unknown/);
  assert.equal(effects, 0);
  assert.deepEqual(await restored.poll(), { kind: "idle" });
});

test(
  "a reopened editor can deliver its saved receipt after losing a connection before upload",
  live,
  async (t) => {
    const { w, id, app, send, queued, decide, editor } = await setup(t);
    const a = await app.register("Mac");
    await send("go");
    await decide();
    await queued();
    let opened = 0;
    const ui = {
      selectedPath: () => editor.path,
      async showLine() {
        opened++;
      },
    };
    const path = w.state.store.path + "/private-editor";
    let ledger = editorReceipts(path);
    const v = viewer(w.state.origin, a.secret, ledger, ui, async (url, init) => {
      if (JSON.parse(String(init?.body)).kind === "result") throw Error("Connection lost before upload");
      return fetch(url, init);
    });
    await assert.rejects(v.step(), /Connection lost/);
    ledger.close();
    await w.restart();
    ledger = editorReceipts(path);
    const next = viewer(w.state.origin, a.secret, ledger, ui);
    assert.equal(await next.step(), true);
    ledger.close();
    await w.wait(id);
    assert.equal(opened, 1);
    assert.match((await w.inspect(id)).lastAssistant, /logs an access token/);
  },
);

test(
  "revocation before dispatch prevents delivery and after a claim preserves uncertainty",
  live,
  async (t) => {
    const { w, id, app, send, client, queued, decide, editor } = await setup(t);
    const a = await app.register("Mac");
    const c = client(a.secret);
    await send("go");
    await decide();
    await queued();
    const claim = await c.poll();
    assert.equal(claim.kind, "execute");
    w.state.apps.disable("reviewer", 1);
    await assert.rejects(c.report(claim.call, { state: "succeeded", value: editor }), /403/);
    await assert.rejects(c.poll(), /403/);
    assert.equal((await w.wait(id)).state.closed, true);
    assert.match(await w.run("thread", "events", id), /unknown/);
    assert.equal(w.state.store.sql("SELECT * FROM client_state").length, 0);
  },
);
