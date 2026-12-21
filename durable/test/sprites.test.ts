import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { SpawnRefused, type ComputeProvider } from "../../compute/contract/index.ts";
import { commands } from "../../compute/engine/commands.ts";
import { localSprites, request, until } from "./local-sprites.ts";
import { example } from "./environment-machine.ts";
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

test("Sprite prepares once over private stdin, checks after wake and restores the same prefix for execution", async (t) => {
  const plan = example(tree);
  const { provider, state, restart, db } = await localSprites(t, 60000, plan);
  const execution = { ...request, environment: plan.environment };
  await assert.rejects(provider.acquire(request), /placement/);
  assert.equal(state.creates, 0);
  const lease = await provider.acquire(execution);
  state.setup = "drop";
  await assert.rejects(provider.prepare(lease), /preparation/);
  await assert.rejects(provider.attach(lease), /not prepared/);
  assert.equal(state.exec.length, 0);
  const prefix = String(db.prepare("SELECT directory FROM preparation").get()?.directory);
  state.setup = "ok";
  const recovered = await restart();
  await recovered.prepare(lease);
  await recovered.attach(lease);
  const again = await restart();
  await again.attach(lease);
  await again.prepare(lease);
  assert.equal(state.preparations.length, 2);
  state.sprite!.status = "cold";
  const run = await again.spawn(lease);
  assert.equal(state.starts, 2);
  assert.equal(state.preparations.length, 3);
  for (const [i, { url, stdin }] of state.preparations.entries()) {
    assert.deepEqual(url.searchParams.getAll("cmd"), [
      "/usr/bin/env",
      "-i",
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-s",
    ]);
    assert.equal(stdin.includes(prefix), true);
    assert.equal(stdin.includes("printf P"), i === 0);
    assert.doesNotMatch(stdin, /local-test-token|\/workspace/);
    if (i > 0) assert.doesNotMatch(stdin, /mkdir|chmod|CANARY|--noprofile/);
  }
  assert.doesNotMatch(JSON.stringify([state.sprite, state.exec]), /fixture-tool|printf P|local-test-token/);
  assert.ok(state.exec[0].searchParams.getAll("cmd").includes("HOME=/var/tmp/" + prefix));
  assert.equal(state.exec[0].searchParams.get("dir"), "/workspace/my dir");
  state.socket!.send(Buffer.from([3, 0]));
  await until(async () => !!(await again.reconcile(key))?.exit);
  assert.equal((await again.observe(run, 0)).output.length, 0);
  assert.equal((await commands(again).publish(op)).state, "succeeded");
  assert.equal(state.deletes, 1);
});

test("a partial or failed Sprite setup cannot run a command or destroy a replacement", async (t) => {
  for (const mode of ["incomplete", "failed", "replaced"] as const) {
    await t.test(mode, async (t) => {
      const plan = example(tree);
      const { provider, state } = await localSprites(t, 60000, plan);
      state.setup = mode;
      const start = commands(provider).start({
        ...op,
        target: { ...op.target, placement: { ...op.target.placement, environment: plan.environment } },
      });
      if (mode === "replaced") await assert.rejects(start, /ownership/);
      else assert.deepEqual(await start, { state: "failed", text: "Environment preparation failed" });
      assert.equal(state.preparations.length, 1);
      assert.equal(state.exec.length, 0);
      assert.equal(state.deletes, mode === "replaced" ? 0 : 1);
    });
  }
});

test("closing during setup abandons the private connection and never replays a Project script", async (t) => {
  const plan = example(tree);
  const { provider, state, restart } = await localSprites(t, 60000, plan);
  const lease = await provider.acquire({ ...request, environment: plan.environment });
  state.setup = "hang";
  const pending = assert.rejects(provider.prepare(lease), /Environment preparation failed/);
  await until(() => state.preparations.length === 1);
  await provider.close();
  await pending;
  state.setup = "failed";
  const recovered = await restart();
  await assert.rejects(recovered.prepare(lease), /Environment preparation failed/);
  assert.equal(state.preparations.length, 2);
  assert.doesNotMatch(state.preparations[1].stdin, /printf P|mkdir|chmod/);
  assert.equal(state.exec.length, 0);
  await recovered.release(lease);
  assert.equal(state.deletes, 1);
});

test("a replacement between a successful check and launch receives no command", async (t) => {
  const { provider, state } = await localSprites(t);
  const lease = await attached(provider);
  state.setup = "replaced";
  await assert.rejects(provider.spawn(lease), SpawnRefused);
  assert.equal(state.exec.length, 0);
  await provider.detach(lease);
  await assert.rejects(provider.release(lease), /ownership/);
  assert.equal(state.deletes, 0);
});

test("long Sprite argv uses one delimited input frame, never a partial script or a reconnect replay", async (t) => {
  const { provider, state, restart } = await localSprites(t);
  const command = "printf '✓\\n'\n# " + " +&漢".repeat(800) + "\nexit 7\n";
  const lease = await attached(provider, { ...request, program: { mode: "command", command } });
  await provider.spawn(lease);
  await until(() => state.input.length === 2);
  const url = state.exec[0];
  assert.ok(url.href.length < 4096);
  const argv = url.searchParams.getAll("cmd").slice(-3);
  assert.deepEqual(argv.slice(0, 2), ["/bin/bash", "-c"]);
  assert.ok(!argv[2].includes("✓"));
  const body = Buffer.from(command + "\0");
  assert.deepEqual(state.input, [Buffer.concat([Buffer.from([0]), body]), Buffer.from([4])]);
  for (const complete of [false, true]) {
    const result = spawnSync(argv[0], argv.slice(1), {
      input: complete ? body : body.subarray(0, -1),
      env: { PATH: "/bin:/usr/bin" },
      timeout: 5000,
    });
    assert.equal(result.status, complete ? 7 : 125);
    assert.equal(result.stdout.toString(), complete ? "✓\n" : "");
  }
  const next = await restart();
  await until(() => state.resume.length === 1 && state.input.length >= 3);
  assert.deepEqual(state.input.slice(2), [Buffer.from([4])]);
  state.socket!.send(Buffer.from([3, 7]));
  await until(async () => (await commands(next).reconcile(op)).state === "publish");
  assert.equal((await commands(next).publish(op)).state, "failed");
  assert.equal(state.exec.length, 1);
});

test("oversized Sprite PTY scripts cannot claim a lease or inject input", async (t) => {
  const { provider, state, db } = await localSprites(t);
  const program = {
    mode: "terminal" as const,
    size: { columns: 80, rows: 24 },
    shell: "/bin/bash",
    command: "é".repeat(2000),
  };
  await assert.rejects(provider.acquire({ ...request, program }), SpawnRefused);
  assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 0);
  assert.equal(state.creates, 0);
  assert.deepEqual(state.input, []);
});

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
  assert.deepEqual(query.getAll("cmd").slice(-3), ["/bin/bash", "-c", op.args.command]);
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

test("an interrupted cleanup cannot transfer an installation to a new Sprite", async (t) => {
  const fixture = await localSprites(t);
  const { provider, state, restart, db } = fixture;
  const first = await attached(provider);
  const directory = () => fixture.db.prepare("SELECT directory FROM preparation").get()?.directory;
  const prefix = directory();
  assert.ok(prefix);
  await provider.detach(first);
  // Remote deletion succeeded but SQLite could not forget the installation.
  db.exec(`CREATE TRIGGER interrupt BEFORE DELETE ON preparation
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await assert.rejects(provider.release(first), /interrupted/);
  assert.equal(state.deletes, 1);
  assert.equal(directory(), prefix);
  assert.ok(JSON.parse(String(db.prepare("SELECT machine FROM computer").get()?.machine))?.deleting);
  db.exec("DROP TRIGGER interrupt");
  const recovered = await restart();
  await recovered.release(first);
  assert.equal(directory(), undefined);
  const second = await attached(recovered, { ...request, key: "second" });
  assert.notEqual(directory(), prefix);
  assert.match(state.preparations[1].stdin, /mkdir/);
  await recovered.detach(second);
  await recovered.release(second);
  assert.equal(state.deletes, 2);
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
