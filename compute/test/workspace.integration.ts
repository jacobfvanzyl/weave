// Run only from the optional adapter's suite. This is also a test of the
// module boundary: neither CLI nor MCP imports the actual adapter.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const binary = process.env.COMPUTE_BINARY ?? resolve(import.meta.dirname, "../cli/target/debug/compute");
const workspace = {
  module: process.env.DIRECT_MODULE!,
  options: { binary: process.env.PANDOFS_ATTACH!, trustedLocal: true },
};

async function setup(t: TestContext, authority?: string) {
  const base = realpathSync(mkdtempSync("/tmp/direct-"));
  const cwd = join(base, "folder"),
    home = join(base, "control");
  mkdirSync(cwd);
  mkdirSync(home, { mode: 0o700 });
  const env = { HOME: home, COMPUTE_HOME: home, PATH: process.env.PATH! };
  const start = async () => {
    const server = spawn(binary, ["serve"], { env, cwd, stdio: ["ignore", "inherit", "inherit"] });
    const exit = once(server, "exit");
    for (let i = 0; !existsSync(join(home, "controller")) && i < 400 && server.exitCode === null; i++)
      await delay(10);
    assert.ok(existsSync(join(home, "controller")));
    return async () => {
      server.kill("SIGTERM");
      await exit;
    };
  };
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      computers: [{ kind: "local", id: "desk" }],
      workspace: { ...workspace, options: { ...workspace.options, authority } },
    }),
    { mode: 0o600 },
  );
  let close = await start();
  const client = new Client({ name: "direct-fixture", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await close();
    rmSync(base, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({ command: binary, args: ["mcp", "--here"], cwd, env }));
  async function call(name: string, args: object) {
    const r = await client.callTool({ name: "compute_" + name, arguments: { ...args } });
    assert.ok(!r.isError, JSON.stringify(r));
    return r.structuredContent as any;
  }
  function cli(status: number, ...args: string[]) {
    const r = spawnSync(binary, ["--json", ...args], { env, cwd, encoding: "utf8", timeout: 18000 });
    assert.equal(r.status, status, r.stderr + " / " + r.stdout);
    return JSON.parse(r.stdout);
  }
  const restart = async () => {
    await close();
    close = await start();
  };
  const write = (file: string, body: string) => writeFileSync(join(cwd, file), body);
  const read = (file: string) => readFileSync(join(cwd, file), "utf8");
  return { call, cli, cwd, home, read, write, restart, env };
}
test("CLI, daemon restart and independent MCP caller agree on failure and the returned directory", async (t) => {
  const { cli, call, write, read, restart, home } = await setup(t);
  write("source", "cold");
  write(".env", "do not transfer");
  const first = cli(
    7,
    "exec",
    "desk",
    "--here",
    "--key",
    "a",
    "--",
    "/bin/sh",
    "-ec",
    "test ! -e .env; cat source >> out; exit 7",
  );
  assert.equal(first.files.state, "applied");
  assert.equal(first.info.revision, null);
  assert.ok(first.files.transferred > 0);
  assert.equal(read("out"), "cold");
  await restart();
  assert.equal((await call("status", { id: first.info.id })).info.exitCode, 7);
  const check = await call("exec", {
    computer: "desk",
    here: true,
    key: "b",
    argv: ["cat", "out"],
    waitMs: 10000,
  });
  const second = cli(0, "follow", check.info.id);
  assert.equal(second.files.state, "unchanged");
  assert.equal(second.files.transferred, 0);
  write("source", "edited");
  const third = cli(0, "exec", "desk", "--here", "--key", "c", "--script", "cat source >> out");
  assert.equal(read("out"), "coldedited");
  assert.equal(third.files.state, "applied");
  assert.equal((await call("resume", { id: first.info.id })).files.root, first.files.root);
  assert.equal(read("out"), "coldedited");
  assert.equal(existsSync(join(home, "projects")), false);
  for (const r of [first, second, third]) {
    for (const field of ["readyMs", "executionMs", "returnMs"])
      assert.ok(Number.isSafeInteger(r.files[field]) && r.files[field] >= 0);
    assert.equal(r.files.publicationMs, undefined);
  }
  assert.equal(cli(0, "status", first.info.id).files.executionMs, first.files.executionMs);
  console.log("Synthetic directory timings", JSON.stringify([first, second, third].map((x) => x.files)));
});
test("a CLI command on a hosted revision publishes once and an MCP command reads its exact result", async (t) => {
  const { cli, home, call, write, read } = await setup(t, resolve(workspace.module, "../hosted.fixture.mjs"));
  write("source", "local");
  const original = JSON.parse(readFileSync(join(home, "fixture-pin"), "utf8"));
  const args = [
    "exec",
    "desk",
    "--tree",
    original.tree,
    "--revision",
    String(original.revision),
    "--revision-id",
    original.revisionId,
    "--key",
    "hosted-write",
    "--script",
    'test "$(cat source)" = before || exit 99; printf after > source; exit 7',
  ];
  const result = cli(7, ...args);
  assert.equal(result.info.revision, original.revision);
  assert.equal(result.info.tree, original.tree);
  assert.equal(result.info.published, 2);
  assert.equal(result.files.published.revision, 2);
  assert.equal(result.files.state, "applied");
  for (const field of ["readyMs", "executionMs", "returnMs", "publicationMs"])
    assert.ok(Number.isSafeInteger(result.files[field]) && result.files[field] >= 0);
  assert.equal(cli(7, ...args).info.id, result.info.id);
  const next = await call("exec", {
    computer: "desk",
    key: "hosted-read",
    hosted: { tree: original.tree, ...result.files.published },
    script: 'test "$(cat source)" = after',
  });
  const seen = cli(0, "follow", next.info.id);
  assert.equal(seen.info.revision, 2);
  assert.equal(seen.files.state, "unchanged");
  assert.deepEqual(seen.files.published, result.files.published);
  assert.equal(read("source"), "local");
});
test("continuous opt-in observes a local save before command exit and returns a new file", async (t) => {
  const { cli, call, write, read } = await setup(t);
  write("input", "old");
  const job = await call("exec", {
    computer: "desk",
    here: true,
    key: "continuous",
    continuous: true,
    script:
      'echo started > started; i=0; while [ "$(cat input)" != new ]; do i=$((i+1)); [ $i -lt 200 ] || exit 2; sleep 0.05; done; cat input > result',
  });
  for (let i = 0; i < 120; i++) {
    try {
      if (read("started") === "started\n") break;
    } catch {}
    await delay(50);
  }
  assert.equal(read("started"), "started\n");
  write("input", "new");
  assert.equal(cli(0, "follow", job.info.id).files.state, "applied");
  assert.equal(read("result"), "new");
});

import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
test("outbound Computer uses a private direct folder and transfers only the edit", async (t) => {
  const base = realpathSync(mkdtempSync("/tmp/direct-"));
  const cwd = join(base, "source"),
    home = join(base, "controller-home"),
    remote = join(base, "connector-home");
  for (const d of [cwd, home, remote]) mkdirSync(d, { mode: 0o700 });
  const env = { HOME: home, COMPUTE_HOME: home, PATH: process.env.PATH! };
  const there = { ...env, COMPUTE_HOME: remote, HOME: remote };
  const key = join(base, "key");
  writeFileSync(key, randomBytes(32).toString("hex"), { mode: 0o600 });
  const port = createServer();
  port.listen(0, "127.0.0.1");
  await once(port, "listening");
  const a = port.address();
  assert.ok(a && typeof a !== "string");
  const listen = a.port;
  port.close();
  await once(port, "close");
  const put = (dir: string, o: object) =>
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...o, workspace }), { mode: 0o600 });
  put(remote, { computers: [{ kind: "local", id: "remote" }] });
  function cli(...args: string[]) {
    const r = spawnSync(binary, ["--json", ...args], {
      env: args[0] === "identify" ? there : env,
      cwd,
      encoding: "utf8",
      timeout: 25000,
    });
    assert.equal(r.status, 0, r.stderr + " / " + r.stdout);
    return JSON.parse(r.stdout);
  }
  const descriptor = cli("identify", "remote");
  assert.ok(descriptor.directories);
  put(home, { listen, computers: [{ kind: "connected", descriptor, keyFile: key }] });
  const processes: ReturnType<typeof spawn>[] = [];
  function child(env: NodeJS.ProcessEnv, ...args: string[]) {
    const result = spawn(binary, args, { cwd, env, stdio: "inherit" });
    processes.push(result);
  }
  t.after(async () => {
    for (const p of processes.reverse())
      if (p.exitCode === null && p.signalCode === null) {
        const exit = once(p, "exit");
        p.kill();
        await exit;
      }
    rmSync(base, { recursive: true, force: true });
  });
  child(env, "serve");
  for (let i = 0; !existsSync(join(home, "controller")) && i < 300; i++) await delay(10);
  child(
    there,
    "connect",
    "remote",
    "--url",
    "ws://127.0.0.1:" + listen + "/computers/remote",
    "--key-file",
    key,
  );
  for (let i = 0; i < 15 && !cli("inspect", "remote").computer.available; i++) await delay(30);
  assert.ok(cli("inspect", "remote").computer.available);
  const bytes = randomBytes(2 * 1024 * 1024);
  const path = join(cwd, "data");
  writeFileSync(path, bytes);
  const ask = () => cli("exec", "remote", "--here", "--", "/bin/sh", "-ec", "cp data out");
  const first = ask();
  assert.equal(first.files.state, "applied");
  bytes[65539] = bytes[65539] ^ 42;
  writeFileSync(path, bytes);
  const second = ask();
  assert.ok(
    second.files.transferred < 100000 && second.files.returned < 100000,
    JSON.stringify(second.files),
  );
  assert.deepEqual(readFileSync(join(cwd, "out")), bytes);
  assert.ok(existsSync(join(remote, "copies")));
  assert.ok(!existsSync(join(home, "copies")));
});

import { fixture, command, computer } from "./sprite.fixture.ts";
import { sandbox, untilDone } from "./support.ts";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { unlinkSync } from "node:fs";
test("assigned Sprite verifies the exact handover and returns files across a nonzero exit and cold stop", async (t) => {
  const { root, db } = sandbox(t);
  const cwd = join(root, "folder"),
    home = join(root, "control"),
    copy = join(root, "isolated");
  for (const d of [cwd, home, copy]) mkdirSync(d, { mode: 0o700 });
  const mod = await import(pathToFileURL(workspace.module).href);
  const storage: DatabaseSync = db("sync");
  const adapter = await mod.openWorkspace({
    home,
    db: storage,
    options: { ...workspace.options, assignedVerifier: true },
    settings: { computers: [] },
  });
  const handovers: string[] = [];
  const { open, state, events } = await fixture(t, "command", {
    workspace: adapter,
    register: (channel, ownership) => adapter.register(computer, channel, ownership),
    exchange: async (pair, data) => {
      const index = data.indexOf(10);
      const req = JSON.parse(data.subarray(0, index).toString());
      assert.equal(req.pair, pair);
      assert.equal(req.side, "right");
      // The host fixture is unprivileged. Exercise the actual UID transition
      // separately in the isolated Linux image.
      const handover = req.kind === "handover";
      if (handover) {
        assert.equal(req.uid, 23456);
        assert.equal(req.gid, 23456);
        req.kind = "verify";
        delete req.uid;
        delete req.gid;
        handovers.push(pair);
      }
      const p = spawnSync(workspace.options.binary, [realpathSync(copy), realpathSync(copy) + "-journal"], {
        env: {},
        input: Buffer.concat([Buffer.from(JSON.stringify(req) + "\n"), data.subarray(index + 1)]),
      });
      assert.equal(p.status, 0, p.stderr.toString());
      return handover
        ? Buffer.from(
            JSON.stringify({ ...JSON.parse(p.stdout.toString()), ownership: { uid: 23456, gid: 23456 } }) +
              "\n",
          )
        : p.stdout;
    },
    run: (ref) => {
      assert.equal(handovers.at(-1), ref);
      assert.equal(readFileSync(join(copy, "in"), "utf8"), "working");
      writeFileSync(join(copy, "out"), "after");
      unlinkSync(join(copy, "in"));
    },
  });
  const c = open();
  t.after(() => c.close());
  writeFileSync(join(cwd, "in"), "working");
  const reference = await adapter.claim(realpathSync(cwd), computer, command.key, false);
  const request = { ...command, work: { kind: "directory" as const, reference } };
  const job = await c.exec(request);
  const end = await untilDone(c, job.info.id);
  assert.equal(end.info.exitCode, 7, JSON.stringify(end));
  assert.equal(end.files?.state, "applied", JSON.stringify(end));
  assert.equal(readFileSync(join(cwd, "out"), "utf8"), "after");
  assert.equal(existsSync(join(cwd, "in")), false);
  assert.deepEqual(state(), { status: "cold", starts: 1 });
  assert.ok(events.filter((e) => e.endsWith("/stop")).length >= 2);
  assert.equal((await c.exec(request)).info.id, job.info.id);
});

test("a conflicted return waits for exact owner choices without relaunch", async (t) => {
  const { call, cli, write, read, restart, cwd, env } = await setup(t);
  write("file", "initial");
  const {
    info: { id },
  } = await call("exec", {
    computer: "desk",
    key: "conflict",
    here: true,
    script: "echo ran >> counter; sleep 1; printf result > file",
  });
  for (let i = 0; i < 40; i++) {
    if ((await call("status", { id })).info.state === "running") break;
    await delay(50);
  }
  write("file", "local");
  const result = cli(75, "follow", id);
  assert.equal(result.files.state, "conflict");
  assert.equal(read("file"), "local");
  await restart();
  const variant = cli(0, "status", id).files.variants[0];
  assert.equal(variant.path, "file");
  const plain = spawnSync(binary, ["status", id], { cwd, env, encoding: "utf8", timeout: 10000 });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Files conflict/);
  assert.ok(plain.stdout.includes('"file"') && plain.stdout.includes(variant.id));
  assert.ok(plain.stdout.includes("compute resume " + id));
  assert.match(plain.stdout, /--local ID or --remote ID/);
  assert.equal(cli(0, "resume", id, "--remote", variant.id).files.state, "applied");
  assert.equal(read("file"), "result");
  assert.equal(read("counter"), "ran\n");
  assert.equal(cli(0, "follow", id).info.exitCode, 0);
});

test("stopped commands return edits and leave no viewer, tree or file reservation", async (t) => {
  const { call, cli, read, cwd, write, home } = await setup(t);
  write("source", "existing");
  const {
    info: { id },
  } = await call("exec", {
    computer: "desk",
    here: true,
    key: "stop",
    script: "printf saved > ready; sleep 20",
  });
  for (let i = 0; i < 60; i++) {
    if ((await call("status", { id })).info.state === "running") break;
    await delay(50);
  }
  await delay(200);
  cli(0, "stop", id);
  const done = cli(1, "follow", id);
  assert.equal(done.files.state, "applied");
  assert.equal(read("ready"), "saved");
  assert.ok(!existsSync(join(cwd, ".git")));
  assert.ok(!existsSync(join(home, "projects")));
});

const weave = process.env.WEAVE_TEST_TREE_CLI;
test(
  "weave compute --here shares direct credentials and command IDs without a Dispatcher",
  { skip: !weave },
  async (t) => {
    const { cwd, read, write, env, call, restart } = await setup(t);
    write("source", "one");
    const direct = (status: number, ...args: string[]) => {
      const r = spawnSync(weave!, ["compute", "--json", ...args], {
        cwd,
        env: { ...env, WEAVE_COMPUTE_BIN: binary },
        encoding: "utf8",
        timeout: 18000,
      });
      assert.equal(r.status, status, r.stderr + " / " + r.stdout);
      return JSON.parse(r.stdout);
    };
    const args = [
      "exec",
      "desk",
      "--here",
      "--key",
      "bridge",
      "--",
      "/bin/sh",
      "-ec",
      "cat source >> result; exit 7",
    ];
    const command = direct(7, ...args);
    assert.equal(command.files.state, "applied");
    assert.equal(read("result"), "one");
    await restart();
    assert.equal(direct(0, "direct", "status", command.info.id).info.exitCode, 7);
    assert.equal((await call("status", { id: command.info.id })).info.exitCode, 7);
    assert.equal(direct(7, ...args).info.id, command.info.id);
    assert.equal(read("result"), "one");
    const noKey = spawnSync(weave!, ["compute", "--json", "exec", "desk", "--here", "--", "true"], {
      cwd,
      env: { ...env, WEAVE_COMPUTE_BIN: binary },
      encoding: "utf8",
      timeout: 18000,
    });
    assert.equal(noKey.status, 0, noKey.stderr);
    const key = /Command key ([a-f0-9-]+)/.exec(noKey.stderr)?.[1];
    assert.ok(key, "the owner needs the generated key even if the reply is lost");
    const replay = direct(0, "exec", "desk", "--here", "--key", key, "--", "true");
    assert.equal(replay.info.id, JSON.parse(noKey.stdout).info.id);
  },
);
