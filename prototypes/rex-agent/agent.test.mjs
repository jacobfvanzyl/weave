import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID as id } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { directory, listen, request, frames } from "./wire.mjs";
import { Authority } from "./authority.mjs";
import { Navigator, projects, snapshot } from "./navigator.mjs";

function setup(test, options = {}) {
  const home = mkdtempSync("/tmp/wve-");
  test.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = execFileSync(
    process.execPath,
    [fileURLToPath(new URL("agent.mjs", import.meta.url)), "init", home, "Test", home + "=garden"],
    { encoding: "utf8" },
  ).trim();
  const turns = [],
    replies = [],
    sessions = [];
  function fake(callbacks) {
    sessions.push(callbacks);
    return {
      open: async () => ({ threadId: id(), cwd: home }),
      turn: async (text) => {
        turns.push(text);
        return "turn" + turns.length;
      },
      interrupt: async (turnId) =>
        callbacks.notify("turn/completed", { turn: { id: turnId, status: "interrupted" } }),
      close: callbacks.lost,
    };
  }
  const agent = new Authority(home, { delay: 0, ...options }, fake);
  const project = agent.catalog().projects[0].id;
  const create = { op: "new", owner, project, key: id(), text: "fixture" };
  function call(q, limited = false) {
    let result;
    const close = agent.handle(
      { owner, key: id(), ...q },
      (frame) => (result = structuredClone(frame)),
      limited,
    );
    close?.();
    return result;
  }
  function emit(method, p, reply) {
    sessions.at(-1).notify(method, { turnId: "turn" + turns.length, ...p }, reply);
  }
  function tool(name = "read_marker", args = {}) {
    emit("item/tool/call", { callId: id(), tool: name, arguments: args, namespace: null }, (...v) =>
      replies.push(v),
    );
  }
  return { agent, project, owner, home, turns, replies, sessions, create, call, emit, tool };
}

test("one admission, wrong host, changed payload, future cursor and stale decision", async (t) => {
  const { agent, turns, call, create, tool, replies } = setup(t);
  const { ref, turn } = call(create);
  assert.equal(call(create).replayed, true);
  assert.throws(() => call({ ...create, text: "different" }), /conflict/);
  assert.throws(() => call({ ...create, owner: id() }), /authority/);
  assert.throws(() => call({ op: "watch", ref, cursor: 999 }), /cursor/);
  await tick();
  assert.deepEqual(turns, ["fixture"]);
  tool();
  const watch = { op: "watch", ref };
  const a = snapshot(call(watch)).pending;
  const b = snapshot(call(watch)).pending;
  assert.deepEqual(a, b);
  const q = { op: "answer", ref, turn, key: id(), request: a.id, approved: false };
  assert.throws(() => call({ ...q, request: id() }), /stale/);
  assert.throws(() => call({ ...q, approved: "false" }), /stale/);
  call(q);
  assert.equal(call(q).replayed, true);
  assert.throws(() => call({ ...q, key: id(), approved: true }), /stale/);
  assert.deepEqual(replies, [[false, "denied"]]);
  assert.equal(agent.listeners.get(ref).size, 0);
});

test("invalid arguments, symlink and repeat read cannot extend approval", async (t) => {
  const { home, call, create, tool, replies } = setup(t);
  symlinkSync(home + "/state.json", home + "/marker");
  const { ref, turn } = call(create);
  await tick();
  tool("read_marker", { path: "state.json" });
  tool("commission_marker");
  tool();
  const { pending } = snapshot(call({ op: "watch", ref }));
  call({ op: "answer", ref, turn, request: pending.id, approved: true });
  await delay(10);
  tool();
  assert.deepEqual(
    replies.map((r) => r[1]),
    ["outside tool scope", "outside tool scope", "marker unavailable", "limit reached"],
  );
});

test("authority restart fences pending work and retains original request and receipt", async (t) => {
  const { home, call, create, tool, turns } = setup(t);
  const { ref, turn } = call(create);
  await tick();
  tool();
  const { pending } = snapshot(call({ op: "watch", ref }));
  const recovered = new Authority(home, {}, () => assert.fail("must never dispatch"));
  const state = recovered.thread(ref);
  assert.equal(state.status, "unknown");
  assert.deepEqual(state.uncertain, pending);
  recovered.handle(create, (r) => assert.equal(r.replayed, true));
  recovered.handle({ op: "receipt", owner: create.owner, key: create.key }, (r) =>
    assert.deepEqual(r.request, create),
  );
  assert.throws(
    () =>
      recovered.handle(
        { op: "answer", owner: create.owner, ref, turn, key: id(), request: pending.id, approved: true },
        () => {},
      ),
    /stale/,
  );
  assert.equal(turns.length, 1);
});

test("the grant permits only one fixed child and never grants owner commands", async (t) => {
  const source = id();
  const { call, project, tool, replies, sessions, turns } = setup(t, { accept: source, delegate: id() });
  const q = { op: "commission", parent: source + "/" + id(), project, key: id() };
  assert.throws(() => call(q), /limited/);
  for (const change of [
    { op: "catalog" },
    { op: "answer" },
    { parent: id() + "/" + id() },
    { project: id() },
    { text: "extra" },
  ])
    assert.throws(() => call({ ...q, ...change }, true), /grant/);
  const { ref } = call(q, true);
  assert.equal(call(q, true).ref, ref);
  assert.throws(() => call({ ...q, key: id() }, true), /spent/);
  await tick();
  assert.equal(call({ op: "watch", ref }).parent, q.parent);
  assert.deepEqual(Object.keys(sessions[0].tools), ["read_marker"]);
  tool("commission_marker");
  assert.equal(replies[0][0], false);
  assert.equal(turns.length, 1);
  assert.throws(() => call({ op: "say", ref, text: "more" }), /cannot continue/);
});

test("owner socket, live detach, replacement drafts, same-cursor reset, explicit stop", async (t) => {
  const { home, agent, owner, create, emit, turns } = setup(t);
  chmodSync(home, 0o755);
  assert.throws(() => directory(home), /private/);
  chmodSync(home, 0o700);
  const path = home + "/owner";
  const server = await listen(path, (q, send) => agent.handle(q, send));
  t.after(() => server.close());
  await assert.rejects(
    listen(path, () => {}),
    /EADDRINUSE/,
  );
  assert.ok(statSync(path).isSocket());
  const nav = new Navigator(home);
  await nav.refresh();
  const { ref, turn } = await nav.create(create.project, create.text);
  const watch = { op: "watch", ref, owner };
  const stream = frames(path, watch);
  const first = (await stream.next()).value;
  emit("item/agentMessage/delta", { itemId: "msg", delta: "draft" });
  const draft = (await stream.next()).value;
  assert.equal(draft.cursor, first.cursor);
  assert.equal(snapshot(draft).live.partial.text, "draft");
  await stream.return();
  const item = { type: "agentMessage", id: "msg", text: "revised" };
  emit("item/completed", { item });
  emit("item/completed", { item });
  const reattached = snapshot(await request(path, { ...watch, cursor: first.cursor }));
  assert.equal(reattached.live.partial, undefined);
  assert.deepEqual(
    reattached.messages.map((m) => m.content),
    ["fixture", "revised"],
  );
  assert.equal(turns.length, 1);
  await nav.send(owner, { op: "stop", ref, turn });
  assert.equal((await request(path, watch)).status, "interrupted");
});

test("group by identity, and never route to another installation with the same label", async (t) => {
  const { home, agent, owner } = setup(t);
  const a = agent.catalog();
  const b = structuredClone(a);
  b.owner = id();
  b.projects.push({ ...a.projects[0], group: "folder/" + id() });
  assert.deepEqual(
    [...projects([a, b]).values()].map((rows) => rows.length),
    [2, 1],
  );
  const nav = new Navigator(home);
  nav.routes = [b];
  assert.throws(() => nav.route(owner), /unknown/);
});

test("the pinned AG-UI client schema accepts each batch including interrupt and resumed run", async (t) => {
  const { EventSchema } = createRequire(new URL("../../durable/package.json", import.meta.url))(
    "@ag-ui/core/schemas",
  );
  const { agent, call, owner, home, create, emit, tool } = setup(t);
  writeFileSync(home + "/marker", "fern");
  const { ref, turn } = call(create);
  const events = [];
  const close = agent.handle({ op: "watch", owner, ref }, (f) =>
    events.push(...JSON.parse(JSON.stringify(f.events))),
  );
  await tick();
  tool();
  const { pending } = snapshot(call({ op: "watch", ref }));
  call({ op: "answer", ref, turn, request: pending.id, approved: true });
  await delay(10);
  emit("item/agentMessage/delta", { itemId: "msg", delta: "fe" });
  emit("item/completed", { item: { type: "agentMessage", id: "msg", text: "fern" } });
  emit("turn/completed", { turn: { id: "turn1", status: "completed" } });
  close();
  for (const event of events) EventSchema.parse(event);
  assert.equal(events.filter((e) => e.type === "RUN_STARTED").length, 2);
  assert.deepEqual(
    events.filter((e) => e.type === "RUN_FINISHED").map((e) => e.outcome.type),
    ["interrupt", "success"],
  );
});

test("loss between admission and acknowledgement is reconciled without resubmitting", async (t) => {
  const { home, owner, create, agent, turns } = setup(t);
  const path = home + "/owner";
  const server = await listen(path, (q, send) => agent.handle(q, q.op === "new" ? () => {} : send));
  t.after(() => server.close());
  const nav = new Navigator(home);
  await nav.refresh();
  await assert.rejects(nav.send(owner, create, create.key), /Outcome unknown/);
  const receipt = await request(path, { op: "receipt", owner, key: create.key });
  assert.deepEqual(receipt.request, create);
  const view = await request(path, { op: "watch", owner, ref: receipt.ref });
  assert.equal(snapshot(view).messages.length, 1);
  assert.deepEqual(turns, ["fixture"]);
});
