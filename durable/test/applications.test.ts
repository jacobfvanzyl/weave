import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applications } from "../platform/applications.ts";
import { fixtures } from "../native/fixture.ts";
import { platformStore } from "../platform/store.ts";
import { platform, live, review, spec } from "./platform.ts";

test("bindings isolate identities, creation keys, budgets and revocation after restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "apps-"));
  let store = platformStore(dir, () => true);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.directory.handle({
    kind: "publishTemplate",
    name: "review",
    key: "one",
    definition: review,
    base: 0,
  });
  let apps = applications(store, (b) => b.tree === "a");
  const a = spec();
  a.budget = { threads: 2, requests: 2, tokens: 600 };
  const { token } = apps.install(a);
  const other = apps.install(spec("another")).token;
  assert.throws(() => apps.install(a));
  assert.ok(!JSON.stringify(store.sql("SELECT * FROM applications")).includes(token));
  assert.throws(() => apps.install({ ...a, bindings: [{ ...a.bindings[0], tree: "other" }] }, 1));
  const own = store.directory.create("same");
  const one = apps.create(token, "review", "same").threadId;
  const converted = await store.directory.promote(
    { kind: "turnIntoBot", threadId: one, key: "claim", name: "Personal", instructions: "" },
    async () => assert.fail("An Application Thread must never be offered for promotion"),
  );
  assert.equal(converted.kind, "error");
  const two = apps.create(token, "review", "other").threadId;
  assert.equal(apps.create(token, "review", "same").threadId, one);
  assert.throws(() => apps.create(token, "review", "extra"));
  assert.equal(apps.authorize(token, own), undefined);
  assert.equal(apps.authorize(other, one), undefined);
  assert.equal(apps.authorize(token, one)?.rights.approve, false);
  assert.equal(apps.scope(one)?.reserve(256), true);
  store.close();
  store = platformStore(dir, () => true);
  apps = applications(store, (b) => b.tree === "a");
  assert.equal(apps.scope(two)?.reserve(345), false);
  assert.equal(apps.scope(two)?.reserve(256), true);
  assert.equal(apps.scope(one)?.reserve(1), false);
  const signal = apps.authorize(token, one)?.revoked;
  const replacement = apps.install(a, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(apps.authorize(token, one), undefined);
  assert.equal(apps.authorize(replacement.token, one), undefined);
  assert.throws(() => apps.create(replacement.token, "review", "same"));
  assert.throws(() => apps.create(replacement.token, "review", "different"));
  assert.deepEqual(apps.inspect(a.id)?.used, { threads: 2, requests: 2, tokens: 512 });
  assert.equal(apps.scope(one)?.active(), false);
});

test(
  "dedicated Application Threads keep scope on a paired owner view and across runtime restart",
  live,
  async (t) => {
    const w = await platform(t);
    const first = w.state.apps.install(spec());
    const other = w.state.apps.install(spec("other"));
    const external = w.sdk(first.token);
    const { threadId: id } = await external.create("review", "first");
    assert.equal((await external.create("review", "first")).threadId, id);
    const personal = (await w.cli("thread", "create")).threadId;
    assert.deepEqual((await w.cli("thread", "ls")).threadIds, [id, personal]);
    assert.deepEqual((await w.inspect(id)).state.application, {
      application: "reviewer",
      binding: "review",
      version: 1,
    });
    for (const [token, threadId] of [
      [other.token, id],
      [first.token, personal],
    ]) {
      assert.equal(
        (await w.post(token, { threadId, runId: "x", messages: [] }, "/v1/ag-ui/history")).status,
        403,
      );
    }
    await assert.rejects(w.cli("thread", "set-home", id, "b"));
    await assert.rejects(w.cli("thread", "use-template", id, "review@1", "--from", "review@1"));
    const a = external.thread(id);
    a.addMessage({ role: "user", id: "message", content: "run build" });
    await a.runAgent({ runId: "work" });
    const approval = a.pendingInterrupts[0];
    assert.equal(approval.reason, "tool_call");
    const forged = await w.post(first.token, {
      threadId: id,
      runId: "forged",
      messages: [],
      resume: [{ interruptId: approval.id, status: "resolved", payload: { approved: true } }],
    });
    assert.match(await forged.text(), /Owner approval required/);
    await assert.rejects(a.send(a.prepare({ kind: "cancel" }, a.weave!.active!)), /403/);
    await w.restart();
    const resumed = w.sdk(first.token).thread(id);
    await resumed.connectAgent();
    assert.deepEqual(resumed.pendingInterrupts, [approval]);
    const pending = (await w.inspect(id)).state;
    await w.cli("thread", "decide", id, pending.active, pending.pending, "allow");
    assert.equal((await w.wait(id)).lastAssistant, "Received a build");
    await resumed.follow(pending.active);
    assert.equal(resumed.weave?.application?.application, "reviewer");
    assert.equal(w.state.apps.inspect("reviewer")?.used.requests, 2);
    assert.equal((await w.inspect(personal)).lastAssistant, null);
  },
);

test(
  "replacement closes approvals and queued work without retargeting a command or leaking history",
  live,
  async (t) => {
    const w = await platform(t);
    const input = spec();
    const { token } = w.state.apps.install(input);
    const api = w.sdk(token);
    const { threadId: id } = await api.create("review", "old");
    const agent = api.thread(id);
    agent.addMessage({ role: "user", content: "edit old", id: "m" });
    await agent.runAgent({ runId: "r" });
    const pending = await w.wait(id, true);
    await agent.send(agent.prepare({ kind: "queue", text: "run dangerous" }, "later"));
    input.bindings[0].tree = "b";
    const next = w.state.apps.install(input, 1);
    const done = await w.wait(id);
    assert.equal(done.state.closed, true);
    assert.equal(done.state.pending, null);
    await assert.rejects(w.cli("thread", "decide", id, pending.state.active, pending.state.pending, "allow"));
    assert.doesNotMatch(await w.run("thread", "events", id), /toolStarted|run dangerous/);
    for (const bearer of [token, next.token])
      assert.equal(
        (await w.post(bearer, { threadId: id, runId: "x", messages: [] }, "/v1/ag-ui/history")).status,
        403,
      );
    const { threadId: fresh } = await w.sdk(next.token).create("review", "new");
    await w.cli("thread", "prompt", fresh, "read notes");
    assert.equal((await w.wait(fresh)).lastAssistant, "Received b");
    w.state.apps.disable(input.id, 2);
    await w.wait(fresh);
    await w.restart();
    assert.equal((await w.inspect(id)).state.closed, true);
    assert.equal((await w.inspect(fresh)).state.closed, true);
    assert.equal(w.state.apps.authorize(next.token, fresh), undefined);
    await assert.rejects(w.sdk(next.token).create("review", "later"));
  },
);

test(
  "approved children inherit the Application allowance and cannot escape via a personal view",
  live,
  async (t) => {
    const w = await platform(t);
    const spec1 = spec();
    spec1.budget = { requests: 3, tokens: 768, threads: 2 };
    const { token } = w.state.apps.install(spec1);
    const { threadId: parent } = await w.sdk(token).create("review", "parent");
    const create = JSON.stringify({ method: "thread.create", args: { key: "child" } });
    await w.cli("thread", "prompt", parent, "api " + create);
    const p = await w.wait(parent, true);
    await w.cli("thread", "decide", parent, p.state.active, p.state.pending, "allow");
    const child = JSON.parse((await w.wait(parent)).lastAssistant.replace(/^Received /, "")).threadId;
    assert.deepEqual((await w.inspect(child)).state.application, p.state.application);
    assert.equal(w.state.apps.inspect(spec1.id)?.used.requests, 2);
    await w.restart();
    await w.cli("thread", "prompt", child, "hello");
    assert.equal((await w.wait(child)).lastAssistant, "Echo hello");
    await w.cli("thread", "prompt", parent, "no allowance");
    await w.wait(parent);
    assert.match(await w.run("thread", "events", parent), /Application allowance exhausted/);
    assert.deepEqual(w.state.apps.inspect(spec1.id)?.used, spec1.budget);
    w.state.apps.disable(spec1.id, 1);
    await w.wait(child);
    assert.equal(w.state.apps.authorize(token, child), undefined);
    assert.throws(() =>
      w.state.apps.child({ threadId: parent, generation: p.state.head.generation }, "extra"),
    );
  },
);

test(
  "revocation while a file read is outstanding withholds its response and stops the stream",
  live,
  async (t) => {
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const w = await platform(t, {
      services: () => (q, atomic) => {
        const v = fixtures(q, atomic);
        v.files.start = async () => {
          started.resolve();
          await release.promise;
          return { state: "succeeded", text: "private-reply" };
        };
        return v;
      },
    });
    const { token } = w.state.apps.install(spec());
    const { threadId: id } = await w.sdk(token).create("review", "first");
    const liveStream = w.post(token, {
      threadId: id,
      runId: "check",
      messages: [{ role: "user", content: "read notes", id: "query" }],
    });
    await started.promise;
    const response = await liveStream;
    assert.equal(response.status, 200);
    const text = response.text();
    w.state.apps.disable("reviewer", 1);
    release.resolve();
    await assert.rejects(text);
    assert.equal((await w.wait(id)).state.closed, true);
    assert.doesNotMatch(await w.run("thread", "events", id), /private-reply/);
    assert.equal(w.state.apps.inspect("reviewer")?.used.requests, 1);
  },
);

test(
  "a personal Template, identity and private permission boundary survive owner promotion",
  live,
  async (t) => {
    const w = await platform(t);
    const app = w.state.apps.install(spec());
    const dedicated = w.state.apps.create(app.token, "review", "dedicated").threadId;
    await assert.rejects(w.cli("bots", "promote", dedicated, "Reporter"), /open personal Thread/);
    const personal = (await w.cli("thread", "create", "--template", "review@1")).threadId;
    const before = await w.inspect(personal);
    const args = ["bots", "promote", personal, "Reporter", "--key", "promote-once"];
    const receipt = await w.cli(...args);
    assert.deepEqual(receipt, { name: "Reporter", threadId: personal, key: "promote-once" });
    assert.deepEqual(await w.inspect(personal), before);
    assert.equal(w.state.apps.authorize(app.token, personal), undefined);
    await w.restart();
    assert.deepEqual(await w.cli(...args), receipt);
    assert.deepEqual(await w.inspect(personal), before);
    assert.equal(w.state.apps.authorize(app.token, personal), undefined);
    assert.equal(await w.run("bots", "send", "Reporter", "hello"), "Echo hello");
    assert.equal((await w.inspect(personal)).state.template, "review@1");
  },
);
