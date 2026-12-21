import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Compute, running, type ExecutionReport, type Machine, type Registration } from "../index.ts";

export function sandbox(t: TestContext) {
  const root = mkdtempSync("/tmp/compute-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = (name: string) => {
    const store = new DatabaseSync(join(root, name + ".db"));
    t.after(() => store.close());
    return store;
  };
  return { root, db };
}
export async function untilDone(c: Compute, id: string, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    await c.tick();
    const r = (await c.request({ kind: "status", id })) as ExecutionReport;
    if (!running.has(r.info.state)) return r;
    if (Date.now() > end) throw Error(JSON.stringify(r));
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
}
export const free = { runMicros: 0, warmMinuteMicros: 0 };
export function instance(reg: Registration, db: DatabaseSync) {
  return new Compute({ computers: [reg], db, authorize: () => true, pollMs: 0, budgetMicros: 10000 });
}
export function simulated() {
  let launches = 0,
    releases = 0,
    stops = 0,
    acquisitions = 0;
  const m: Machine = {
    description: {
      id: "here",
      identity: "install-A",
      capabilities: { os: "linux", arch: "amd64", tools: [] },
      price: free,
      wake: "never",
      lifetime: "permanent",
      terminal: false,
      directories: true,
    },
    online: () => true,
    acquire: async () => {
      acquisitions++;
    },
    start: async ({ id }) => {
      launches++;
      return { process: id, stdout: 0, stderr: 0 };
    },
    read: async (remote) => ({
      next: { ...remote, stdout: 3 },
      output: remote.stdout ? [] : [{ stream: "stdout", bytes: Buffer.from("ok\n") }],
      exit: stops ? { kind: "cancelled" } : { kind: "exited", code: 7 },
    }),
    stop: async () => {
      stops++;
    },
    release: async () => {
      releases++;
    },
    close: async () => {},
  };
  return { m, counts: () => ({ launches, stops, releases, acquisitions }) };
}

// Shared contract across every adapter, after reconnect or controller reopen.
export async function checkReceipt(c: Compute, request: import("../index.ts").Intent, id: string) {
  const descriptor = c.inspect(request.computer);
  assert.ok(descriptor.permissions.includes("run"));
  assert.equal(descriptor.id, request.computer);
  const old = await c.exec(request);
  assert.equal(old.info.id, id);
  assert.equal(old.info.exitCode, 7);
  assert.equal(old.info.tree, null);
  assert.equal(old.info.published, null);
  assert.equal(old.files, undefined);
  assert.equal(old.info.state, "failed");
  const history = await c.request({ kind: "commands", computer: request.computer });
  assert.ok(history.kind === "commands");
  assert.equal(history.commands.filter((x) => x.id === id).length, 1);
  const replay = await c.resume(id);
  assert.ok(replay.kind === "execution");
  assert.equal(replay.info.id, id);
  await assert.rejects(c.exec({ ...request, program: { argv: ["other"] } }));
}
