import type { TestContext } from "node:test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

const cap = "weave/turnCheckpointV1";
const prompt = (text: string) => [{ type: "text", text }];
function start(t: TestContext, dir: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ["test/agent.ts"], {
    env: { WEAVE_DURABLE_DIR: dir, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exit;
  });
  const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const request = (id: number, method: string, params: object) => send({ id, method, params });
  const updates: { _meta: Record<string, { steer?: number }>; update: { sessionUpdate: string } }[] = [];
  async function read() {
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, "unexpected EOF");
      const msg = JSON.parse(line.value);
      if (msg.method === "session/update") {
        updates.push(msg.params);
        continue;
      }
      if (msg.params?.method === "tools/list") {
        const tools = ["effect", "dispatcher__start_operation", "dispatcher__get_operation"].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object", properties: {} },
        }));
        send({ id: msg.id, result: { result: { tools } } });
        continue;
      }
      return msg;
    }
  }
  async function setup(sessionId?: string): Promise<string> {
    request(1, "initialize", { clientCapabilities: { _meta: { [cap]: true } } });
    assert.equal((await read()).result._meta[cap], true);
    request(2, sessionId ? "session/resume" : "session/new", {
      sessionId,
      cwd: dir,
      mcpServers: [{ type: "acp", name: "weave", serverId: "server" }],
    });
    const msg = await read();
    assert.ifError(msg.error);
    return sessionId ?? msg.result.sessionId;
  }
  function run(sessionId: string, value: string, turnId = "turn") {
    request(3, "session/prompt", { sessionId, prompt: prompt(value), _meta: { [cap]: { turnId } } });
  }
  return {
    read,
    send,
    request,
    updates,
    setup,
    run,
    kill: async () => {
      child.kill("SIGKILL");
      await exit;
    },
  };
}
// Wait for a *committed* state, rather than sleeping a guessed amount of time
// and killing the process before it has actually got to the crash point.
async function checkpoint(dir: string, id: string, query: string) {
  const db = new DatabaseSync(join(dir, id, "session.sqlite"), { readOnly: true });
  try {
    // The adapter may still hold the schema lock while creating Pi's tables.
    db.exec("PRAGMA busy_timeout=2000");
    for (let n = 0; n < 300; n++) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='tasks'").get() && db.prepare(query).get())
        return;
      await delay(20);
    }
    assert.fail("checkpoint never committed");
  } finally {
    db.close();
  }
}

function check(
  name: string,
  fn: (spawn: (env?: NodeJS.ProcessEnv) => ReturnType<typeof start>, dir: string) => Promise<void>,
) {
  test(name, { timeout: 30000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "weave-durable-"));
    try {
      await fn((env) => start(t, dir, env), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
const answer = (id: number, value: string) => ({
  id,
  result: { action: "accept", content: { answer: value } },
});

check("a question and an admitted steer survive SIGKILL", async (spawn, dir) => {
  const a = spawn();
  const id = await a.setup();
  a.run(id, "ask");
  const question = await a.read();
  assert.equal(question.method, "elicitation/create", JSON.stringify(question));
  a.request(4, "_session/steering", {
    sessionId: id,
    prompt: prompt("steered once"),
    _meta: { [cap]: { steer: 1 } },
  });
  assert.equal((await a.read()).result.outcome, "injected");
  await a.kill();
  const b = spawn();
  await b.setup(id);
  b.run(id, "ask");
  const again = await b.read();
  assert.deepEqual(again.params, question.params);
  b.send(answer(again.id, "first"));
  b.send(answer(again.id, "late"));
  const done = await b.read();
  assert.equal(done.result?.stopReason, "end_turn", JSON.stringify(done));
  const requests = readFileSync(join(dir, "requests"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max, 1000);
  const messages: { content: unknown }[] = requests.at(-1).messages;
  assert.equal(messages.filter((m) => m.content === "steered once").length, 1);
  assert.match(JSON.stringify(messages), /first/);
  assert.doesNotMatch(JSON.stringify(messages), /late/);
  assert.equal(b.updates.filter((u) => u._meta[cap].steer === 1).length, 1);
  b.run(id, "ask");
  assert.equal((await b.read()).result.stopReason, "end_turn");
  assert.equal(readFileSync(join(dir, "requests"), "utf8").trim().split("\n").length, 2);
});

check("an external effect cut off before the reply is never attempted twice", async (spawn) => {
  const a = spawn();
  const id = await a.setup();
  a.run(id, "effect");
  assert.equal((await a.read()).params.params.name, "effect");
  await a.kill();
  const b = spawn();
  await b.setup(id);
  b.run(id, "effect");
  const done = await b.read();
  assert.match(done.error?.message ?? "", /outcome unknown/, JSON.stringify(done));
  assert.match(JSON.stringify(b.updates), /Outcome unknown/);
});

check("look up the original operation receipt after a lost reply", async (spawn) => {
  const a = spawn();
  const id = await a.setup();
  a.run(id, "remote");
  const first = await a.read();
  assert.equal(first.params.params.name, "dispatcher__start_operation");
  await a.kill();
  const b = spawn();
  await b.setup(id);
  b.run(id, "remote");
  const lookup = await b.read();
  assert.equal(lookup.params.params.name, "dispatcher__get_operation");
  assert.deepEqual(lookup.params.params.arguments, { host: "h-home", key: "check-1" });
  b.send({ id: lookup.id, result: { result: { content: prompt('{"state":"succeeded"}') } } });
  assert.equal((await b.read()).result.stopReason, "end_turn");
});

check("a settled operation replays in order without another request or effect", async (spawn, dir) => {
  const a = spawn();
  const id = await a.setup();
  a.run(id, "remote");
  const start = await a.read();
  assert.equal(start.params.params.name, "dispatcher__start_operation");
  a.send({ id: start.id, result: { result: { content: prompt('{"state":"running"}') } } });
  const lookup = await a.read();
  assert.equal(lookup.params.params.name, "dispatcher__get_operation");
  assert.deepEqual(lookup.params.params.arguments, { host: "h-home", key: "check-1" });
  a.send({ id: lookup.id, result: { result: { content: prompt('{"state":"succeeded"}') } } });
  assert.equal((await a.read()).result.stopReason, "end_turn");
  assert.deepEqual(
    a.updates.map((u) => u.update.sessionUpdate),
    ["tool_call", "tool_call_update", "agent_message_chunk"],
  );
  const requests = readFileSync(join(dir, "requests"), "utf8");
  await a.kill();
  // The Host has not recorded the final prompt response. Redeliver its turn ID.
  const b = spawn();
  await b.setup(id);
  b.run(id, "remote");
  assert.equal((await b.read()).result.stopReason, "end_turn");
  assert.deepEqual(b.updates, a.updates);
  assert.equal(readFileSync(join(dir, "requests"), "utf8"), requests);
});

check("restart while sleeping retains the absolute deadline", async (spawn, dir) => {
  const a = spawn();
  const id = await a.setup();
  const time = Date.now() + 1600;
  const value = "sleep " + new Date(time).toISOString();
  a.run(id, value);
  void a.read().catch(() => {});
  await checkpoint(dir, id, "SELECT 1 FROM tasks WHERE status='sleeping'");
  await a.kill();
  const b = spawn();
  await b.setup(id);
  b.run(id, value);
  assert.equal((await b.read()).result.stopReason, "end_turn");
  assert.ok(Date.now() >= time);
  assert.match(JSON.stringify(b.updates), /Deadline reached/);
});

for (const requests of [1, 2]) {
  check("kill during stream, persisted request limit " + requests, async (spawn, dir) => {
    const a = spawn({ SLOW: "1", REQUESTS: String(requests) });
    const id = await a.setup();
    a.run(id, "stream");
    void a.read().catch(() => {});
    await checkpoint(dir, id, "SELECT 1 FROM document_revisions WHERE content LIKE '%initial partial%'");
    await a.kill();
    const b = spawn();
    await b.setup(id);
    b.run(id, "stream");
    const msg = await b.read();
    if (requests === 1) assert.match(msg.error.message, /budget exhausted/);
    else assert.equal(msg.result?.stopReason, "end_turn", JSON.stringify(msg));
    assert.match(JSON.stringify(b.updates), /Interrupted model attempt/);
    assert.equal(readFileSync(join(dir, "requests"), "utf8").trim().split("\n").length, requests);
  });
}
check("a newer storage format is refused before Pi can migrate it", async (spawn, dir) => {
  const a = spawn();
  const id = await a.setup();
  await a.kill();
  const db = new DatabaseSync(join(dir, id, "session.sqlite"));
  db.exec("UPDATE binding SET format='future'");
  db.close();
  const b = spawn();
  await assert.rejects(b.setup(id), /Incompatible/);
});

check("cancelling a pending question closes it and lets the next turn start", async (spawn) => {
  const a = spawn();
  const sessionId = await a.setup();
  a.run(sessionId, "ask");
  const question = await a.read();
  assert.equal(question.method, "elicitation/create");
  a.send({ method: "session/cancel", params: { sessionId } });
  const done = await a.read();
  assert.equal(done.result?.stopReason, "cancelled", JSON.stringify(done));
  a.send(answer(question.id, "late"));
  a.run(sessionId, "next", "turn-2");
  assert.equal((await a.read()).result.stopReason, "end_turn");
  assert.match(JSON.stringify(a.updates), /next/);
  assert.doesNotMatch(JSON.stringify(a.updates), /late/);
});

check("a second writer cannot drive the same parked turn", async (spawn) => {
  const a = spawn();
  const id = await a.setup();
  a.run(id, "ask");
  const question = await a.read();
  assert.equal(question.method, "elicitation/create");
  const b = spawn();
  await b.setup(id);
  b.run(id, "ask");
  assert.match((await b.read()).error.message, /locked/);
  a.send(answer(question.id, "yes"));
  assert.equal((await a.read()).result.stopReason, "end_turn");
});

check("an output limit ends the turn visibly", async (spawn) => {
  const a = spawn();
  const id = await a.setup();
  a.run(id, "length");
  assert.equal((await a.read()).result.stopReason, "max_tokens");
});
