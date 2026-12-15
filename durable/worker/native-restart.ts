import type { TestContext } from "node:test";
import type { Miniflare } from "miniflare";
import type { NativeThread } from "./native.ts";
import type { Frame, Body, Item, Action, Cursor } from "../../protocol/thread/v2.ts";
import type { Send } from "../native/types.ts";
type Config = { origin: string; threadId: string; clientSecret: string };
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { runtimeFor } from "./runtime.ts";

const random = () => randomBytes(32).toString("base64url");
const binary = process.env.WEAVE_TEST_DISPATCHER;
async function dispatcher(t: TestContext, dir: string, config: Config) {
  await writeFile(join(dir, "durable.json"), JSON.stringify(config), { mode: 0o600, flag: "wx" });
  const child = spawn(
    binary!,
    ["dispatcher", "run", "--listen", "127.0.0.1:0", "--url", "ws://127.0.0.1:1"],
    {
      env: { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", WEAVE_DISPATCHER_DIR: dir },
      stdio: "inherit",
    },
  );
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

async function carried(path: string, threadId: string, receive: Send) {
  const socket = connect(path);
  await once(socket, "connect");
  const lines = createInterface({ input: socket });
  const send = (f: object) => socket.write(JSON.stringify(f) + "\n");
  async function rpc(id: number, method: string, params: object) {
    const response = once(lines, "line");
    send({ jsonrpc: "2.0", id, method, params });
    const [line] = await response;
    const reply = JSON.parse(line);
    assert.ok(reply.result, line);
  }
  await rpc(1, "dispatcher/hello", { protocol: 2, client: { name: "native-test", version: "1" } });
  await rpc(2, "hosts/open", { host: "runtime:durable:" + threadId });
  lines.on("line", (line) => receive(JSON.parse(line)));
  return { send, close: () => socket.destroy() };
}

async function direct({ origin, threadId, clientSecret }: Config, receive: Send) {
  const ws = new WebSocket(origin + "/v1/threads/" + threadId + "/client");
  const [{ data }] = await once(ws, "message");
  const nonce = random();
  const proof = (role: string) =>
    createHmac("sha256", clientSecret)
      .update(["weave-client-v1", role, threadId, JSON.parse(data).nonce, nonce].join("\n"))
      .digest("base64url");
  const send = (f: object) => ws.send(JSON.stringify(f));
  send({ type: "authenticate", nonce, proof: proof("dispatcher") });
  const [reply] = await once(ws, "message");
  assert.equal(JSON.parse(reply.data).proof, proof("worker"));
  ws.onmessage = (e) => receive(JSON.parse(String(e.data)));
  return { send, close: () => ws.close() };
}

test(
  "native Pi recovers its pinned request and queue across workerd processes",
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "wve-"));
    const threadId = "wt-" + randomBytes(16).toString("base64url");
    const config = {
      origin: "",
      threadId,
      runtimeVersion: 2,
      clientSecret: random(),
    };
    let runtime: Miniflare, view!: { send: Send; close(): void };
    t.after(async () => {
      view?.close();
      await runtime?.dispose();
      await rm(dir, { recursive: true, force: true });
    });
    const start = await runtimeFor(
      join(dir, "objects"),
      { THREAD_ID: threadId, CLIENT_SECRET: config.clientSecret, BRIDGE_SECRET: random() },
      true,
    );
    runtime = start();
    const { port } = await runtime.ready;
    config.origin = "ws://127.0.0.1:" + port;
    const path = binary ? await dispatcher(t, dir, config) : null;
    let frames: Frame[] = [];
    const wait = async <K extends (Body | Item)["kind"]>(kind: K, n = 1) => {
      for (let i = 0; i < 800; i++) {
        const found = frames
          .map((f) => (f.body.kind === "entry" ? f.body.item : f.body))
          .filter((e) => e.kind === kind);
        if (found.length >= n) return found[n - 1] as Extract<Body | Item, { kind: K }>;
        await delay(10);
      }
      assert.fail(JSON.stringify(frames));
    };
    const send = (body: Body) => view.send({ protocol: "weave.thread.v2", threadId, body });
    const attach = async (after?: Cursor) => {
      frames = [];
      const received = frames;
      const receive: Send = (f) => received.push(f);
      view = path ? await carried(path, threadId, receive) : await direct(config, receive);
      send({ kind: "attach", after });
      return (await wait("state")).head;
    };
    const owner = async () =>
      (await runtime.getDurableObjectNamespace("THREADS")).getByName(threadId) as unknown as Pick<
        NativeThread,
        "setHome" | "sessionEnded"
      >;
    await (await owner()).setHome("a");
    const { generation } = await attach();
    const command = (key: string, turnId: string, action: Action) =>
      send({ kind: "command", generation, key, turnId, action });
    const submit = (id: string, text: string) =>
      command(id, id, { kind: "submit", prompt: [{ kind: "text", text }] });
    submit("1", "run build");
    const { approvalId } = await wait("toolProposed");
    assert.ok(approvalId);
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
    const recovered = frames.at(-1)!.body;
    assert.equal(recovered.kind, "state");
    assert.equal(recovered.pending, approvalId);
    assert.equal(recovered.active, "1");
    assert.deepEqual(recovered.queued, [{ kind: "input", turnId: "2", text: "read notes" }]);
    const approve: Action = {
      kind: "answer",
      requestId: approvalId,
      answer: { kind: "decision", allow: true },
    };
    command("approve", "1", approve);
    await wait("accepted");
    view.close();
    await attach();
    await wait("turnEnded", 2);
    command("approve", "1", approve);
    await wait("accepted");
    assert.deepEqual(
      frames.flatMap((f) =>
        f.body.kind === "entry" && f.body.item.kind === "assistant" ? [f.body.item.text] : [],
      ),
      ["Received a build", "Received b"],
    );
    const events = frames.filter((f) => f.body.kind === "entry");
    assert.equal(
      events.filter((f) => f.body.kind === "entry" && f.body.item.kind === "toolStarted").length,
      2,
    );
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
    const last = events.at(-1)!.body;
    assert.equal(last.kind, "entry");
    const head = await attach(last.cursor);
    assert.deepEqual(head, last.cursor);
    assert.equal(frames.length, 1);

    // The provider commits its command receipt, then loses the response.
    // Evict the object before it can publish the changed file.
    submit("3", "run lost");
    const op = await wait("toolProposed");
    assert.ok(op.approvalId);
    command("grant", "3", { ...approve, requestId: op.approvalId });
    await wait("toolStarted");
    view.close();
    await runtime.dispose();
    runtime = start(Number(port));
    await runtime.ready;
    await attach(head);
    assert.equal((await wait("turnEnded")).outcome.kind, "completed");
    assert.equal((await wait("assistant")).text, "Received b lost");
    assert.equal(
      frames.filter((f) => f.body.kind === "entry" && f.body.item.kind === "toolStarted").length,
      1,
    );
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

test(
  "Rust CLI and generic API share a native Thread without a Session or Host",
  {
    skip: !binary,
    timeout: 45000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "wve-cli-"));
    const threadId = "wt-" + randomBytes(16).toString("base64url");
    const clientSecret = random();
    const start = await runtimeFor(
      join(dir, "objects"),
      {
        THREAD_ID: threadId,
        CLIENT_SECRET: clientSecret,
        BRIDGE_SECRET: random(),
      },
      true,
    );
    const runtime = start();
    t.after(async () => {
      await runtime.dispose();
      await rm(dir, { recursive: true, force: true });
    });
    const origin = "ws://127.0.0.1:" + (await runtime.ready).port;
    const config = { origin, threadId, clientSecret, runtimeVersion: 2 };
    await dispatcher(t, dir, config);
    const owner = (await runtime.getDurableObjectNamespace("THREADS")).getByName(threadId) as unknown as Pick<
      NativeThread,
      "grantTree"
    >;
    const env = { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", WEAVE_DISPATCHER_DIR: dir };
    const run = async (...args: string[]) =>
      (
        await promisify(execFile)(binary!, args, {
          env,
          timeout: 8000,
        })
      ).stdout.trim();
    const cli = async (...args: string[]) => JSON.parse(await run(...args));
    const inspect = () => cli("thread", "inspect", threadId);
    const wait = async (pending: boolean) => {
      for (let i = 0; i < 70; i++) {
        const current = await inspect();
        if (pending ? current.request : !current.state.active && !current.state.queued.length) return current;
        await delay(25);
      }
      assert.fail("Thread never reached expected state");
    };
    assert.ok((await run()).includes("Dispatcher"));
    assert.equal((await cli("whoami")).caller, "person");
    assert.deepEqual((await cli("thread", "ls")).threadIds, [threadId]);
    assert.equal((await cli("api", "describe", "thread.prompt")).input.additionalProperties, false);
    assert.ok((await run("api", "list")).includes("thread.inspect"));
    assert.equal((await inspect()).state.pending, null);
    await owner.grantTree("a");
    const args = JSON.stringify({ threadId, key: "edit-1", text: "edit revised" });
    const file = join(dir, "args.json");
    await writeFile(file, args);
    const receipt = await cli("api", "call", "thread.prompt", "--args", "@" + file);
    assert.equal(receipt.accepted, true);
    await assert.rejects(
      run("thread", "prompt", threadId, "--key", "edit-1", "--generation", "other", "edit revised"),
      /generation changed/,
    );
    assert.deepEqual(
      await cli(
        "thread",
        "prompt",
        threadId,
        "--key",
        "edit-1",
        "--generation",
        receipt.generation,
        "edit revised",
      ),
      receipt,
    );
    await assert.rejects(run("thread", "prompt", threadId, "--key", "edit-1", "edit other"), /KeyConflict/);
    const { state, request } = await wait(true);
    assert.equal(request.approvalId, state.pending);
    assert.match(request.summary, /weave_edit on a/);
    await owner.grantTree("b");
    assert.equal((await inspect()).request.summary, request.summary);
    await cli("thread", "decide", threadId, receipt.turnId, state.pending, "allow", "--key", "grant-1");
    await wait(false);
    const replay = (await run("thread", "events", threadId, "--after", JSON.stringify(state.head)))
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(replay.every((e) => !e.item || e.cursor.entryId > state.head.entryId));
    assert.equal(replay.filter((e) => e.item?.kind === "toolStarted").length, 1);
    assert.equal(replay.find((e) => e.item?.kind === "turnEnded").item.outcome.kind, "completed");
    assert.equal(replay.at(-1).kind, "state");
    await assert.rejects(
      run("thread", "events", threadId, "--after", '{"generation":"wrong","entryId":0}'),
      /stale cursor/,
    );
    await assert.rejects(run("api", "call", "thread.list", "--args", '{"caller":"person"}'));
    const follower = spawn(
      binary!,
      ["thread", "events", threadId, "--follow", "--after", JSON.stringify(replay.at(-1).head)],
      { env },
    );
    const lines = createInterface({ input: follower.stdout })[Symbol.asyncIterator]();
    try {
      assert.equal(JSON.parse((await lines.next()).value!).kind, "state");
      const generic = promisify(execFile)(binary!, ["api", "call", "thread.prompt", "--args", "-"], { env });
      generic.child.stdin!.end(JSON.stringify({ threadId, key: "ask-1", text: "ask ready?" }));
      assert.equal(JSON.parse((await generic).stdout).turnId, "ask-1");
      for (;;) {
        const event = JSON.parse((await lines.next()).value!);
        if (event.item?.kind === "question") break;
      }
    } finally {
      follower.kill();
    }
    const question = (await wait(true)).request;
    assert.equal(question.question, "ready?");
    await cli("thread", "answer", threadId, "ask-1", question.requestId, "yes");
    await wait(false);
    assert.match(await run("thread", "events", threadId), /Received yes/);
    const parked = await cli("thread", "prompt", threadId, "ask wait");
    assert.match(parked.turnId, /^cmd-/);
    assert.equal(parked.key, parked.turnId);
    await wait(true);
    await cli("thread", "steer", threadId, parked.turnId, "withdraw me");
    await cli("thread", "cancel", threadId, parked.turnId);
    assert.equal((await wait(false)).state.pending, null);
    await assert.rejects(run("thread", "cancel", threadId, parked.turnId), /StaleTurn/);
  },
);
