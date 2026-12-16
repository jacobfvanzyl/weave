import { test } from "node:test";
import assert from "node:assert/strict";
import { SpawnRefused, type ComputeProvider } from "../../protocol/compute/index.ts";
import { commands } from "../compute/commands.ts";
import { localSprites, request, until } from "./local-sprites.ts";
const { computer, environment, profile, tree, revision, directory, key } = request;
const op = {
  key,
  name: "weave_shell",
  args: { command: "echo 'a & b'" },
  target: { tree, revision, directory, placement: { computer, environment, profile } },
};

async function attached(provider: ComputeProvider, execution = request) {
  const lease = await provider.acquire(execution);
  await provider.prepare(lease);
  await provider.attach(lease);
  return lease;
}

test("shell uses a bounded private Computer, reattaches at a byte offset and publishes exactly once", async (t) => {
  const { provider, state, restart, db } = await localSprites(t);
  const bridge = commands(provider);
  assert.equal(await provider.inspect(computer), null);
  assert.deepEqual(await bridge.start(op), { state: "retry" });
  assert.deepEqual(state.sprite?.config, {
    max_cpus: 2,
    max_ram_gb: 3,
    max_disk_gb: 10,
    auto_idle: true,
    idle_timeout_ms: 60000,
    ephemeral_disk: false,
  });
  const query = state.exec[0].searchParams;
  assert.deepEqual(query.getAll("cmd"), ["/bin/bash", "-c", op.args.command]);
  assert.equal(query.get("dir"), "/workspace/my dir");
  await until(() => state.input.length > 0);
  assert.deepEqual(state.input, [Buffer.from([4])]);
  const run = await provider.reconcile(key);
  assert.ok(run);
  assert.doesNotMatch(
    JSON.stringify([run, await provider.inspect(computer)]),
    /private-sprite|abc123|local-test-token|weave-/,
  );
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM leases").all()), /local-test-token/);
  // No viewer is attached. The provider records the first half of a UTF-8 sequence.
  state.socket!.send(Buffer.from([1, 0xe2, 0x82]));
  await until(async () => (await provider.observe(run.handle, 0)).next === 2);
  state.socket!.terminate();
  await until(() => state.resume.length === 1);
  assert.equal(state.resume[0].searchParams.get("output_offset"), "2");
  assert.equal(state.resume[0].searchParams.has("cmd"), false);
  state.socket!.send(Buffer.from([1, 0xac]));
  state.socket!.send(Buffer.from([2, 33]));
  state.socket!.send(Buffer.from([3, 0]));
  await until(async () => (await bridge.reconcile(op)).state === "publish");
  const resumed = await restart();
  const result = { state: "succeeded", revision: 4, text: "€!" };
  assert.deepEqual(await commands(resumed).publish(op), result);
  assert.deepEqual(await commands(await restart()).publish(op), result);
  assert.equal(state.publications, 1);
  assert.equal(state.exec.length, 1);
  assert.equal(state.deletes, 1);
});

test("resume a live terminal from SQLite and confirm cancellation only at exit", async (t) => {
  const { provider, state, restart } = await localSprites(t);
  const lease = await attached(provider, {
    ...request,
    program: { mode: "terminal", shell: "/bin/bash", size: { columns: 80, rows: 25 } },
  });
  const handle = await provider.spawn(lease);
  assert.equal(state.exec[0].searchParams.get("cols"), "80");
  const resumed = await restart();
  await until(() => state.resume.length === 1);
  state.socket!.send(Buffer.from([3, 4, 5]));
  await until(async () => (await resumed.observe(handle, 0)).next === 3);
  assert.equal((await resumed.observe(handle, 0)).output[0].stream, "terminal");
  await resumed.write(handle, Buffer.from("a"));
  await resumed.resize(handle, { columns: 90, rows: 30 });
  await until(() => state.input.length === 2);
  assert.deepEqual(state.input, [Buffer.from("a"), '{"type":"resize","rows":30,"cols":90}']);
  await resumed.cancel(handle);
  assert.deepEqual(state.signals, ["TERM"]);
  assert.equal((await resumed.reconcile(key))?.exit, null);
  await assert.rejects(resumed.detach(lease), /unpublished/);
  state.socket!.send(JSON.stringify({ type: "exit", exit_code: 143 }));
  await until(async () => (await resumed.reconcile(key))?.exit?.kind === "cancelled");
  assert.equal(await resumed.checkpoint(handle), 4);
});

test("a fresh provider cannot replay expired sessions or a dispatch with no handshake", async (t) => {
  for (const mode of ["expired", "loseHandshake"] as const)
    await t.test(mode, async (t) => {
      const { provider, state, restart } = await localSprites(t);
      state[mode] = true;
      const lease = await attached(provider);
      if (mode === "expired") await provider.spawn(lease);
      else await assert.rejects(provider.spawn(lease), /Unconfirmed/);
      const resumed = await restart();
      await until(async () => (await commands(resumed).reconcile(op)).state === "unknown");
      assert.deepEqual(await commands(resumed).start(op), { state: "unknown" });
      assert.equal(state.resume.length, mode === "expired" ? 1 : 0);
      assert.equal(state.exec.length, 1);
      await assert.rejects(resumed.detach(lease), /unpublished/);
      state.expired = false;
      assert.equal(await (await restart()).reconcile(key), null);
      assert.equal(state.deletes, 0);
    });
});

test("after the replay window a stale session ID cannot authorize a new connection", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { provider, state, restart } = await localSprites(t);
  const lease = await attached(provider);
  await provider.spawn(lease);
  await provider.close();
  t.mock.timers.tick(31000);
  const resumed = await restart();
  assert.deepEqual(await commands(resumed).reconcile(op), { state: "unknown" });
  assert.equal(state.resume.length, 0);
  assert.equal(state.exec.length, 1);
  await assert.rejects(resumed.detach(lease), /unpublished/);
});

test("compatible leases share one managed Computer, one writer and independent release", async (t) => {
  const { provider, state } = await localSprites(t);
  const first = await attached(provider);
  const second = await attached(provider, { ...request, key: "second", directory: "lib" });
  assert.equal(state.creates, 1);
  assert.deepEqual(await provider.acquire(request), first);
  await assert.rejects(provider.acquire({ ...request, directory: "other" }), /key conflict/);
  const [a, b] = await Promise.all([provider.spawn(first), provider.spawn(first)]);
  assert.deepEqual(a, b);
  await assert.rejects(provider.spawn(second), SpawnRefused);
  await assert.rejects(provider.cancel({ ...a, lease: second }), /Unknown process/);
  assert.equal(await provider.checkpoint(a), 3);
  state.socket!.send(Buffer.from([3, 1]));
  await until(async () => (await commands(provider).reconcile(op)).state === "publish");
  state.conflict = true;
  assert.deepEqual(await commands(provider).publish(op), { state: "unknown" });
  await assert.rejects(provider.detach(first), /unpublished/);
  state.conflict = false;
  assert.deepEqual(await commands(provider).publish(op), { state: "failed", revision: 4, text: "Exit 1" });
  assert.equal(state.deletes, 0);
  await assert.rejects(provider.spawn(second), SpawnRefused);
  assert.equal(state.exec.length, 1);
  await provider.detach(second);
  await provider.release(second);
  await provider.release(second);
  assert.equal(state.deletes, 1);
  await assert.rejects(provider.acquire(request), /released/);
});

test("placement, attachment and ownership are checked before starting work", async (t) => {
  const { provider, state } = await localSprites(t);
  for (const change of [
    { directory: "../escape" },
    { directory: "/outside" },
    { tree: "other" },
    { environment: { ...environment, version: "bad" } },
    { profile: { ...profile, maxCpus: 16 } },
  ]) {
    await assert.rejects(provider.acquire({ ...request, ...change }));
  }
  assert.equal(state.creates, 0);
  const lease = await provider.acquire(request);
  await assert.rejects(provider.attach(lease), /not prepared/);
  await provider.prepare(lease);
  state.revision++;
  await assert.rejects(provider.attach(lease), SpawnRefused);
  state.revision--;
  await provider.attach(lease);
  state.sprite!.config.max_cpus = 16;
  await assert.rejects(provider.spawn(lease), SpawnRefused);
  state.sprite!.config.max_cpus = 2;
  state.sprite!.id = "replaced";
  await assert.rejects(provider.spawn(lease), SpawnRefused);
  await provider.detach(lease);
  await assert.rejects(provider.release(lease), /ownership/);
  assert.equal(state.deletes, 0);
  assert.equal(state.exec.length, 0);
});

test("failed preparation cleans up owned resources only, even when a create reply was lost", async (t) => {
  for (const failure of ["failStart", "loseCreate", "collision"] as const)
    await t.test(failure, async (t) => {
      const { provider, state } = await localSprites(t);
      state[failure] = true;
      assert.deepEqual(await commands(provider).start(op), {
        state: "failed",
        text: "Computer or revision unavailable",
      });
      assert.equal(state.deletes, failure === "collision" ? 0 : 1);
      assert.equal(state.exec.length, 0);
    });
});

test("publication survives a lost deletion reply without deleting twice", async (t) => {
  const { provider, state, restart } = await localSprites(t);
  const lease = await attached(provider);
  const handle = await provider.spawn(lease);
  state.socket!.send(Buffer.from([3, 0]));
  await until(async () => !!(await provider.observe(handle, 0)).exit);
  state.loseDelete = true;
  await assert.rejects(commands(provider).publish(op), /Computer request failed/);
  const resumed = await restart();
  assert.deepEqual(await commands(resumed).publish(op), { state: "succeeded", revision: 4, text: "Exit 0" });
  assert.equal(state.publications, 1);
  assert.equal(state.deletes, 1);
});

test("background stdin is framed, output is bounded, and the runtime cap requests a kill", async (t) => {
  const { provider, state } = await localSprites(t, 100);
  const lease = await attached(provider, { ...request, program: { mode: "background", command: "serve" } });
  const handle = await provider.spawn(lease);
  await provider.write(handle, Buffer.from([7]));
  await assert.rejects(provider.resize(handle, { columns: 1, rows: 1 }), /Not a terminal/);
  state.socket!.send(Buffer.concat([Buffer.from([1]), Buffer.alloc(70000, 97)]));
  state.socket!.send(Buffer.from([2, 33]));
  await until(() => state.signals.length > 0);
  assert.deepEqual(state.signals, ["KILL"]);
  assert.deepEqual(state.input, [Buffer.from([0, 7])]);
  assert.equal((await provider.reconcile(key))?.exit, null);
  const { next } = await provider.observe(handle, 0);
  assert.equal(next, 65536);
  await assert.rejects(provider.observe(handle, next), /gap/);
  state.socket!.terminate();
  await until(() => state.resume.length > 0);
  assert.equal(state.resume[0].searchParams.get("output_offset"), "70001");
  state.socket!.send(Buffer.from([3, 137]));
  await until(async () => !!(await provider.reconcile(key))?.exit);
  const result = await commands(provider).publish(op);
  assert.equal(result.state, "failed");
  assert.match(result.text!, /output truncated/);
});
