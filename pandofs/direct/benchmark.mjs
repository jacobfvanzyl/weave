// The full command path, with an isolated controller and two real directories.
// No hosted service, network access or existing checkout is required.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { byteCount, fileCount, generate } from "../../durable/cloud/test/worktree-fixture.ts";

const cli = realpathSync(
  process.env.COMPUTE_BINARY || resolve(import.meta.dirname, "../../compute/cli/target/release/compute"),
);
const binary = realpathSync(
  process.env.PANDOFS_ATTACH || resolve(import.meta.dirname, "../target/release/pandofs-attach"),
);
const module = realpathSync(resolve(import.meta.dirname, "../dist/direct/index.mjs"));
const base = realpathSync(mkdtempSync("/tmp/direct-bench-"));
const cwd = join(base, "synthetic"),
  home = join(base, "owner");
const env = { HOME: home, COMPUTE_HOME: home, PATH: process.env.PATH };
const large = "area-004/group-000/module-00496.bin";
let stop;

async function start() {
  const server = spawn(cli, ["serve"], { env, cwd, stdio: ["ignore", "inherit", "inherit"] });
  const exit = once(server, "exit");
  stop = async () => {
    server.kill("SIGTERM");
    await exit;
  };
  for (let i = 0; i < 500 && !existsSync(join(home, "controller")) && server.exitCode === null; i++)
    await sleep(10);
  assert.ok(existsSync(join(home, "controller")));
}
function run(key, script) {
  const t = performance.now();
  const r = spawnSync(
    cli,
    [
      "--json",
      "exec",
      "desk",
      "--here",
      "--key",
      key,
      "--script",
      `test -x ${large} && test "$(wc -c < ${large})" -eq 5233552 && ${script}`,
    ],
    { env, cwd, encoding: "utf8", timeout: 600000 },
  );
  const totalMs = Math.round(performance.now() - t);
  assert.equal(r.status, 0, String(r.error ?? "") + r.stderr + r.stdout);
  const { info, files } = JSON.parse(r.stdout);
  assert.equal(info.exitCode, 0);
  assert.equal(info.revision, null);
  assert.equal(files.publicationMs, undefined);
  const { readyMs, executionMs, returnMs, transferred, returned, state } = files;
  console.log(JSON.stringify({ key, totalMs, readyMs, executionMs, returnMs, transferred, returned, state }));
  return files;
}
try {
  generate(cwd);
  const target = join(cwd, large);
  chmodSync(target, 0o755);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      computers: [{ kind: "local", id: "desk" }],
      workspace: { module, options: { binary, trustedLocal: true } },
    }),
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ fileCount, byteCount }));
  await start();
  const cold = run("cold", "true");
  assert.ok(cold.transferred >= byteCount && cold.returned === 0);
  const warm = run("unchanged", "true");
  assert.equal(warm.transferred + warm.returned, 0);
  const data = readFileSync(target);
  data[0] ^= 1;
  writeFileSync(target, data);
  const edited = run("edited", `head -c 1 ${large} > result`);
  assert.deepEqual(readFileSync(join(cwd, "result")), data.subarray(0, 1));
  assert.ok(edited.transferred > 0 && edited.transferred < data.length && edited.returned > 0);
  await stop();
  await start();
  const reopened = run("reopened", "test -f result");
  assert.equal(reopened.transferred + reopened.returned, 0);
} finally {
  await stop?.();
  rmSync(base, { recursive: true, force: true });
}
