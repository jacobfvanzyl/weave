import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { SpawnRefused, type Execution, type Program } from "../../compute/contract/index.ts";
import { commands } from "../../compute/engine/commands.ts";
import { Connection, type Connector, type HostProvider } from "../../compute/engine/host.ts";
import type { ComputerOptions } from "../../compute/engine/leased.ts";
import type { Placement } from "../../compute/engine/placement.ts";
import { resolveEnvironment } from "../../compute/engine/environment.ts";

export const plain = resolveEnvironment({ tree: "fixture", environment: { id: "plain", version: "1" } });

export async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail("Timed out waiting for machine");
}

export async function exercise(
  t: TestContext,
  file: string,
  placement: Placement,
  make: (options: ComputerOptions) => HostProvider,
  connector: () => Connector,
) {
  let db = new DatabaseSync(file);
  const replica = { revision: () => 1, checkpoint: () => 1 };
  let provider = make({ db, placement, replica, plan: plain });
  t.after(async () => {
    await provider.close();
    db.close();
  });
  async function reconnect() {
    await provider.close();
    db.close();
    db = new DatabaseSync(file);
    provider = make({ db, placement, replica, plan: plain });
  }
  const { computer, tree, environment, profile } = placement;
  function request(key: string, program: Program, directory = ""): Execution {
    return { key, computer: computer.id, tree, environment, profile, directory, revision: 1, program };
  }
  async function attach(key: string, program: Program, directory = "") {
    const lease = await provider.acquire(request(key, program, directory));
    await provider.prepare(lease);
    await provider.attach(lease);
    return lease;
  }
  async function finish(key: string) {
    await until(async () => !!(await provider.reconcile(key))?.exit);
    return commands(provider).publish({ key });
  }
  const keep = await attach("keep", { mode: "command", command: "true" });
  assert.deepEqual(await provider.inspect(computer.id), computer);
  const op = {
    key: "build",
    name: "weave_shell",
    args: {
      command:
        "set -eu; mkdir project; ln -s / project/outside; printf 'proof\\n' >> project/count; printf alpha; printf beta >&2; exit 7",
    },
    target: { tree, revision: 1, placement: { computer: computer.id, environment, profile } },
  };
  const started = await commands(provider).start(op);
  assert.ok(["retry", "publish"].includes(started.state));
  const failed = await finish(op.key);
  assert.equal(failed.state, "failed");
  assert.match(failed.text!, /^Exit 7/);
  const first = (await provider.reconcile(op.key))!;
  const { output } = await provider.observe(first.handle, 0);
  const stream = (name: string) =>
    Buffer.concat(output.filter((x) => x.stream === name).map((x) => x.bytes)).toString();
  assert.equal(stream("stdout"), "alpha");
  assert.equal(stream("stderr"), "beta");
  const bad = await attach("escape", { mode: "command", command: "false" }, "project/outside");
  await assert.rejects(provider.spawn(bad), SpawnRefused);
  await provider.detach(bad);
  await provider.release(bad);
  const bg = await attach(
    "bg",
    {
      mode: "background",
      command: "echo once >> launches; printf ready; read -r line; printf '%s' \"$line\"; sleep 90",
    },
    "project",
  );
  const running = await provider.spawn(bg);
  await until(async () => (await provider.observe(running, 0)).next === 5);
  await reconnect();
  assert.deepEqual(await provider.spawn(bg), running);
  await provider.write(running, Buffer.from("again\n"));
  await until(async () => (await provider.observe(running, 5)).next === 10);
  await assert.rejects(provider.detach(bg), /unpublished/);
  await provider.cancel(running);
  const cancelled = await finish("bg");
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.text, "readyagain");
  const pty = await attach(
    "pty",
    { mode: "terminal", shell: "/bin/sh", size: { columns: 80, rows: 24 } },
    "project",
  );
  const term = await provider.spawn(pty);
  await provider.resize(term, { columns: 94, rows: 29 });
  await provider.write(term, Buffer.from("stty size; printf 'restored-%s\\n' screen\n"));
  await until(async () => (await provider.screen(term)).includes("restored-screen"));
  const other = new Connection(connector());
  try {
    await assert.rejects(other.call("write", term.id, { data: "YQo=" }), /refused/);
    await assert.rejects(other.call("resize", term.id, { size: { columns: 30, rows: 10 } }), /refused/);
  } finally {
    other.close();
  }
  await reconnect();
  assert.match(await provider.screen(term), /29 94/);
  assert.match(await provider.screen(term), /restored-screen/);
  await provider.write(term, Buffer.from("exit 0\n"));
  assert.equal((await finish("pty")).state, "succeeded");
  const stop = await attach("stop-terminal", {
    mode: "terminal",
    shell: "/bin/sh",
    size: { columns: 80, rows: 24 },
  });
  const second = await provider.spawn(stop);
  await provider.write(second, Buffer.from("printf 'live-%s\\n' terminal\n"));
  await until(async () => (await provider.screen(second)).includes("live-terminal"));
  await provider.cancel(second);
  assert.equal((await finish("stop-terminal")).state, "cancelled");
  const verify = await attach(
    "verify",
    {
      mode: "command",
      command: 'test "$(cat count)" = proof && test "$(cat launches)" = once && printf verified',
    },
    "project",
  );
  await provider.spawn(verify);
  await until(async () => !!(await provider.reconcile("verify"))?.exit);
  await assert.rejects(provider.detach(verify), /unpublished/);
  await assert.rejects(provider.release(verify), /Detach/);
  await reconnect();
  assert.equal((await finish("verify")).text, "verified");
  await provider.detach(keep);
  await provider.release(keep);
  await provider.release(keep);
  await reconnect();
  assert.deepEqual(await commands(provider).publish(op), failed);
  assert.deepEqual(await provider.inspect(computer.id), computer.lifetime === "permanent" ? computer : null);
}
