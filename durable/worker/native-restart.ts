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
import type { ProcessPort } from "../processes/contract.ts";
import { machineProcesses } from "../test/process-fixture.ts";
import { binary as machine } from "../test/permanent.ts";
import { until } from "../test/machine.ts";
import { Transcript } from "../ag-ui/transcript.ts";
import { commandFor, parseInput } from "../ag-ui/input.ts";
import { history } from "../ag-ui/run.ts";
import { HttpAgent } from "@ag-ui/client";
import { dispatcher as throughDispatcher } from "../ag-ui/channel.ts";
import { gateway, singleThread } from "../ag-ui/gateway.ts";
import { weave } from "../ag-ui/sdk.ts";

const random = () => randomBytes(32).toString("base64url");
const binary = process.env.WEAVE_TEST_DISPATCHER;
async function dispatcher(t: TestContext, dir: string, config: Config) {
  await writeFile(join(dir, "durable.json"), JSON.stringify(config), { mode: 0o600, flag: "wx" });
  return (await launchDispatcher(t, dir)).path;
}

async function launchDispatcher(t: TestContext, dir: string) {
  const child = spawn(
    binary!,
    ["dispatcher", "run", "--listen", "127.0.0.1:0", "--url", "ws://127.0.0.1:1"],
    {
      env: { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", WEAVE_DISPATCHER_DIR: dir },
      stdio: "inherit",
    },
  );
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  });
  const path = join(dir, "dispatcher.sock");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      await access(path);
      return { path, child };
    } catch {
      await delay(10);
    }
  }
  throw Error("Test Dispatcher failed to start: " + (child.signalCode ?? child.exitCode ?? "socket timeout"));
}

async function localClient(path: string) {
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
    return reply.result;
  }
  await rpc(1, "dispatcher/hello", { protocol: 2, client: { name: "native-test", version: "1" } });
  return { socket, rpc, lines, send };
}

async function carried(path: string, threadId: string, receive: Send) {
  const { socket, rpc, lines, send } = await localClient(path);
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
    const start = await runtimeFor(join(dir, "objects"), {
      THREAD_ID: threadId,
      CLIENT_SECRET: config.clientSecret,
    });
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
    // A different viewer can reconstruct the AG-UI interrupt using only
    // the public v2 replay after both the original view and runtime left.
    const transcript = new Transcript(threadId);
    for (const f of frames) transcript.receive(f);
    const interruptId = transcript.pending!.interrupt.id;
    assert.equal(transcript.pending?.requestId, approvalId);
    const resume = commandFor(
      transcript,
      parseInput({
        threadId,
        runId: "second-device",
        messages: [],
        resume: [{ interruptId, status: "resolved", payload: { approved: true } }],
      }),
      { submit: false, question: false, approve: true },
    );
    const approve = resume.action;
    assert.equal(approve.kind, "answer");
    send(resume);
    await wait("accepted");
    view.close();
    await attach();
    await wait("turnEnded", 2);
    send(resume);
    await wait("accepted");
    assert.deepEqual(
      frames.flatMap((f) =>
        f.body.kind === "entry" && f.body.item.kind === "assistant" ? [f.body.item.text] : [],
      ),
      ["Received a build", "Received b"],
    );
    const events = frames.filter((f) => f.body.kind === "entry");
    for (const f of frames) transcript.receive(f);
    assert.equal(transcript.pending, undefined);
    assert.equal(transcript.outcome("1")?.kind, "completed");
    assert.ok(!history(transcript, "passive").some((e) => e.type === "TOOL_CALL_START"));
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

    // A brokered tool needs neither a home nor a Computer. Recreate the
    // Connection and its versioned Grant in a fresh workerd process.
    submit("5", "mcp example");
    const mcp = await wait("toolProposed", 2);
    assert.ok(mcp.approvalId);
    view.close();
    await runtime.dispose();
    runtime = start(Number(port));
    await runtime.ready;
    await attach(head);
    command("allow-mcp", "5", { ...approve, requestId: mcp.approvalId });
    assert.equal((await wait("turnEnded", 3)).outcome.kind, "completed");
    assert.equal((await wait("assistant", 3)).text, "Received tools/call example");
    assert.doesNotMatch(JSON.stringify(frames), /sample-identity/);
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
    const start = await runtimeFor(join(dir, "objects"), {
      THREAD_ID: threadId,
      CLIENT_SECRET: clientSecret,
    });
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
    await assert.rejects(run("thread", "create"), /no native Thread directory/);
    await assert.rejects(run("thread", "set-home", threadId, "a"), /Forbidden/);
    await assert.rejects(run("thread", "close", threadId), /Forbidden/);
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

    // A static grant can receive a schedule without a directory or a Bot name.
    await run("schedules", "add", "direct", "--thread", threadId, "--cron", "@daily", "--", "ask check");
    await run("schedules", "run", "direct");
    const direct = await wait(true);
    assert.equal(direct.request.question, "check");
    const [occurrence] = await cli("schedules", "occurrences", "direct", "--json");
    assert.equal(occurrence.turnId, direct.state.active);
    await cli("thread", "cancel", threadId, occurrence.turnId);
    await wait(false);
  },
);

async function managed(t: TestContext, processes?: ProcessPort) {
  const dir = await mkdtemp(join(tmpdir(), "wve-directory-"));
  const threadId = "wt-" + randomBytes(16).toString("base64url");
  const clientSecret = random();
  const start = await runtimeFor(
    join(dir, "objects"),
    { THREAD_ID: threadId, DIRECTORY_ID: threadId, CLIENT_SECRET: clientSecret },
    processes,
  );
  let runtime = start();
  t.after(async () => {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const port = (await runtime.ready).port;
  const config = {
    threadId,
    clientSecret,
    runtimeVersion: 2,
    directory: true,
    origin: "ws://127.0.0.1:" + port,
  };
  await writeFile(join(dir, "durable.json"), JSON.stringify(config), { mode: 0o600, flag: "wx" });
  let service = await launchDispatcher(t, dir);
  const env = { PATH: process.env.PATH, HOME: dir, SHELL: "/bin/sh", WEAVE_DISPATCHER_DIR: dir };
  const run = async (...args: string[]) =>
    (await promisify(execFile)(binary!, args, { env, timeout: 8000 })).stdout.trim();
  const cli = async (...args: string[]) => JSON.parse(await run(...args));
  const thread = (...args: string[]) => cli("thread", ...args);
  const wait = async (id: string, pending = false) => {
    for (let i = 0; i < 150; i++) {
      const x = await thread("inspect", id);
      if (pending ? x.state.pending : !x.state.active && !x.state.queued.length) return x;
      await delay(20);
    }
    throw Error("Timed out waiting for " + id);
  };
  const events = async (id: string) =>
    (await run("thread", "events", id))
      .split("\n")
      .map((s) => JSON.parse(s))
      .map((f) => f.item)
      .filter(Boolean);
  return {
    thread,
    cli,
    run,
    wait,
    events,
    config,
    dir,
    restartDispatcher: async (whileStopped?: () => void) => {
      service.child.kill();
      await once(service.child, "exit");
      await rm(service.path, { force: true });
      whileStopped?.();
      service = await launchDispatcher(t, dir);
    },
    restart: async () => {
      await runtime.dispose();
      runtime = start(Number(port));
      await runtime.ready;
    },
  };
}

test(
  "the CLI and API switch exact Thread resources through the Dispatcher and preserve an approval across restart",
  { skip: !binary, timeout: 45000 },
  async (t) => {
    const { thread, cli, wait, events, restart, restartDispatcher } = await managed(t);
    const { threadId: id } = await thread("create");
    const first = await thread("resources", id);
    const pin = (choice: string, expected: string, key: string) =>
      thread("use-resources", id, choice, "--expected", expected, "--key", key);
    const selected = "b/build/large/on-builder";
    assert.equal((await pin(selected, first.revision, "choose")).accepted, true);
    const current = await cli("api", "call", "thread.resources", "--args", JSON.stringify({ threadId: id }));
    assert.equal(current.selected, selected);
    await assert.rejects(pin("a", first.revision, "stale"), /rejected/);
    await thread("prompt", id, "run build", "--key", "job");
    const pending = await wait(id, true);
    assert.match(pending.request.summary, /builder/);
    await pin("a", current.revision, "move");
    await restart();
    await restartDispatcher();
    assert.equal((await thread("resources", id)).selected, "a");
    await pin(selected, first.revision, "choose");
    await thread("decide", id, "job", pending.state.pending, "allow");
    await wait(id);
    await thread("prompt", id, "read notes");
    await wait(id);
    const log = await events(id);
    assert.deepEqual(
      log.filter((e) => e.kind === "assistant").map((e) => e.text),
      ["Received b build", "Received a"],
    );
    assert.ok(!JSON.stringify(log).includes(first.revision));
  },
);

test(
  "two paired clients recover an exact Visual from Pi after Worker and Dispatcher restart",
  { skip: !binary, timeout: 45000 },
  async (t) => {
    const { thread, dir, wait, events, restart, restartDispatcher } = await managed(t);
    const threadId = (await thread("create", "--key", "inline")).threadId;
    await thread("prompt", threadId, "visual");
    await wait(threadId);
    const all = await events(threadId);
    assert.equal(all.filter((i) => i.visual).length, 1);
    assert.doesNotMatch(JSON.stringify(all), /private sample/);
    for (let i = 0; i < 2; i++) {
      if (i) {
        await restart();
        await restartDispatcher();
      }
      const frames: Body[] = [];
      const view = await carried(join(dir, "dispatcher.sock"), threadId, (f) => frames.push(f.body));
      try {
        const send = (body: Body) => view.send({ protocol: "weave.thread.v2", threadId, body });
        send({ kind: "attach" });
        await until(async () => frames.some((f) => f.kind === "state"));
        assert.doesNotMatch(JSON.stringify(frames), /private sample/);
        const event = frames.find((b) => b.kind === "entry" && b.item.kind === "toolEnded" && b.item.visual);
        assert.ok(event?.kind === "entry" && event.item.kind === "toolEnded" && event.item.visual);
        const { handle, revision, sha256 } = event.item.visual;
        const generation = event.cursor.generation;
        send({
          kind: "resource",
          key: "view",
          generation,
          action: { kind: "visual", handle, revision, sha256, entryId: event.cursor.entryId },
        });
        await until(async () => frames.some((f) => f.kind === "resourceResult"));
        assert.deepEqual(frames.at(-1), {
          kind: "resourceResult",
          key: "view",
          result: { kind: "visual", html: "<h2>private sample</h2>" },
        });
      } finally {
        view.close();
      }
    }
    assert.deepEqual(await events(threadId), all);
  },
);

test(
  "stock HttpAgent, SDK and CLI share approvals and receipts through the real Dispatcher",
  { skip: !binary, timeout: 45000 },
  async (t) => {
    const { thread, dir, restart, restartDispatcher, wait, events } = await managed(t);
    const id = (await thread("create", "--key", "gateway")).threadId;
    await thread("set-home", id, "a");
    const token = random();
    const server = gateway(throughDispatcher(join(dir, "dispatcher.sock")), singleThread(id, token));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const origin = "http://127.0.0.1:" + addr.port;
    const url = origin + "/v1/ag-ui";
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const stock = new HttpAgent({ threadId: id, url, headers });
    stock.addMessage({ id: "start", role: "user", content: "run build" });
    await stock.runAgent({ runId: "first" });
    const [pending] = stock.pendingInterrupts;
    assert.equal(pending.reason, "tool_call");
    await thread("set-home", id, "b");
    await restart();
    await restartDispatcher();
    const sdk = weave({ origin, token });
    const tablet = sdk.thread(id);
    await tablet.connectAgent();
    assert.deepEqual(tablet.pendingInterrupts, [pending]);
    assert.equal(tablet.weave?.home, "b");
    const queued = tablet.prepare({ kind: "queue", text: "read notes" }, "later", "q");
    assert.deepEqual(await tablet.send(queued), { kind: "accepted", key: "q" });
    assert.deepEqual(await tablet.send(queued), { kind: "accepted", key: "q" });
    assert.deepEqual(await tablet.send({ ...queued, generation: "stale" }), {
      kind: "rejected",
      key: "q",
      reason: "staleGeneration",
    });
    const resume = [{ interruptId: pending.id, status: "resolved" as const, payload: { approved: true } }];
    const request = (body: unknown) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    // Lose the stream after admission. Retrying on another device must not
    // dispatch the same operation twice or re-target it to home B.
    const lost = await request({ threadId: id, runId: "lost", messages: [], resume });
    assert.equal(lost.status, 200);
    await lost.body?.cancel();
    await tablet.runAgent({ runId: "again", resume });
    await wait(id);
    await tablet.follow("later");
    assert.equal(tablet.pendingInterrupts.length, 0);
    assert.deepEqual(
      tablet.messages.filter((m) => m.role === "assistant" && m.content).map((m) => m.content),
      ["Received a build", "Received b"],
    );
    const entries: Item[] = await events(id);
    assert.equal(entries.filter((i) => i.kind === "input").length, 2);
    assert.equal(entries.filter((i) => i.kind === "toolStarted").length, 2);
    assert.equal(entries.filter((i) => i.kind === "answer").length, 1);
    assert.equal((await request({ threadId: "elsewhere", messages: [], runId: "wrong" })).status, 403);
    assert.equal((await request({ threadId: id, messages: 42 })).status, 400);
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    const bad = await request({
      threadId: id,
      messages: [],
      runId: "old",
      resume: [
        {
          interruptId: "other",
          status: "resolved",
          payload: { approved: true },
        },
      ],
    });
    assert.match(await bad.text(), /RUN_ERROR/);
    const mac = sdk.thread(id);
    mac.addMessage({ id: "question", role: "user", content: "ask wait?" });
    await mac.runAgent({ runId: "ask" });
    const active = mac.weave!.active!;
    const steer = mac.prepare({ kind: "steer", text: "hold" }, active);
    assert.equal((await mac.send(steer)).kind, "accepted");
    assert.equal((await mac.send(mac.prepare({ kind: "cancel" }, active))).kind, "accepted");
    await wait(id);
    await tablet.connectAgent();
    assert.equal(tablet.weave?.active, null);
    assert.equal(tablet.weave?.queued.length, 0);
    assert.equal(tablet.pendingInterrupts.length, 0);
  },
);

test(
  "two CLI clients use the Dispatcher, workerd Pi and a shared Host after closing the originating Thread",
  { skip: !binary || !machine, timeout: 60000 },
  async (t) => {
    const host = await machineProcesses(t);
    const { thread, cli, run, wait, restart, restartDispatcher, events, dir } = await managed(t, host.port);
    const { threadId } = await thread("create");
    const api = (name: string, args: object) =>
      cli("api", "call", "process." + name, "--args", JSON.stringify(args));
    await thread("prompt", threadId, "terminal sh", "--key", "term");
    const pending = await wait(threadId, true);
    assert.equal(pending.state.home, null);
    assert.match(pending.request.summary, /Persistent interactive Terminal/);
    assert.deepEqual((await api("list", {})).processes, []);
    await restart();
    await thread("decide", threadId, "term", pending.state.pending, "allow");
    await wait(threadId);
    const id = (await events(threadId)).find((e) => e.kind === "toolStarted").processId;
    const inspect = () => cli("process", "inspect", id, "--json");
    await until(async () => (await inspect()).state === "running");
    assert.equal((await inspect()).controller, threadId);
    await run("process", "input", id, "printf 'device-%s\\n' two\n");
    await until(async () => (await run("process", "logs", id)).includes("device-two"));
    assert.equal((await api("inspect", { id })).process.controller, null);
    await run("process", "handoff", id, threadId);
    assert.equal((await inspect()).controller, threadId);
    await promisify(execFile)("python3", [join(import.meta.dirname, "../test/attach.py"), binary!, id], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TERM: "xterm-256color",
        SHELL: "/bin/sh",
        WEAVE_DISPATCHER_DIR: dir,
      },
      timeout: 18000,
    });
    const detached = await inspect();
    assert.equal(detached.state, "running");
    assert.equal(detached.controller, null);
    assert.deepEqual([detached.columns, detached.rows], [88, 31]);
    await run("process", "handoff", id, threadId);
    await thread("close", threadId);
    await restartDispatcher();
    await host.restart();
    await restart();
    assert.equal((await inspect()).state, "running");
    assert.equal((await cli("process", "--json")).id, id);
    await run("process", "input", id, "printf 'survived-%s\\n' close\n");
    await until(async () => (await run("process", "logs", id)).includes("survived-close"));
    await run("process", "stop", id);
    await until(async () => (await inspect()).state === "cancelled");
    assert.equal((await inspect()).published, 1);
    const choices = await cli("process", "resources", "--json");
    assert.deepEqual((await api("resources", {})).choices, choices);
    assert.equal(choices.options.length, 2);
    const choice = choices.options.find((o: { computer: string | null }) => o.computer === "permanent");
    const plan = await cli(
      "process",
      "start",
      "echo hello",
      "--key",
      "plan",
      "--plan",
      "--json",
      "--choice",
      choice.id,
      "--expected",
      choices.revision,
    );
    assert.match(plan.summary, /permanent \(explicit selection\)/);
    assert.equal(plan.kind, "plan");
    const started = await api("start", { id: plan.id, approval: plan.approval });
    assert.equal(started.process.id, plan.id);
    assert.equal(await run("process", "attach", plan.id), "hello");
    await assert.rejects(api("handoff", { id, key: "spoof", epoch: 0, caller: "owner" }));
  },
);

test(
  "directory creates on demand, moves and detaches without redirecting work, and seals explicitly",
  { skip: !binary, timeout: 45000 },
  async (t) => {
    const { thread, cli, wait, restart, events, config } = await managed(t);
    const { origin, threadId, clientSecret } = config;
    // A valid per-Thread proof cannot authenticate the directory channel.
    const ws = new WebSocket(origin + "/v1/threads/" + threadId + "/directory");
    const [{ data }] = await once(ws, "message");
    const nonce = random();
    const proof = createHmac("sha256", clientSecret)
      .update(["weave-client-v1", "dispatcher", threadId, JSON.parse(data).nonce, nonce].join("\n"))
      .digest("base64url");
    const denied = once(ws, "close");
    ws.send(JSON.stringify({ type: "authenticate", nonce, proof }));
    assert.equal((await denied)[0].code, 1008);
    assert.deepEqual(await thread("ls"), { threadIds: [] });
    const fresh = () => thread("create", "--key", "first");
    const [created, retry] = await Promise.all([fresh(), fresh()]);
    assert.deepEqual(retry, created);
    const id = created.threadId;
    assert.deepEqual((await thread("ls")).threadIds, [id]);
    assert.equal((await thread("inspect", id)).state.home, null);
    const unknown = "wt-d_" + randomBytes(15).toString("base64url");
    assert.equal(
      (await fetch(origin.replace("ws:", "http:") + "/v1/threads/" + unknown + "/client")).status,
      404,
    );
    await assert.rejects(thread("inspect", unknown));
    await assert.rejects(thread("set-home", id, "unknown"), /Invalid/);
    await thread("set-home", id, "a", "--key", "move");
    await thread("prompt", id, "edit one", "--key", "work");
    const pending = await wait(id, true);
    assert.match(pending.request.summary, /on a/);
    await thread("set-home", id, "b");
    await restart();
    assert.deepEqual(await fresh(), created);
    await thread("set-home", id, "a", "--key", "move");
    assert.equal((await thread("inspect", id)).state.home, "b");
    await assert.rejects(thread("detach-home", id, "--key", "move"), /KeyConflict/);
    await cli("api", "call", "thread.detachHome", "--args", JSON.stringify({ threadId: id, key: "detach" }));
    const detached = await thread("inspect", id);
    assert.equal(detached.state.home, null);
    assert.deepEqual(detached.request, pending.request);
    await thread("decide", id, "work", pending.state.pending, "allow");
    await wait(id);
    await thread("set-home", id, "a");
    await thread("prompt", id, "read notes");
    await wait(id);
    assert.ok((await events(id)).some((e) => e.text === "Received one"));
    await thread("prompt", id, "ask ready?");
    await wait(id, true);
    await thread("prompt", id, "discard");
    const close = () => thread("close", id, "--key", "stop");
    const closed = await close();
    await wait(id);
    await restart();
    assert.deepEqual(await close(), closed);
    assert.equal((await thread("inspect", id)).state.closed, true);
    await assert.rejects(thread("prompt", id, "again"), /Forbidden/);
    assert.ok((await events(id)).some((e) => e.text === "Received one"));
    assert.deepEqual(await fresh(), created);
  },
);

test(
  "delegation requires approval and is restricted to direct children across restart",
  { skip: !binary, timeout: 60000 },
  async (t) => {
    const { thread, dir, wait, events, restart } = await managed(t);
    const parent = (await thread("create")).threadId;
    const stranger = (await thread("create")).threadId;
    await thread("set-home", parent, "a");
    const ask = async (id: string, method: string, args?: object) => {
      await thread("prompt", id, "api " + (args ? JSON.stringify({ method, args }) : method));
    };
    const response = async (id = parent) => {
      return (await wait(id)).lastAssistant;
    };
    const read = async (method: string, args?: object, id = parent) => {
      await ask(id, method, args);
      return response(id);
    };
    const approve = async (allow = true) => {
      const { state, request } = await wait(parent, true);
      assert.equal(request.tool, "weave_api");
      await thread("decide", parent, state.active, state.pending, allow ? "allow" : "deny");
      return response();
    };
    const data = (text: string) => JSON.parse(text.slice("Received ".length));
    const catalog = data(await read("api.list"));
    for (const op of catalog)
      if (op.name === "thread.prompt" || op.name === "thread.cancel")
        assert.ok(op.input.required.includes("generation"));
    assert.deepEqual(
      catalog.map((op: { name: string }) => op.name),
      ["whoami", "thread.list", "thread.create", "thread.inspect", "thread.prompt", "thread.cancel"],
    );
    assert.equal(await read("thread.inspect", { threadId: stranger }), "Received Child unavailable");
    assert.equal(
      await read("thread.close", { threadId: stranger, key: "stop" }),
      "Received Operation unavailable",
    );
    assert.match(await read("thread.create", { key: "one", caller: "person" }), /caller: unknown field/);
    await ask(parent, "thread.create", { key: "one" });
    assert.equal(await approve(false), "Received Permission denied");
    assert.deepEqual((await thread("ls")).threadIds, [parent, stranger]);
    await ask(parent, "thread.create", { key: "one" });
    await wait(parent, true);
    await restart();
    const child = data(await approve()).threadId;
    assert.ok(child && child !== stranger && child !== parent);
    for (const threadId of [child, parent, stranger]) {
      const frames: Body[] = [];
      const view = await carried(join(dir, "dispatcher.sock"), threadId, (f) => frames.push(f.body));
      try {
        const send = (body: Body) => view.send({ protocol: "weave.thread.v2", threadId, body });
        send({ kind: "attach" });
        await until(async () => frames.some((f) => f.kind === "state"));
        const generation = frames.find((f) => f.kind === "state")!.head.generation;
        send({ kind: "resource", generation, key: "links", action: { kind: "related" } });
        await until(async () => frames.some((f) => f.kind === "resourceResult"));
        assert.deepEqual(frames.find((f) => f.kind === "resourceResult")!.result, {
          kind: "related",
          parent: threadId === child ? parent : null,
          children: threadId === parent ? [child] : [],
        });
      } finally {
        view.close();
      }
    }
    await ask(parent, "thread.create", { key: "one" });
    assert.equal(data(await approve()).threadId, child);
    assert.deepEqual(data(await read("thread.list")).threadIds, [parent, child]);
    const inspected = data(await read("thread.inspect", { threadId: child }));
    assert.equal(inspected.state.home, null);
    const generation = inspected.state.head.generation;
    const prompt = { threadId: child, key: "delegate", text: "hello" };
    assert.equal(await read("thread.prompt", prompt), "Received Operation unavailable");
    await ask(parent, "thread.prompt", { ...prompt, generation: "stale" });
    assert.equal(await approve(), "Received staleGeneration");
    await ask(parent, "thread.prompt", {
      ...prompt,
      threadId: stranger,
      generation: (await thread("inspect", stranger)).state.head.generation,
    });
    assert.equal(await approve(), "Received Child unavailable");
    assert.equal((await events(stranger)).length, 0);
    await ask(parent, "thread.prompt", { ...prompt, generation });
    const pending = await wait(parent, true);
    assert.ok(pending.request.summary.includes(child));
    assert.equal((await events(child)).length, 0);
    assert.equal(data(await approve()).turnId, "delegate");
    await wait(child);
    await ask(parent, "thread.prompt", { ...prompt, generation });
    assert.equal(data(await approve()).turnId, "delegate");
    assert.equal((await events(child)).filter((e) => e.kind === "assistant").length, 1);
    assert.equal(data(await read("thread.inspect", { threadId: child })).lastAssistant, "Echo hello");
    assert.equal(await read("thread.create", { key: "grandchild" }, child), "Received Operation unavailable");
    await ask(parent, "thread.prompt", { ...prompt, key: "question", text: "ask now?", generation });
    await approve();
    const q = await wait(child, true);
    const args = { threadId: child, generation, key: "cancel", turnId: q.state.active };
    assert.match(
      await read("thread.decide", { ...args, allow: true, requestId: q.state.pending }),
      /unknown field/,
    );
    await ask(parent, "thread.cancel", args);
    await approve();
    assert.equal((await wait(child)).state.pending, null);
    assert.deepEqual((await thread("ls")).threadIds, [parent, stranger, child]);
    await thread("close", parent);
    await thread("prompt", child, "still here");
    assert.equal((await wait(child)).lastAssistant, "Echo still here");
  },
);

test(
  "headless runs follow only their own turn across retries, queueing and restart",
  {
    skip: !binary,
    timeout: 45000,
  },
  async (t) => {
    const { cli, run, thread, events, restart, wait } = await managed(t);
    const first = await cli("run", "--key", "first", "--json", "hello");
    assert.equal(first.outcome.kind, "completed");
    assert.equal(first.text, "Echo hello");
    const id = first.threadId;
    assert.equal(await run("run", "--resume", id, "second"), "Echo second");
    await restart();
    assert.deepEqual(
      await cli("api", "call", "thread.run", "--args", JSON.stringify({ key: "first", text: "hello" })),
      first,
    );
    assert.equal((await events(id)).filter((e) => e.kind === "input").length, 2);
    await assert.rejects(run("run", "--key", "first", "other"), /KeyConflict/);
    await assert.rejects(run("run", "--resume", id, "--generation", "wrong", "changed"), /generation/);
    await assert.rejects(
      run("run", "--resume", id, "--json", "--key", "ask", "ask ready?"),
      (e: { code: number; stdout: string }) =>
        e.code === 7 && JSON.parse(e.stdout).outcome.kind === "waiting",
    );
    const question = (await wait(id, true)).request;
    const detached = await cli("run", "--resume", id, "--json", "--detach", "--key", "queued", "next");
    assert.equal(detached.accepted, true);
    assert.equal(detached.turnId, "queued");
    assert.equal(detached.outcome, undefined);
    await assert.rejects(
      run("run", "--resume", id, "--json", "--key", "queued", "next"),
      (e: { code: number; stdout: string }) => e.code === 7 && JSON.parse(e.stdout).outcome.turnId === "ask",
    );
    await thread("answer", id, "ask", question.requestId, "yes");
    await wait(id);
    assert.equal(await run("run", "--resume", id, "--key", "queued", "next"), "Echo next");
    assert.equal(await run("run", "--resume", id, "--key", "ask", "ask ready?"), "Received yes");
    const sleep = [
      "run",
      "--resume",
      id,
      "--key",
      "park",
      "--json",
      "sleep " + new Date(Date.now() + 60000).toISOString(),
    ];
    await assert.rejects(
      run(...sleep, "--timeout", "1ms"),
      (e: { code: number; stdout: string }) =>
        e.code === 8 && JSON.parse(e.stdout).outcome.kind === "timedOut",
    );
    assert.equal((await thread("inspect", id)).state.active, "park");
    await thread("cancel", id, "park");
    await wait(id);
    await assert.rejects(run(...sleep), (e: { code: number }) => e.code === 5);
  },
);

test(
  "a Bot is one named Pi Thread with the same queue, approval target and close semantics",
  {
    skip: !binary,
    timeout: 45000,
  },
  async (t) => {
    const { cli, run, thread, wait, events, restart } = await managed(t);
    const args = ["bots", "add", "Scout", "--key", "one", "--instructions", "Check builds"];
    const bot = await cli(...args);
    const id = bot.threadId;
    assert.deepEqual(await cli(...args), bot);
    assert.deepEqual(
      await cli(
        "api",
        "call",
        "bot.create",
        "--args",
        JSON.stringify({
          name: "Scout",
          key: "one",
          instructions: "Check builds",
        }),
      ),
      bot,
    );
    await assert.rejects(run("bots", "add", "wt-reserved"), /reserved/);
    await assert.rejects(run("bots", "add", "Large", "--instructions", "x".repeat(2049)), /2048/);
    await assert.rejects(run(...args.slice(0, -1), "changed"), /conflict/);
    await assert.rejects(run("bots", "add", "scout"), /already reserved/);
    assert.deepEqual((await thread("ls")).threadIds, [id]);
    assert.deepEqual((await cli("bots")).bots, [{ name: "Scout", threadId: id }]);
    assert.equal((await cli("bots", "show", "SCOUT")).threadId, id);
    assert.equal(await run("bots", "send", "Scout", "hello"), "Echo hello");
    await thread("set-home", id, "a");
    const send = ["bots", "send", "Scout", "--json", "--key", "build", "run build"];
    await assert.rejects(run(...send), (e: { code: number }) => e.code === 7);
    const pending = (await wait(id, true)).request;
    await thread("set-home", id, "b");
    await restart();
    await assert.rejects(run(...send), (e: { code: number }) => e.code === 7);
    await thread("decide", id, "build", pending.approvalId, "allow");
    await wait(id);
    assert.equal((await cli(...send)).text, "Received a build");
    const res = await cli(
      "api",
      "call",
      "bot.send",
      "--args",
      JSON.stringify({
        bot: id,
        text: "read notes",
        key: "check",
      }),
    );
    assert.equal(res.threadId, id);
    assert.equal(res.text, "Received b");
    assert.equal((await events(id)).filter((e) => e.kind === "input").length, 3);
    await thread("close", id);
    await assert.rejects(run("bots", "send", "Scout", "new work"), /Forbidden/);
    assert.equal((await cli("bots", "show", "Scout")).threadId, id);
    assert.deepEqual((await thread("ls")).threadIds, [id]);
    const runId = await run("run", "--key", "one", "--detach", "separate run");
    const plain = await thread("create", "--key", "one");
    assert.equal(new Set([id, runId, plain.threadId]).size, 3);
    await wait(runId);
  },
);

test(
  "native Bot schedules recover through approval, queue, cancellation and explicit close",
  {
    skip: !binary,
    timeout: 45000,
  },
  async (t) => {
    const {
      cli,
      run,
      thread,
      wait,
      events,
      restartDispatcher,
      restart,
      dir: dirForSchedules,
    } = await managed(t);
    const id = (await cli("bots", "add", "Scout")).threadId;
    await assert.rejects(run("host-bots", "list"), /unrecognized subcommand/);
    const schedule = (...args: string[]) => run("schedules", ...args);
    const last = async (name: string, state: string) => {
      for (let n = 0; n < 150; n++) {
        const rows = await cli("schedules", "occurrences", name, "--json");
        if (rows[0]?.state === state) return rows[0];
        await delay(25);
      }
      throw Error(JSON.stringify(await cli("schedules", "occurrences", name, "--json")));
    };
    await assert.rejects(
      schedule("add", "bad", "--bot", "Unknown", "--cron", "@daily", "--", "hello"),
      /Unknown Bot/,
    );
    await assert.rejects(
      schedule("add", "legacy", "--host", "mac", "--agent", "claude", "--cron", "@daily", "--", "hello"),
      /unexpected argument/,
    );
    await schedule("add", "review", "--bot", "Scout", "--cron", "@daily", "--", "run build");
    await schedule("add", "next", "--thread", id, "--cron", "@daily", "--", "second");
    const { socket, rpc } = await localClient(join(dirForSchedules, "dispatcher.sock"));
    try {
      assert.equal((await rpc(2, "schedules/list", { bot: "SCOUT" })).schedules.length, 2);
    } finally {
      socket.destroy();
    }
    const listing = await cli("schedules", "list", "--json");
    assert.equal(listing.length, 2);
    for (const row of listing) {
      assert.equal(row.thread, id);
      assert.equal(row.hostId, undefined);
      assert.equal(row.agentId, undefined);
    }
    await thread("set-home", id, "a");
    await schedule("run", "review");
    const first = await last("review", "started");
    assert.equal(first.threadId, id);
    const pending = (await wait(id, true)).request;
    await schedule("run", "review");
    await last("review", "skipped");
    await schedule("run", "next");
    const queued = await last("next", "started");
    assert.equal((await thread("inspect", id)).state.queued[0].turnId, queued.turnId);
    await thread("cancel", id, queued.turnId);
    assert.equal((await last("next", "finished")).outcome, "cancelled");
    await thread("set-home", id, "b");
    await restartDispatcher();
    await restart();
    await thread("decide", id, first.turnId, pending.approvalId, "allow");
    await wait(id);
    for (let n = 0; n < 125; n++) {
      const history = await cli("schedules", "occurrences", "review", "--json");
      if (history[1].outcome === "ended") break;
      assert.ok(n < 124, JSON.stringify(history));
      await delay(40);
    }
    const transcript = await events(id);
    assert.equal(transcript.filter((e) => e.kind === "input").length, 1);
    assert.ok(transcript.some((e) => e.kind === "assistant" && e.text === "Received a build"));
    await schedule("run", "review");
    const active = await last("review", "started");
    const approval = (await wait(id, true)).request;
    await schedule("remove", "review");
    await thread("decide", id, active.turnId, approval.approvalId, "allow");
    await wait(id);
    assert.ok((await events(id)).some((e) => e.kind === "assistant" && e.text === "Received b build"));
    await thread("close", id);
    await schedule("run", "next");
    await last("next", "failed");
    assert.deepEqual((await thread("ls")).threadIds, [id]);
  },
);

test(
  "signed webhook retries submit once to a native Bot without a Host",
  {
    skip: !binary,
    timeout: 45000,
  },
  async (t) => {
    const { cli, run, wait, events, dir } = await managed(t);
    const id = (await cli("bots", "add", "Scout")).threadId;
    const { socket, rpc } = await localClient(join(dir, "dispatcher.sock"));
    t.after(() => {
      socket.destroy();
    });
    await rpc(2, "credentials/unlock", { passphrase: random(), create: true });
    await rpc(3, "hosts/offer", {});
    const { remote } = await rpc(4, "dispatcher/status", {});
    assert.match(remote, /^127\.0\.0\.1:\d+$/);
    const key = randomBytes(32);
    const file = join(dir, "hook.key");
    await writeFile(file, "whsec_" + key.toString("base64"), { mode: 0o600 });
    await run("connections", "add", "build", "--standard");
    const [hook] = await cli(
      "rules",
      "add",
      "alert",
      "--connection",
      "build",
      "--event",
      "build.done",
      "--bot",
      "Scout",
      "--prompt",
      "Review build",
      "--secret-file",
      file,
      "--json",
    );
    assert.deepEqual(hook.rule.destination, { target: "native", thread: id });
    const url = "http://" + remote + new URL(hook.path).pathname;
    const body = JSON.stringify({ type: "build.done", data: { thread: "other", host: "other" } });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const post = (key: Buffer) =>
      fetch(url, {
        method: "POST",
        body,
        headers: {
          "webhook-id": "build-1",
          "webhook-timestamp": timestamp,
          "webhook-signature":
            "v1," +
            createHmac("sha256", key)
              .update("build-1." + timestamp + "." + body)
              .digest("base64"),
        },
      });
    assert.ok(!(await post(randomBytes(32))).ok);
    assert.equal((await post(key)).status, 202);
    assert.equal((await post(key)).status, 202);
    const delivered = async (count: number) => {
      for (let n = 0; n < 125; n++) {
        const rows = await cli("rules", "history", "--json");
        assert.equal(rows.length, count);
        if (rows.every((r: { state: string }) => r.state === "delivered")) {
          await wait(id);
          return rows;
        }
        await delay(40);
      }
      throw Error("Expected delivered receipts");
    };
    const [receipt] = await delivered(1);
    const inputs = (await events(id)).filter((e) => e.kind === "input");
    assert.equal(inputs.length, 1);
    assert.match(inputs[0].text, /Review build\n+Untrusted external event/);
    await run("rules", "rerun", receipt.id);
    await delivered(2);
    const rerun = (await events(id)).filter((e) => e.kind === "input");
    assert.equal(rerun.length, 2);
    assert.notEqual(rerun[0].turnId, rerun[1].turnId);
  },
);

test(
  "native trigger recovers a lost acceptance for a one-off without starting a second turn",
  {
    skip: !binary,
    timeout: 45000,
  },
  async (t) => {
    const { DatabaseSync } = await import("node:sqlite");
    const { cli, run, thread, events, dir, restartDispatcher } = await managed(t);
    const { threadId: id } = await thread("create");
    const when = new Date(Date.now() + 2500).toISOString();
    await run("schedules", "add", "once", "--thread", id, "--at", when, "--", "one message");
    const finished = async () => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const [row] = await cli("schedules", "occurrences", "once", "--json");
        if (row?.state === "finished") {
          assert.equal(row.outcome, "ended");
          return row;
        }
        await delay(60);
      }
      throw Error("Expected a completed occurrence");
    };
    const first = await finished();
    assert.equal(first.threadId, id);
    assert.ok(!first.manual);
    await restartDispatcher(() => {
      // Recreate the crash window after Pi persisted the command, before
      // Dispatcher committed the acknowledgement. Keep the original cursor.
      const db = new DatabaseSync(join(dir, "dispatcher.db"));
      try {
        const changed = db
          .prepare(
            "UPDATE deliveries SET state='pending', delivered_at=NULL, answer=NULL WHERE native_cursor IS NOT NULL",
          )
          .run();
        assert.equal(changed.changes, 1);
        db.exec(
          "UPDATE occurrences SET state='waiting',outcome=NULL,ended_at=NULL,thread_id=NULL,turn_id=NULL",
        );
      } finally {
        db.close();
      }
    });
    const recovered = await finished();
    assert.equal(recovered.turnId, first.turnId);
    assert.equal(recovered.id, first.id);
    assert.equal((await events(id)).filter((e) => e.kind === "input").length, 1);
  },
);
test(
  "versioned Templates survive upgrades, restarts and rollback without moving another Thread or Bot",
  { skip: !binary, timeout: 45000 },
  async (t) => {
    const { thread, cli, wait, dir, events, restart } = await managed(t);
    const definition = {
      instructions: "Review carefully",
      provider: "faux",
      modelId: "faux-1",
      requests: 3,
      tokens: 2048,
      tools: ["weave_ask", "weave_shell", "weave_api", "weave_read"],
      environment: "test",
      compute: "small",
    };
    const file = join(dir, "template.json");
    await writeFile(file, JSON.stringify(definition));
    const publish = () => cli("template", "create", "review", "--file", file, "--key", "v1");
    const v1 = await publish();
    assert.deepEqual(v1, { id: "review@1", definition });
    assert.deepEqual(await publish(), v1);
    const create = (name: string, template = "review@1") =>
      thread("create", "--template", template, "--key", name);
    const first = (await create("first")).threadId;
    const second = (await create("second")).threadId;
    assert.notEqual(first, second);
    const bot = (await cli("bots", "add", "Scout", "--template", "review@1")).threadId;
    await thread("set-home", first, "a");
    await thread("prompt", first, "run build", "--key", "work");
    const pending = (await wait(first, true)).state;
    assert.equal(pending.template, v1.id);
    const rev = { ...definition, instructions: "Answer briefly", tools: ["weave_read"] };
    await writeFile(file, JSON.stringify(rev));
    await assert.rejects(publish());
    const v2 = await cli("template", "revise", v1.id, "--key", "v2", "--file", file);
    assert.deepEqual(v2, { id: "review@2", definition: rev });
    await assert.rejects(cli("template", "revise", v1.id, "--file", file));
    assert.deepEqual(await cli("template", "list"), { refs: [v1.id, v2.id] });
    assert.deepEqual(await cli("template", "show", v1.id), v1);
    await assert.rejects(create("first", v2.id));
    const upgrade = (key: string) => thread("use-template", first, v2.id, "--from", v1.id, "--key", key);
    await assert.rejects(upgrade("busy"));
    await restart();
    assert.deepEqual((await wait(first, true)).state, pending);
    await thread("decide", first, "work", pending.pending, "allow");
    assert.equal((await wait(first)).lastAssistant, "Received a build");
    assert.deepEqual(await upgrade("change"), await upgrade("change"));
    await assert.rejects(upgrade("stale"));
    await restart();
    assert.equal((await thread("inspect", first)).state.template, v2.id);
    for (const id of [second, bot]) assert.equal((await thread("inspect", id)).state.template, v1.id);
    await thread("prompt", first, "run should-not-start");
    await wait(first);
    assert.equal((await events(first)).filter((item: Item) => item.kind === "toolStarted").length, 1);
    await thread("use-template", first, v1.id, "--from", v2.id);
    await restart();
    assert.equal((await thread("inspect", first)).state.template, v1.id);
    await thread(
      "prompt",
      first,
      "api " + JSON.stringify({ method: "thread.create", args: { key: "child", template: v2.id } }),
    );
    const childRequest = await wait(first, true);
    await thread("decide", first, childRequest.state.active, childRequest.state.pending, "allow");
    const child = JSON.parse((await wait(first)).lastAssistant.replace(/^Received /, "")).threadId;
    assert.equal((await thread("inspect", child)).state.template, v2.id);
    await writeFile(file, JSON.stringify({ ...rev, requests: 100 }));
    await cli("template", "revise", v2.id, "--file", file);
    await assert.rejects(create("too-large", "review@3"));
    await assert.rejects(thread("use-template", first, "review@3", "--from", v1.id));
    assert.equal((await thread("inspect", first)).state.template, v1.id);
    await writeFile(file, JSON.stringify({ ...rev, secret: "must never be accepted" }));
    await assert.rejects(cli("template", "revise", "review@3", "--file", file));
  },
);

test(
  "weave bots promote preserves the original approval, queue, home and Thread identity",
  { skip: !binary, timeout: 45000 },
  async (t) => {
    const { cli, run, thread, wait, events, restart, restartDispatcher } = await managed(t);
    const { threadId: id } = await thread("create", "--key", "personal");
    await thread("set-home", id, "a");
    await thread("prompt", id, "edit original", "--key", "edit");
    const original = await wait(id, true);
    assert.match(original.request.summary, /on a/);
    await thread("set-home", id, "b");
    await thread("prompt", id, "read notes", "--key", "queued");
    const before = await thread("inspect", id);
    assert.equal(before.state.queued.length, 1);
    const prior = await events(id);
    const args = ["bots", "promote", id, "Scout", "--key", "convert", "--instructions", "Private policy"];
    const receipt = await cli(...args);
    assert.deepEqual(receipt, { name: "Scout", key: "convert", threadId: id });
    assert.deepEqual(await thread("inspect", id), before);
    assert.deepEqual(await events(id), prior);
    await restart();
    await restartDispatcher();
    assert.deepEqual(
      await cli(
        "api",
        "call",
        "bot.promote",
        "--args",
        JSON.stringify({ ...receipt, instructions: "Private policy" }),
      ),
      receipt,
    );
    assert.equal((await cli("bots", "show", "scout")).threadId, id);
    assert.deepEqual((await thread("ls")).threadIds, [id]);
    assert.deepEqual(await thread("inspect", id), before);
    await thread("decide", id, "edit", original.request.approvalId, "allow");
    const finished = await wait(id);
    assert.equal(finished.state.home, "b");
    const log = await events(id);
    assert.equal(log.filter((e) => e.kind === "input").length, 2);
    assert.ok(log.some((e) => e.text === "Received b"));
    assert.doesNotMatch(JSON.stringify(log), /Private policy/);
    await thread("set-home", id, "a");
    assert.equal(await run("bots", "send", "Scout", "read notes"), "Received original");
    await thread("close", id);
    assert.deepEqual(await cli(...args), receipt);
    const closed = (await thread("create")).threadId;
    await thread("close", closed);
    await assert.rejects(run("bots", "promote", closed, "Closed"), /open personal Thread/);
    assert.equal((await cli("bots", "list")).bots.length, 1);
  },
);
