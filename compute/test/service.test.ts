import { test } from "node:test";
import assert from "node:assert/strict";
import { Compute, register, type Workspace, type ExecutionReport } from "../index.ts";
import { simulated, sandbox, untilDone } from "./support.ts";
const input = { computer: "here", key: "one", program: { argv: ["test", "hello"] } };
const work = { kind: "directory", reference: "a" } as const;
test("the install and request key pin the same command after restart, without a filesystem", async (t) => {
  const { db } = sandbox(t);
  const { m, counts } = simulated();
  const open = () =>
    new Compute({ db: db("jobs"), computers: [register(m, db("m"))], authorize: () => true, pollMs: 0 });
  let c = open();
  assert.equal(c.list()[0].available, true);
  assert.equal(c.inspect("here").terminal, false);
  await assert.rejects(c.exec({ ...input, work }));
  await assert.rejects(c.exec({ ...input, program: { ...input.program, pty: true } }));
  assert.equal(counts().acquisitions, 0);
  const a = await Promise.all([c.exec(input), c.exec(input)]);
  assert.equal(a[0].info.id, a[1].info.id);
  const id = a[0].info.id;
  await c.tick();
  await c.close();
  c = open();
  const b = await untilDone(c, id);
  assert.equal(b.info.exitCode, 7);
  assert.equal(b.info.state, "failed");
  assert.equal(b.info.tree, null);
  assert.equal(b.info.revision, null);
  assert.equal(b.info.published, null);
  assert.equal((await c.exec(input)).info.id, id);
  const o = (await c.request({ kind: "output", id, cursor: 1 })) as ExecutionReport;
  assert.equal(Buffer.from(o.output[0].data, "base64").toString(), "k\n");
  await assert.rejects(c.exec({ ...input, program: { argv: ["other"] } }));
  assert.deepEqual(counts(), { acquisitions: 1, launches: 1, releases: 1, stops: 0 });
  await c.close();
  m.description.identity = "another";
  assert.throws(open, /Incompatible/);
});
test("a revoked command cannot hide unrelated history or leak through the Computer filter", async (t) => {
  const { db } = sandbox(t);
  const { m } = simulated();
  let revoked = false;
  const c = new Compute({
    db: db("j"),
    computers: [register(m, db("m"))],
    pollMs: 0,
    authorize: (_, action, request) => !revoked || action !== "inspect" || request?.key !== input.key,
  });
  const older = (await c.exec(input)).info.id;
  await untilDone(c, older);
  const newer = (await c.exec({ ...input, key: "two" })).info.id;
  await untilDone(c, newer);
  revoked = true;
  await assert.rejects(c.request({ kind: "status", id: older }));
  for (const computer of [undefined, "here"]) {
    const r = await c.request({ kind: "commands", computer });
    assert.ok(r.kind === "commands");
    assert.deepEqual(
      r.commands.map((j) => j.id),
      [newer],
    );
  }
  await c.close();
});
test("denial, offline, changed grant, budget and unknown dispatch do not fall back", async (t) => {
  const { db } = sandbox(t);
  const { m, counts } = simulated();
  let active = true,
    online = false;
  m.online = () => online;
  m.description.price = { runMicros: 1, warmMinuteMicros: 0 };
  m.start = async () => {
    throw Error("ambiguous");
  };
  let c = new Compute({ db: db("j"), computers: [register(m, db("m"))], authorize: () => active, pollMs: 0 });
  await assert.rejects(c.exec(input), /offline/);
  online = true;
  await assert.rejects(c.exec(input), /Budget/);
  await c.close();
  const open = () =>
    new Compute({
      db: db("j"),
      computers: [register(m, db("m"))],
      authorize: () => active,
      pollMs: 0,
      budgetMicros: 2,
    });
  c = open();
  const pending = await c.exec(input);
  active = false;
  assert.deepEqual(c.list(), []);
  await c.tick();
  await assert.rejects(c.resume(pending.info.id));
  active = true;
  assert.equal((await untilDone(c, pending.info.id)).info.state, "failed");
  const job = await c.exec({ ...input, key: "unknown" });
  assert.equal((await untilDone(c, job.info.id)).info.state, "unknown");
  await c.close();
  c = open();
  assert.equal((await c.exec({ ...input, key: "unknown" })).info.state, "unknown");
  assert.equal(counts().acquisitions, 1);
  assert.equal(counts().releases, 0);
  await c.close();
});
test("an offline return is independent of command exit and can be claimed once", async (t) => {
  const { db } = sandbox(t);
  const { m, counts } = simulated();
  let captures = 0,
    applied = 0,
    authorized = true;
  const adapter: Workspace = {
    accepts: () => true,
    prepare: async () => ({ state: "ready", input: "one" }),
    verify: async () => "place",
    capture: async (binding, source) => {
      assert.ok(binding.id.startsWith("wp-"));
      assert.equal(source, "one");
      if (!captures++) throw Error("lost receipt");
      return { state: "secured", root: "two" };
    },
    resume: async () => {
      applied++;
      return { state: "applied", root: "two" };
    },
  };
  const open = () =>
    new Compute({
      db: db("j"),
      computers: [register(m, db("m"))],
      workspace: adapter,
      authorize: () => authorized,
      pollMs: 0,
    });
  let c = open();
  const id = (await c.exec({ ...input, work })).info.id;
  await c.tick();
  assert.equal(counts().releases, 0);
  await c.close();
  c = open();
  const r = await untilDone(c, id);
  assert.equal(r.files?.state, "secured");
  assert.equal(r.info.exitCode, 7);
  assert.equal(counts().releases, 1);
  authorized = false;
  await assert.rejects(c.resume(id));
  authorized = true;
  const a = (await Promise.all([c.resume(id), c.resume(id)])) as ExecutionReport[];
  assert.equal(a[0].files?.state, "applied");
  assert.equal(applied, 1);
  assert.equal(counts().launches, 1);
  await c.close();
});

test("a machine disconnect after input preparation releases the source only before dispatch", async (t) => {
  const { db } = sandbox(t);
  const { m, counts } = simulated();
  let verified = false,
    refusals = 0;
  m.online = () => !verified;
  const adapter: Workspace = {
    accepts: () => true,
    prepare: async () => ({ state: "ready", input: "base" }),
    verify: async () => {
      verified = true;
      return "private";
    },
    refused: async () => {
      refusals++;
    },
    capture: async () => assert.fail("unstarted run cannot publish"),
    resume: async () => assert.fail("nothing to resume"),
  };
  const c = new Compute({
    db: db("controller"),
    computers: [register(m, db("machine"))],
    workspace: adapter,
    authorize: () => true,
    pollMs: 0,
  });
  const id = (await c.exec({ ...input, work })).info.id;
  const r = await untilDone(c, id);
  assert.equal(counts().launches, 0);
  assert.equal(refusals, 1);
  assert.equal(r.files?.state, "blocked");
  await c.close();
});
