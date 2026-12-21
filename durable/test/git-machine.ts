import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Transform } from "node:stream";
import type { TestContext } from "node:test";
import type { ComputerOptions } from "../../compute/engine/leased.ts";
import type { HostProvider } from "../../compute/engine/host.ts";
import type { Placement } from "../../compute/engine/placement.ts";
import { commands } from "../../compute/engine/commands.ts";
import { Access } from "../connections/grants.ts";
import { gitAccess, type GitAccess, type GitBroker, type Pack } from "../connections/git.ts";
import { plain, until } from "./machine.ts";
import { replica } from "./environment-machine.ts";

export const repository = "https://git.example.invalid/team/fixture.git";
export const author = "-c user.name=Fixture -c user.email=fixture@example.invalid";

// Each private service accepts one synthetic credential, then serves a
// fixed bare repository using real Git pack programs. No ambient Git,
// user configuration, daemon, registry, or network is involved.
export function remote(t: TestContext) {
  const dir = mkdtempSync("/tmp/weave-remote-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const token = randomUUID();
  const account = "account-" + randomUUID();
  const connection = { id: "git", version: "1", broker: "broker-" + randomUUID(), account };
  const calls: Pack[] = [];
  const state = { active: true, offline: false, lost: false, withheld: 0 };
  const bare = join(dir, "repo.git");
  const seed = join(dir, "seed");
  mkdirSync(seed);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(dir, "init", "--bare", "--initial-branch=main", bare);
  git(seed, "init", "--initial-branch=main");
  writeFileSync(join(seed, "hello"), "published\n");
  writeFileSync(join(seed, "pack"), randomBytes(256 * 1024));
  git(seed, "add", ".");
  git(seed, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "seed");
  git(seed, "push", bare, "main");
  const service = (credential: string, pack: Pack) => {
    if (credential !== token) throw Error("Not authorized");
    calls.push(pack);
    const proc = spawn("git", [pack, bare], { cwd: dir, env, stdio: "pipe" });
    proc.stderr.resume();
    // Preserve the initial ref advertisement. After Git sends its update
    // and pack, lose the response containing the per-ref status.
    const loseReply = state.lost && pack === "receive-pack";
    const input = new PassThrough();
    let sent = false;
    input.once("data", () => {
      sent = true;
    });
    proc.stdin.on("error", () => input.destroy());
    input.pipe(proc.stdin);
    const output = proc.stdout.pipe(
      new Transform({
        transform(bytes, _encoding, done) {
          if (loseReply && sent) {
            state.withheld += bytes.length;
            done();
          } else done(null, bytes);
        },
      }),
    );
    const acknowledged = new Promise<void>((resolve, reject) => {
      proc.once("error", reject);
      proc.once("exit", (code) => {
        if (code !== 0 || loseReply) reject(Error("No proof " + token));
        else resolve();
      });
    });
    return {
      input,
      output,
      acknowledged,
      close: () => {
        input.destroy();
        output.destroy();
        proc.kill();
      },
    };
  };
  const broker: GitBroker = async (access, pack, signal) => {
    const { permission } = access.grant;
    if (
      !access.active() ||
      signal.aborted ||
      access.connection.account !== account ||
      permission.kind !== "git" ||
      permission.repository !== repository ||
      (pack === "receive-pack" && !permission.push) ||
      state.offline
    )
      throw Error("Unavailable " + token);
    return service(token, pack);
  };
  const issue = (placement: Placement, caller: string, push = true, url = repository) =>
    Access.issue(
      connection,
      {
        id: "one",
        version: "1",
        caller,
        connection: connection.id,
        permission: {
          kind: "git",
          tree: placement.tree,
          computer: placement.computer.id,
          repository: url,
          push,
        },
      },
      () => state.active,
    );
  const brokers = new Map([[connection.broker, broker]]);
  const route = async (placement: Placement, caller = "thread", push = true) =>
    gitAccess(caller, await issue(placement, caller, push), brokers);
  const clean = (output: string | Buffer) => {
    for (const secret of [token, account, connection.broker, dir])
      assert.ok(!output.includes(secret), "Leaked Git broker data");
  };
  return {
    issue,
    brokers,
    route,
    state,
    clean,
    calls,
    show: (ref: string) => git(bare, "show", ref),
    head: () => git(bare, "rev-parse", "main"),
  };
}

export async function run(provider: HostProvider, command: string, key = randomUUID()) {
  const bridge = commands(provider);
  let receipt = await bridge.start({
    key,
    name: "weave_shell",
    args: { command },
    target: { ...provider.binding(), revision: 1 },
  });
  await until(async () => {
    if (receipt.state === "retry") receipt = await bridge.reconcile({ key });
    return receipt.state !== "retry";
  });
  if (receipt.state === "publish") receipt = await bridge.publish({ key });
  return receipt;
}

export async function exerciseGit(
  t: TestContext,
  placement: Placement,
  make: (options: ComputerOptions & { git: GitAccess }) => HostProvider,
) {
  const server = remote(t);
  const dir = mkdtempSync("/tmp/weave-git-");
  const file = join(dir, "receipts.db");
  const db = new DatabaseSync(file);
  const git = await server.route(placement);
  const provider = make({ db, replica, placement, plan: plain, git });
  t.after(async () => {
    await provider.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const result = await run(
    provider,
    [
      "set -eu",
      "git clone " + repository + " checkout",
      "cd checkout",
      'test "$(cat hello)" = published',
      'test "$(wc -c < pack)" -eq 262144',
      'test "$(git config --local --get remote.origin.url)" = ' + repository,
      "git fetch origin",
      "echo from-compute > hello",
      "git add hello",
      "git " + author + " commit -m change",
      "git push origin main",
      "cat .git/config",
      "env",
    ].join("\n"),
  );
  server.clean(JSON.stringify(result));
  server.clean(readFileSync(file));
  assert.equal(result.state, "succeeded", JSON.stringify(result));
  assert.equal(server.show("main:hello"), "from-compute");
  assert.deepEqual(server.calls, ["upload-pack", "upload-pack", "receive-pack"]);
  assert.doesNotMatch(result.text!, /credential\.helper|Authorization|Bearer /i);
  assert.equal(JSON.parse(String(db.prepare("SELECT machine FROM computer").get()?.machine)), null);
}
