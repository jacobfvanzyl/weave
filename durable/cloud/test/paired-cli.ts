import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { TestContext } from "node:test";
import type { privateTree } from "./private.ts";

const binary = process.env.WEAVE_TEST_TREE_CLI;

export async function client(t: TestContext, p: Awaited<ReturnType<typeof privateTree>>) {
  assert.ok(binary && isAbsolute(binary));
  const dir = await mkdtemp(join(tmpdir(), "weave-project-cli-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const { url, code } = await p.offer("Synthetic CLI");
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  const env = {
    HOME: dir,
    XDG_STATE_HOME: dir,
    WEAVE_DAEMON_DIR: join(dir, "no-host"),
    PATH: "/usr/bin:/bin",
  };
  async function cli(args: string[], failure?: RegExp) {
    const child = spawn(binary!, args, { env, cwd: dir, timeout: 60000 });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.on("data", (b) => err.push(b));
    const result = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end();
    const status = await result;
    const diagnostic = Buffer.concat(err).toString().replaceAll(code, "[pair]");
    assert.notEqual(status, null, diagnostic);
    if (failure) {
      assert.notEqual(status, 0);
      assert.match(diagnostic, failure);
    } else assert.equal(status, 0, diagnostic);
    return Buffer.concat(out);
  }
  const json = async (...args: string[]) => JSON.parse((await cli(args)).toString());
  await cli(["dispatcher", "connect", url, code, "--name", "Synthetic CLI", "--no-host"]);
  return { dir, env, cli, json };
}
