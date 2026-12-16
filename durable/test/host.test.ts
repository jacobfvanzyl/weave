import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Connection, HostProvider } from "../compute/host.ts";
import { exercise, until } from "./machine.ts";

const binary = process.env.WEAVE_TEST_COMPUTE_HOST;
test(
  "permanent Computer retains files and running work across client reconnects",
  { skip: !binary },
  async (t) => {
    const dir = mkdtempSync("/tmp/wve320-");
    const root = join(dir, "tree"),
      state = join(dir, "state");
    mkdirSync(root);
    const child = spawn(binary!, ["serve", state, root], { stdio: "inherit" });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    });
    await until(async () => existsSync(join(state, "control.sock")));
    const connector = [binary!, "connect", state] as const;
    const os = process.platform === "darwin" ? "macos" : "linux";
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    await exercise(
      t,
      join(dir, "private.db"),
      {
        computer: { id: "permanent", lifetime: "permanent", capabilities: { os, arch, tools: ["bash"] } },
        tree: "fixture",
        environment: { id: "plain", version: "1" },
        profile: { id: "native", trust: "personal", requires: { os, arch } },
      },
      (options) => new HostProvider({ ...options, connector }),
      () => connector,
    );
    assert.equal(readFileSync(join(root, "project/count"), "utf8"), "proof\n");
  },
);

test(
  "Host restart retains exit proof and fences a writer whose outcome was lost",
  { skip: !binary },
  async (t) => {
    const dir = mkdtempSync("/tmp/wve320-");
    const state = join(dir, "state"),
      root = join(dir, "tree");
    mkdirSync(root);
    const connector = [binary!, "connect", state] as const;
    const start = async () => {
      const child = spawn(binary!, ["serve", state, root], { stdio: "inherit" });
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
      };
      t.after(stop);
      await until(async () => {
        const connection = new Connection(connector);
        try {
          await connection.call("hello");
          return true;
        } catch {
          return false;
        } finally {
          connection.close();
        }
      });
      return stop;
    };
    const done = crypto.randomUUID(),
      live = crypto.randomUUID();
    const stop = await start();
    const client = new Connection(connector);
    t.after(() => client.close());
    const command = { start: { directory: "", program: { mode: "command", command: "echo once >>count" } } };
    await client.call("spawn", done, command);
    await until(async () => !!(await client.call<{ exit: unknown }>("observe", done, { cursor: 0 })).exit);
    await client.call("finish", done);
    const waiting = {
      start: { directory: "", program: { mode: "background", command: "echo once >>started; read -r line" } },
    };
    await client.call("spawn", live, waiting);
    await until(async () => existsSync(join(root, "started")));
    await stop();
    await start();
    const reconnected = new Connection(connector);
    t.after(() => {
      reconnected.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await reconnected.call("spawn", done, command);
    assert.deepEqual((await reconnected.call<{ exit: unknown }>("observe", done, { cursor: 0 })).exit, {
      kind: "exited",
      code: 0,
    });
    await reconnected.call("spawn", live, waiting);
    assert.equal(await reconnected.call("observe", live, { cursor: 0 }), null);
    await assert.rejects(reconnected.call("finish", live), /refused/);
    assert.deepEqual(await reconnected.call("spawn", crypto.randomUUID(), command), { refused: true });
    for (const file of ["count", "started"]) assert.equal(readFileSync(join(root, file), "utf8"), "once\n");
  },
);
