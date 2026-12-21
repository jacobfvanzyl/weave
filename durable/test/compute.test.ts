import { test } from "node:test";
import assert from "node:assert/strict";
import type { Computer, ComputeProvider, Execution, Program } from "../../compute/contract/index.ts";
import { PublicationConflict, SpawnRefused } from "../../compute/contract/index.ts";
import { commands } from "../../compute/engine/commands.ts";
import { SimulatedProvider } from "../../compute/engine/simulated.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const command: Program = { mode: "command", command: "build" };
const terminal: Program = { mode: "terminal", shell: "bash", size: { columns: 80, rows: 24 } };

function setup(lifetime: Computer["lifetime"] = "managed") {
  const request: Execution = {
    key: "turn/call",
    tree: "project",
    revision: 3,
    directory: "src",
    computer: "linux",
    environment: { id: "rust", version: "1" },
    profile: { id: "small", trust: "personal", requires: { os: "linux", tools: ["cargo"] } },
    program: command,
  };
  const machine = { id: "linux", lifetime, capabilities: { os: "linux", arch: "arm64", tools: ["cargo"] } };
  const source = { revision: 3, text: "edit" };
  const provider = new SimulatedProvider({
    read: () => source,
    publish(_tree, base, text) {
      if (base !== source.revision) throw new PublicationConflict("Conflict");
      source.text = text;
      return ++source.revision;
    },
  });
  provider.register(machine, request);
  return { provider, request, source, machine };
}

async function attach(provider: ComputeProvider, request: Execution) {
  const lease = await provider.acquire(request);
  await provider.prepare(lease);
  await provider.attach(lease);
  return lease;
}

test("readiness and exact approved revision are checked at attachment and dispatch", async () => {
  const { provider, request, source } = setup();
  assert.equal(await provider.inspect(request.computer), null);
  const lease = await provider.acquire(request);
  await assert.rejects(provider.attach(lease), /not prepared/);
  await assert.rejects(provider.spawn(lease), /No attachment/);
  await provider.prepare(lease);
  source.revision--;
  await assert.rejects(provider.attach(lease), /Revision/);
  source.revision++;
  await provider.attach(lease);
  source.revision++;
  await assert.rejects(provider.spawn(lease), SpawnRefused);
  assert.equal(await provider.reconcile(request.key), null);
  await provider.detach(lease);
  await provider.release(lease);
  assert.equal(await provider.inspect(request.computer), null);
});

test("compatible callers share a Computer but cannot replace another lease or writer", async () => {
  const { provider, request, machine } = setup();
  const first = await attach(provider, request);
  const second = await attach(provider, { ...request, key: "second", directory: "test" });
  assert.notEqual(first.id, second.id);
  assert.deepEqual(await provider.acquire(request), first);
  await assert.rejects(provider.acquire({ ...request, directory: "other" }), /key conflict/);
  const handle = await provider.spawn(first);
  await assert.rejects(provider.spawn(second), /busy/);
  await assert.rejects(provider.cancel({ ...handle, lease: second }), /Unknown process/);
  await assert.rejects(provider.detach(first), /Live/);
  await provider.cancel(handle);
  await provider.checkpoint(handle);
  await provider.detach(first);
  await provider.release(first);
  assert.deepEqual(await provider.inspect(machine.id), machine);
  const next = await provider.spawn(second);
  assert.equal(provider.inspectRun(next).execution.directory, "test");
  provider.exit(next, 0);
  await provider.checkpoint(next);
  await provider.detach(second);
  await provider.release(second);
  await provider.release(second);
  assert.equal(await provider.inspect(machine.id), null);
  await assert.rejects(provider.acquire(request), /released/);
});

test("reject incompatible targets, missing capabilities and unsafe working directories before creation", async () => {
  const { provider, request, machine } = setup();
  for (const change of [
    { tree: "other" },
    { profile: { ...request.profile, trust: "untrusted" } },
    { environment: { ...request.environment, version: "2" } },
    { directory: "/outside" },
    { directory: "a/../b" },
    { directory: "a\\b" },
  ])
    await assert.rejects(provider.acquire({ ...request, ...change }));
  provider.register(
    { ...machine, id: "bare", capabilities: { ...machine.capabilities, tools: [] } },
    request,
  );
  await assert.rejects(provider.acquire({ ...request, computer: "bare" }), /capability/);
  assert.equal(await provider.inspect("bare"), null);
  assert.equal(await provider.inspect(machine.id), null);
});

test("reconnect to a background process by key and cursor, checkpoint edits and cancel", async () => {
  const { provider, request, source } = setup("permanent");
  const lease = await attach(provider, { ...request, program: { mode: "background", command: "serve" } });
  const handle = await provider.spawn(lease);
  provider.emit(handle, { stream: "stdout", bytes: bytes("ready") });
  const first = await provider.observe(handle, 0);
  assert.equal(first.exit, null);
  assert.deepEqual(first.output, [{ stream: "stdout", bytes: bytes("ready") }]);
  provider.edit(handle, "live");
  assert.equal(await provider.checkpoint(handle), 4);
  await assert.rejects(provider.detach(lease), /Live/);
  provider.emit(handle, { stream: "stderr", bytes: bytes("warning") });
  const status = await provider.reconcile(request.key);
  assert.ok(status);
  assert.equal(status.published, null);
  assert.deepEqual((await provider.observe(status.handle, first.next)).output, [
    { stream: "stderr", bytes: bytes("warning") },
  ]);
  await assert.rejects(provider.observe(handle, 3), /cursor/);
  await assert.rejects(provider.resize(handle, terminal.size), /terminal/);
  provider.edit(handle, "final");
  await provider.cancel(handle);
  assert.deepEqual((await provider.observe(handle, 2)).exit, { kind: "cancelled" });
  await assert.rejects(provider.write(handle, bytes("no")), /ended/);
  await assert.rejects(provider.detach(lease), /unpublished/);
  assert.equal(await provider.checkpoint(handle), 5);
  assert.equal(await provider.checkpoint(handle), 5);
  await provider.detach(lease);
  await provider.release(lease);
  assert.ok(await provider.inspect(request.computer));
  assert.deepEqual(source, { revision: 5, text: "final" });
});

test("a persistent terminal keeps input, size and output independently of its viewers", async () => {
  const { provider, request } = setup();
  const lease = await attach(provider, { ...request, program: terminal });
  const handle = await provider.spawn(lease);
  await provider.write(handle, bytes("cd src\n"));
  const size = { rows: 40, columns: 120 };
  await provider.resize(handle, size);
  await assert.rejects(provider.resize(handle, { rows: 0, columns: 3 }), /size/);
  provider.emit(handle, { stream: "terminal", bytes: bytes("src$") });
  const again = await provider.spawn(lease);
  assert.deepEqual(again, handle);
  assert.deepEqual(provider.inspectRun(again).size, size);
  assert.deepEqual(provider.inspectRun(again).input, [bytes("cd src\n")]);
  assert.deepEqual((await provider.observe(again, 0)).output[0].bytes, bytes("src$"));
  assert.equal((await provider.reconcile(request.key))?.exit, null);
});

test("a concurrent edit fences publication and keeps the last dirty copy recoverable", async () => {
  const { provider, request, source } = setup();
  const lease = await attach(provider, request);
  const handle = await provider.spawn(lease);
  provider.edit(handle, "generated");
  provider.exit(handle, 1);
  source.revision++;
  source.text = "Mac edit";
  await assert.rejects(provider.checkpoint(handle), /Conflict/);
  await assert.rejects(provider.detach(lease), /unpublished/);
  await assert.rejects(provider.release(lease), /Detach/);
  assert.ok(await provider.inspect(request.computer));
  assert.equal(provider.inspectRun(handle).text, "generated");
  assert.equal(source.text, "Mac edit");
  assert.equal((await provider.reconcile(request.key))?.published, null);
});

function shell({ key, tree, revision, directory, computer, environment, profile }: Execution) {
  return {
    key,
    name: "weave_shell",
    args: { command: "build" },
    target: { tree, revision, directory, placement: { computer, environment, profile } },
  };
}

test("a lost publication reply recovers the same revision even after release", async () => {
  const { provider, request, source } = setup();
  const service = commands(provider);
  const op = shell(request);
  assert.deepEqual(await service.start(op), { state: "retry" });
  const run = await provider.reconcile(request.key);
  assert.ok(run);
  const { handle } = run;
  provider.emit(handle, { stream: "stdout", bytes: bytes("x".repeat(40000)) });
  provider.edit(handle, "result");
  provider.exit(handle, 0);
  assert.deepEqual(await service.reconcile(op), { state: "publish" });
  const checkpoint = provider.checkpoint.bind(provider);
  let calls = 0;
  provider.checkpoint = async (process) => {
    calls++;
    await checkpoint(process);
    throw Error("Lost publication reply");
  };
  await assert.rejects(service.publish(op), /Lost publication/);
  assert.deepEqual(source, { revision: 4, text: "result" });
  const receipt = await service.publish(op);
  assert.equal(receipt.state, "succeeded");
  assert.equal(receipt.revision, 4);
  assert.equal(receipt.text, "x".repeat(32768) + "\n[output truncated]");
  assert.equal(await provider.inspect(request.computer), null);
  assert.deepEqual(await service.publish(op), receipt);
  assert.equal(calls, 1);
});

test("clean up refused work but retain a lease when dispatch cannot be proven", async () => {
  const { provider, request, source } = setup();
  const service = commands(provider);
  source.revision++;
  assert.equal((await service.start(shell(request))).state, "failed");
  assert.equal(await provider.inspect(request.computer), null);
  const op = shell({ ...request, key: "ambiguous", revision: source.revision });
  provider.spawn = async () => {
    throw Error("Disconnected");
  };
  assert.deepEqual(await service.start(op), { state: "unknown" });
  assert.deepEqual(await service.reconcile(op), { state: "unknown" });
  assert.ok(await provider.inspect(request.computer));
});
