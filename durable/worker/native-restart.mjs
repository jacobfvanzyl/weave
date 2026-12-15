import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { runtimeFor } from "./runtime.mjs";

const random = () => randomBytes(32).toString("base64url");
const binary = process.env.WEAVE_TEST_DISPATCHER;
async function dispatcher(t, dir, config) {
  await writeFile(join(dir, "durable.json"), JSON.stringify(config), { mode: 0o600, flag: "wx" });
  const child = spawn(binary, ["dispatcher", "run", "--listen", "127.0.0.1:0", "--url", "ws://127.0.0.1:1"], {
    env: { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", WEAVE_DISPATCHER_DIR: dir },
    stdio: "inherit",
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
  });
  const path = join(dir, "dispatcher.sock");
  for (let i = 0; i < 500 && child.exitCode === null; i++) {
    try {
      await access(path);
      return path;
    } catch {
      await delay(10);
    }
  }
  throw Error("Test Dispatcher didn't start");
}

async function carried(path, receive) {
  const socket = connect(path);
  await once(socket, "connect");
  const lines = createInterface({ input: socket });
  const send = (f) => socket.write(JSON.stringify(f) + "\n");
  async function rpc(id, method, params) {
    const response = once(lines, "line");
    send({ jsonrpc: "2.0", id, method, params });
    const [line] = await response;
    const reply = JSON.parse(line);
    assert.ok(reply.result, line);
  }
  await rpc(1, "dispatcher/hello", { protocol: 2, client: { name: "native-test", version: "1" } });
  await rpc(2, "hosts/open", { host: "runtime:durable" });
  lines.on("line", (line) => receive(JSON.parse(line)));
  return { send, close: () => socket.destroy() };
}

async function direct({ origin, threadId, clientSecret }, receive) {
  const ws = new WebSocket(origin + "/v1/threads/" + threadId + "/client");
  const [{ data }] = await once(ws, "message");
  const nonce = random();
  const proof = (role) =>
    createHmac("sha256", clientSecret)
      .update(["weave-client-v1", role, threadId, JSON.parse(data).nonce, nonce].join("\n"))
      .digest("base64url");
  const send = (f) => ws.send(JSON.stringify(f));
  send({ type: "authenticate", nonce, proof: proof("dispatcher") });
  const [reply] = await once(ws, "message");
  assert.equal(JSON.parse(reply.data).proof, proof("worker"));
  ws.onmessage = (e) => receive(JSON.parse(e.data));
  return { send, close: () => ws.close() };
}

test(
  "native Pi recovers its pinned request and queue across workerd processes",
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "wve-"));
    const threadId = "wt-" + randomBytes(16).toString("base64url");
    const config = {
      threadId,
      hostId: "fixture",
      operations: ["build"],
      secret: random(),
      clientSecret: random(),
    };
    let runtime, view;
    t.after(async () => {
      view?.close();
      await runtime?.dispose();
      await rm(dir, { recursive: true, force: true });
    });
    const start = await runtimeFor(
      join(dir, "objects"),
      { THREAD_ID: threadId, CLIENT_SECRET: config.clientSecret, BRIDGE_SECRET: config.secret },
      true,
    );
    runtime = start();
    const { port } = await runtime.ready;
    config.origin = "ws://127.0.0.1:" + port;
    const path = binary ? await dispatcher(t, dir, config) : null;
    let frames = [];
    const wait = async (kind, n = 1) => {
      for (let i = 0; i < 800; i++) {
        const found = frames.map((f) => f.body.item ?? f.body).filter((e) => e.kind === kind);
        if (found.length >= n) return found[n - 1];
        await delay(10);
      }
      assert.fail(JSON.stringify(frames));
    };
    const send = (body) => view.send({ protocol: "weave.thread.v2", threadId, body });
    const attach = async (after) => {
      frames = [];
      const received = frames;
      const receive = (f) => received.push(f);
      view = path ? await carried(path, receive) : await direct(config, receive);
      send({ kind: "attach", after });
      return (await wait("state")).head;
    };
    const owner = async () => (await runtime.getDurableObjectNamespace("THREADS")).getByName(threadId);
    await (await owner()).setHome("a");
    const { generation } = await attach();
    const command = (key, turnId, action) => send({ kind: "command", generation, key, turnId, action });
    const submit = (id, text) => command(id, id, { kind: "submit", prompt: [{ kind: "text", text }] });
    submit("1", "run build");
    const { approvalId } = await wait("toolProposed");
    submit("2", "read notes");
    await wait("accepted", 2);
    await (await owner()).setHome("b");
    const old = frames.filter((f) => f.body.kind === "entry");
    view.close();
    await runtime.dispose();
    runtime = start(Number(port));
    await runtime.ready;
    await attach();
    assert.deepEqual(
      frames.filter((f) => f.body.kind === "entry"),
      old,
    );
    const recovered = frames.at(-1).body;
    assert.equal(recovered.pending, approvalId);
    assert.equal(recovered.active, "1");
    assert.deepEqual(recovered.queued, [{ kind: "input", turnId: "2", text: "read notes" }]);
    const approve = { kind: "answer", requestId: approvalId, answer: { kind: "decision", allow: true } };
    command("approve", "1", approve);
    await wait("accepted");
    view.close();
    await attach();
    await wait("turnEnded", 2);
    command("approve", "1", approve);
    await wait("accepted");
    assert.deepEqual(
      frames.flatMap((f) => (f.body.item?.kind === "assistant" ? [f.body.item.text] : [])),
      ["Received a build", "Received b"],
    );
    const events = frames.filter((f) => f.body.kind === "entry");
    assert.equal(events.filter((f) => f.body.item?.kind === "toolStarted").length, 2);
    if (process.env.WEAVE_TEST_TRACE)
      await writeFile(
        process.env.WEAVE_TEST_TRACE,
        frames
          .filter((f) => ["entry", "state"].includes(f.body.kind))
          .map((f) => JSON.stringify(f))
          .join("\n") + "\n",
        {
          flag: "wx",
        },
      );
    view.close();
    const head = await attach(events.at(-1).body.cursor);
    assert.deepEqual(head, events.at(-1).body.cursor);
    assert.equal(frames.length, 1);

    // The provider commits its command receipt, then loses the response.
    // Evict the object before it can publish the changed file.
    submit("3", "run lost");
    const op = await wait("toolProposed");
    command("grant", "3", { ...approve, requestId: op.approvalId });
    await wait("toolStarted");
    view.close();
    await runtime.dispose();
    runtime = start(Number(port));
    await runtime.ready;
    await attach(head);
    assert.equal((await wait("turnEnded")).outcome.kind, "completed");
    assert.equal((await wait("assistant")).text, "Received b lost");
    assert.equal(frames.filter((f) => f.body.item?.kind === "toolStarted").length, 1);
    await (await owner()).sessionEnded("b");
    submit("4", "ask ready?");
    const q = await wait("question");
    view.close();
    await attach(head);
    command("respond", "4", {
      kind: "answer",
      requestId: q.requestId,
      answer: { kind: "text", text: "yes" },
    });
    assert.equal((await wait("turnEnded", 2)).outcome.kind, "completed");
    assert.equal((await wait("assistant", 2)).text, "Received yes");
  },
);
