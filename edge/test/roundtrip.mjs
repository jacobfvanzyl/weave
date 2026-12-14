// Optional real Worker ↔ CLI smoke test. Runs both endpoints on loopback with
// fresh directories, an ephemeral enrollment token and a fake GitHub sender.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { accessSync, constants, cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = resolve(import.meta.dirname, "..");
const weave = resolve(process.argv[2] || join(root, "../target/debug/weave"));
accessSync(weave, constants.X_OK);
const tmp = mkdtempSync(join(tmpdir(), "weave-edge-"));
const env = {
  PATH: process.env.PATH,
  HOME: tmp,
  XDG_CONFIG_HOME: tmp,
  XDG_STATE_HOME: tmp,
  WEAVE_DISPATCHER_DIR: join(tmp, "dispatcher"),
  CI: "true",
};
const options = { env, cwd: tmp, stdio: ["ignore", "inherit", "inherit"], detached: true };
const token = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("hex");
const scriptKey = randomBytes(32);
const pass = randomBytes(32).toString("hex") + "\n";
const cli = (args, input) =>
  execFileSync(weave, args.split(" "), {
    env,
    cwd: tmp,
    input,
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["pipe", "pipe", "pipe"],
  });
const report = () => JSON.parse(cli("edge status --json"));
const receipts = () => JSON.parse(cli("rules history --json"));

async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const number = server.address().port;
  await new Promise((done) => server.close(done));
  return number;
}
async function until(label, test) {
  const deadline = Date.now() + 30_000;
  let error;
  do {
    try {
      if (await test()) return;
    } catch (e) {
      error = e;
    }
    await sleep(200);
  } while (Date.now() < deadline);
  throw Error(label, { cause: error });
}
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise((resolve) => child.once("exit", resolve));
  process.kill(-child.pid, "SIGTERM");
  await done;
}

let worker, dispatcher;
try {
  for (const path of [
    "src",
    "cloudflare.config.ts",
    "vite.config.ts",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
  ]) {
    cpSync(join(root, path), join(tmp, path), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir");
  writeFileSync(join(tmp, ".dev.vars"), "ENROLLMENT=" + token + "\n", { mode: 0o600 });
  writeFileSync(join(tmp, "token"), token, { mode: 0o600 });
  writeFileSync(join(tmp, "signing"), key, { mode: 0o600 });
  writeFileSync(join(tmp, "script"), "whsec_" + scriptKey.toString("base64"), { mode: 0o600 });
  const edgePort = await port();
  const origin = "http://127.0.0.1:" + edgePort;
  worker = spawn(
    join(tmp, "node_modules/.bin/cf"),
    ["dev", "--", "--host", "127.0.0.1", "--port", String(edgePort), "--strictPort"],
    options,
  );
  await until("Worker startup", async () => (await fetch(origin + "/missing")).status === 404);
  const start = async () => {
    const address = "127.0.0.1:" + (await port());
    dispatcher = spawn(
      weave,
      ["dispatcher", "run", "--listen", address, "--url", "ws://" + address],
      options,
    );
    await until("Dispatcher startup", () => {
      report();
      return true;
    });
  };
  await start();
  cli("credentials unlock", pass);
  cli("connections add ci --github studio/site --repository-id 55");
  cli(
    "rules add review --connection ci --event check_run.failed --inbox --prompt Review --secret-file signing",
  );
  cli("connections add builds --standard");
  cli(
    "rules add warn --connection builds --event build.done --inbox --prompt Warn --secret-file script --max-age-seconds 1",
  );
  cli("edge enroll " + origin + " --token-file token");
  cli("rules publish review");
  const published = JSON.parse(cli("rules publish warn --json"));
  const rule = published.find((r) => r.rule.name === "review");
  const script = published.find((r) => r.rule.name === "warn");
  assert(rule.publicUrl.startsWith(origin + "/hooks/"));
  await until("publication", () => report()?.synced);
  await stop(dispatcher);
  const body =
    " " +
    JSON.stringify({
      action: "completed",
      repository: { id: 55, full_name: "studio/site" },
      check_run: {
        id: 42,
        name: "test",
        app: { id: 1 },
        head_sha: "b".repeat(40),
        status: "completed",
        conclusion: "failure",
        completed_at: new Date().toISOString(),
      },
    }) +
    "\r\n";
  const submit = async (id, suffix = "") =>
    (
      await fetch(rule.publicUrl, {
        method: "POST",
        body: body + suffix,
        headers: {
          "x-github-delivery": id,
          "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
        },
      })
    ).status;
  assert.equal(await submit("bad", " "), 202);
  assert.equal(await submit("one"), 202);
  assert.equal(await submit("two"), 202);
  // Without an event timestamp the deadline starts at Edge receipt, even
  // when the Dispatcher is unavailable. A stale signature is still invalid.
  const build = ' { "type":"build.done", "data":{"result":"ok"} }\n';
  for (const age of [0, 600]) {
    const id = "build-" + age;
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const signature = createHmac("sha256", scriptKey)
      .update([id, timestamp, build].join("."))
      .digest("base64");
    const response = await fetch(script.publicUrl, {
      method: "POST",
      body: build,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": "v1," + signature,
      },
    });
    assert.equal(response.status, 202);
  }
  await start();
  assert.equal(report().state, "locked");
  assert.deepEqual(receipts(), []);
  await sleep(1100);
  cli("credentials unlock", pass);
  await until("queue drained", () => {
    const e = report();
    return e?.synced && e.stats.pending === 0 && e.stats.rejected === 2;
  });
  const history = receipts();
  assert.equal(history.length, 2);
  assert.equal(history.find((r) => r.rule === "review").state, "inbox");
  const expired = history.find((r) => r.rule === "warn");
  assert.equal(expired.state, "expired");
  assert.equal(expired.expiresAt - expired.receivedAt, 1000);
  cli("rules unpublish review");
  await until("unpublished", () => report().synced);
  assert.equal(await submit("three"), 404);
  cli("edge revoke");
  await until("revocation", () => report() === null);
  assert.equal((await fetch(script.publicUrl, { method: "POST" })).status, 404);
  console.log(
    "PASS offline POSTs, locked restart, signatures, deduplication, rule deadline, unpublish and revoke",
  );
} finally {
  await Promise.all([stop(dispatcher), stop(worker)]);
  rmSync(tmp, { recursive: true, force: true });
}
