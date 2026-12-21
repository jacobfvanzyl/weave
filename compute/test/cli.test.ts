import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { resolve, join } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { sandbox } from "./support.ts";
const binary = process.env.COMPUTE_BINARY ?? resolve(import.meta.dirname, "../cli/target/debug/compute");
async function harness(t: TestContext) {
  const { root } = sandbox(t);
  const env = { COMPUTE_HOME: root, HOME: root, PATH: process.env.PATH! };
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(binary, ["--json", ...args], {
        env,
        cwd: root,
        timeout: 15000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  async function start() {
    const server = spawn(binary, ["serve"], { cwd: root, env, stdio: "inherit" });
    for (let i = 0; i < 400 && !existsSync(join(root, "controller")); i++) await sleep(10);
    assert.ok(existsSync(join(root, "controller")));
    return async () => {
      if (server.exitCode !== null) return;
      const result = once(server, "exit");
      server.kill("SIGTERM");
      await result;
    };
  }
  const mcp = async (...flags: string[]) => {
    const transport = new StdioClientTransport({ command: binary, args: ["mcp", ...flags], env, cwd: root });
    const c = new Client({ name: "isolated-check", version: "1.0.0" });
    await c.connect(transport);
    const call = async (tool: string, args: object = {}) => {
      const r = await c.callTool({ name: "compute_" + tool, arguments: { ...args } });
      assert.ok(!r.isError, JSON.stringify(r));
      return r.structuredContent as any;
    };
    return { c, call };
  };
  return { env, root, cli, start, mcp };
}
test("follow drains every retained page after exit and --once still reads one page", async (t) => {
  const { env, root, start, cli } = await harness(t);
  const stop = await start();
  t.after(stop);
  const length = 49153;
  const r = cli("exec", "local", "--", "/usr/bin/head", "-c", String(length), "/dev/zero");
  assert.equal(r.info.exitCode, 0);
  assert.equal(r.next, length);
  assert.equal(r.gap, false);
  assert.deepEqual(
    Buffer.concat(r.output.map((p: { data: string }) => Buffer.from(p.data, "base64"))),
    Buffer.alloc(length),
  );
  const first = cli("follow", r.info.id, "--once");
  assert.ok(first.next > 0 && first.next < length);
  const rest = execFileSync(binary, ["follow", r.info.id, "--cursor", String(first.next)], {
    env,
    cwd: root,
    timeout: 15000,
  });
  assert.deepEqual(rest, Buffer.alloc(length - first.next));
});
test("standalone CLI and an independent stdio client share one process and its history across restarts", async (t) => {
  const { env, root, start, cli, mcp } = await harness(t);
  let stop = await start();
  t.after(() => stop());
  assert.deepEqual(
    cli("list").computers.map((s: any) => s.id),
    ["local"],
  );
  const payload = "a b'\n* && touch escaped";
  assert.equal(
    execFileSync(binary, ["exec", "local", "--", "printf", "%s", payload], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
    payload,
  );
  assert.equal(existsSync(join(root, "host-local/work/escaped")), false);
  const script = "echo once >> counter; sleep 1; cat counter; exit 7";
  const { call, c } = await mcp();
  const tools = (await c.listTools()).tools;
  assert.ok(!tools.some((x) => x.name === "compute_input"));
  assert.ok(!("here" in tools.find((x) => x.name === "compute_exec")!.inputSchema.properties!));
  const {
    info: { id },
  } = await call("exec", { computer: "local", script, key: "first" });
  assert.equal((await call("history")).commands[0].id, id);
  await c.close();
  assert.equal(cli("status", id).info.id, id);
  await stop();
  stop = await start();
  assert.equal(cli("exec", "local", "--detach", "--key", "first", "--script", script).info.id, id);
  const result = spawnSync(binary, ["--json", "follow", id], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, 7, result.stderr);
  const r = JSON.parse(result.stdout);
  assert.equal(Buffer.from(r.output[0].data, "base64").toString(), "once\n");
  const other = await mcp();
  try {
    assert.equal((await other.call("resume", { id })).info.exitCode, 7);
    const page = await other.call("follow", { id, cursor: 2 });
    assert.equal(Buffer.from(page.output[0].data, "base64").toString(), "ce\n");
    const unavailable = await other.c.callTool({
      name: "compute_exec",
      arguments: { key: "reject", computer: "local", here: true, argv: ["true"] },
    });
    assert.ok(unavailable.isError);
  } finally {
    await other.c.close();
  }
});
test("terminal control is explicit, a dropped viewer does not own command lifetime", async (t) => {
  const { cli, start, mcp } = await harness(t);
  const stop = await start();
  t.after(stop);
  const { c, call } = await mcp("--terminal-control");
  const {
    info: { id },
  } = await call("shell", { computer: "local", key: "term" });
  await c.close();
  for (let i = 0; i < 40 && cli("status", id).info.state !== "running"; i++) await sleep(30);
  assert.equal(cli("resize", id, "93", "38", "--epoch", "0").info.state, "running");
  cli("input", id, "stty size; exit 0\n", "--epoch", "0");
  assert.match(
    cli("follow", id)
      .output.map((o: any) => Buffer.from(o.data, "base64").toString())
      .join(""),
    /38 93/,
  );
  const r = cli("exec", "local", "--detach", "--", "sleep", "30");
  cli("stop", r.info.id);
  for (let i = 0; i < 40 && cli("status", r.info.id).info.state !== "cancelled"; i++) await sleep(30);
  assert.equal(cli("resume", r.info.id).info.state, "cancelled");
});
test("a configured machine is opt-in and file authority cannot be obtained from the caller", async (t) => {
  const { env, root, start, cli } = await harness(t);
  writeFileSync(
    join(root, "config.json"),
    JSON.stringify({ computers: [{ kind: "local", id: "macbook" }] }),
    { mode: 0o600 },
  );
  const stop = await start();
  t.after(stop);
  assert.equal(cli("inspect", "macbook").computer.id, "macbook");
  const r = spawnSync(binary, ["exec", "macbook", "--here", "--", "true"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.match(r.stderr, /directory adapter/);
  assert.deepEqual(cli("history").commands, []);
});
