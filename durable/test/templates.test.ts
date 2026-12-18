import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { open } from "./native-client.ts";
import { fixtures, grant } from "../native/fixture.ts";
import { openDirectory } from "../native/directory.ts";
import { capabilities, compatible } from "../native/templates.ts";

const d = {
  instructions: "Review privately",
  provider: "faux",
  modelId: "faux-1",
  tools: ["weave_read", "weave_shell"],
  requests: 2,
  tokens: 1024,
  environment: "test",
  compute: "small",
};
const first = { id: "review@1", definition: d };
const second = {
  id: "review@2",
  definition: { ...d, instructions: "Review briefly", tools: ["weave_read"], tokens: 512 },
};
const config = {
  owner: true,
  resources: { environment: "test", compute: "small" },
  initialTemplate: first,
  resolveTemplate: (id: string) => (id === second.id ? second : undefined),
};

test("personal file tools do not qualify a delegated or Application Template", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const dir = openDirectory(
    (q, ...args) => db.prepare(q).all(...args),
    (fn) => fn(),
    (id) => id,
    () => false,
    () => true,
  );
  const saved = dir.handle({ kind: "publishTemplate", key: "save", name: "review", base: 0, definition: d });
  assert.equal(saved.kind, "template");
  const threadId = dir.create("top", undefined, first.id);
  assert.deepEqual(dir.resolvePersonal(first.id), first);
  assert.equal(dir.resolve(first.id), undefined);
  assert.throws(() => dir.create("child", { threadId, generation: "v1" }, first.id), /unavailable/);
  assert.throws(() => dir.reserveApplication("dedicated", "personal", first.id), /unavailable/);
  assert.deepEqual(dir.list(), [threadId]);
});

test("selection is atomic, capability checked and content addressed by immutable name and revision", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const check = capabilities(grant().settings, d.tools, config.resources);
  let enabled = true;
  const dir = openDirectory(
    (q, ...args) => db.prepare(q).all(...args),
    (fn) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const v = fn();
        db.exec("COMMIT");
        return v;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    (id) => id,
    (def) => enabled && check(def),
  );
  const input = { kind: "publishTemplate" as const, key: "add", name: "review", base: 0, definition: d };
  assert.deepEqual(dir.handle(input), { kind: "template", version: first });
  assert.equal(dir.handle({ ...input, definition: { ...d, tools: [] } }).kind, "error");
  assert.equal(
    dir.handle({ ...input, definition: { ...d, tools: ["a", "a"] }, key: "x", base: 1 }).kind,
    "error",
  );
  for (const invalid of [
    { provider: "other" },
    { modelId: "other" },
    { tools: ["out_of_scope"] },
    { environment: "unknown" },
    { compute: "large" },
    { tokens: 100000 },
    { requests: 9 },
  ]) {
    assert.equal(check({ ...d, ...invalid }), false);
    assert.equal(compatible(d, { ...d, ...invalid }), false);
  }
  assert.equal(compatible(d, second.definition), true);
  const id = dir.create("one", undefined, first.id);
  assert.deepEqual(dir.lookup(id)?.template, first);
  enabled = false;
  assert.equal(dir.create("one", undefined, first.id), id);
  assert.throws(() => dir.create("two", undefined, first.id));
  assert.equal(dir.resolve(first.id), undefined);
  assert.deepEqual(dir.list(), [id]);
  assert.equal(
    dir.handle({ ...input, key: "next", base: 1, definition: second.definition }).kind,
    "template",
  );
  assert.deepEqual(dir.handle(input), { kind: "template", version: first });
  assert.deepEqual(dir.versions.list(), [first.id, second.id]);
});

test("each request uses only its pinned instructions, current tools and per-call budget", async (t) => {
  const fake = fauxProvider();
  const calls: { prompt: string; maxTokens?: number }[] = [];
  fake.setResponses(
    [1, 2, 3].map(() => ({ messages }, options) => {
      calls.push({
        prompt: JSON.stringify(messages.filter((m) => m.role === "system")),
        maxTokens: options?.maxTokens,
      });
      return fauxAssistantMessage("ok");
    }),
  );
  const a = await open(t, fixtures, { ...grant(), provider: fake.provider }, "Bot instructions", config);
  const generation = a.latest("state").head.generation;
  const change = {
    kind: "manage",
    key: "change",
    generation,
    change: { kind: "useTemplate", expected: first.id, template: second.id },
  };
  await a.submit("one", "hello");
  await a.wait("turnEnded");
  await a.send(change);
  await a.submit("two", "again");
  await a.wait("turnEnded", 2);
  await a.restart();
  await a.send(change);
  await a.submit("three", "again");
  await a.wait("turnEnded", 3);
  assert.deepEqual(
    calls.map((c) => c.maxTokens),
    [512, 256, 256],
  );
  assert.match(calls[0].prompt, /Review privately/);
  assert.match(calls[0].prompt, /weave_shell/);
  for (const c of calls.slice(1)) {
    assert.match(c.prompt, /Review briefly/);
    assert.match(c.prompt, /Bot instructions/);
    assert.doesNotMatch(c.prompt, /weave_shell|Review privately/);
  }
  assert.doesNotMatch(JSON.stringify(a.frames), /Review privately|Review briefly/);
});

test("a pinned revision confers no authority after grant revocation, including a parked approval", async (t) => {
  let live = true,
    starts = 0;
  const a = await open(
    t,
    (q, atomic) => {
      const s = fixtures(q, atomic);
      s.compute.authorized = () => live;
      s.compute.start = () => {
        starts++;
        return null;
      };
      return s;
    },
    grant(),
    undefined,
    config,
  );
  await a.thread.setHome("a");
  await a.submit("work", "run build");
  const requestId = (await a.wait("toolProposed")).approvalId;
  live = false;
  await a.restart();
  await a.command("decide", "work", { kind: "answer", requestId, answer: { kind: "decision", allow: true } });
  await a.wait("turnEnded");
  assert.equal(starts, 0);
  assert.equal((await a.wait("assistant")).text, "Received Original grant unavailable");
  await a.submit("hidden", "sleep " + new Date(Date.now() + 120000).toISOString());
  await a.wait("turnEnded", 2);
  assert.match((await a.wait("assistant", 2)).text, /unavailable/);
});
