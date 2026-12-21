import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SpawnRefused } from "../../compute/contract/index.ts";
import { execution, filesOnly } from "../../compute/engine/resources.ts";
import { Processes } from "../../compute/processes/index.ts";
import type { ClientAction, Plan, ProcessClient } from "../../compute/processes/contract.ts";
import { controller } from "./pool.ts";
import { localSprites, request, until } from "./local-sprites.ts";

const { tree, environment, profile, computer } = request;
const command = { kind: "plan", key: "repeat", command: "printf result" } as const;
const start = ({ id, approval }: Plan) => ({ kind: "start", id, approval }) as const;
const denied = /Process or permission unavailable/;

// The transport authenticates the client. A different principal records a
// decision on the trusted side. Neither credential is an action argument.
async function fixture(t: TestContext, enabled = true) {
  const sprite = await localSprites(t);
  const { state } = sprite;
  const flags = { online: true, offered: true, authOffline: false };
  const offer = {
    provider: sprite.provider,
    price: { runMicros: 10, warmMinuteMicros: 0 },
    online: () => flags.online,
  };
  const db = controller(t, [offer], 40);
  const clients = new Map([
    ["login-A", "person"],
    ["login-B", "wt-" + "x".repeat(22)],
  ]);
  const approved = new Map<string, string>();
  const revoked = new Set<string>();
  const options = execution(filesOnly("files", tree, "Work"), environment, "default", [computer]);

  function open() {
    return new Processes({
      pool: db.pool,
      pollMs: 0,
      now: () => 1000,
      clients: enabled
        ? {
            active: (id) => {
              if (flags.authOffline) throw Error("private login backend");
              return [...clients.values()].includes(id) && !revoked.has(id);
            },
            resources: () => ({
              options: flags.offered ? options : [],
              defaults: { tree, compute: "default", environment: environment.id },
            }),
            approved: (id, plan) => approved.get(id + "/" + plan.id) === plan.approval,
          }
        : undefined,
      // The owner has a different inventory. A client never inherits it.
      resources: () => ({ options: [] }),
      select: (_caller, req) => (req.tree && req.tree !== tree ? null : { tree, compute: "default" }),
      policy: () => ({
        resolve: () => ({
          tree,
          environment,
          profile,
          grant: "fixture",
          revision: state.revision,
          maxCostMicros: 10,
        }),
        current: (op) => op.target.grant === "fixture" && op.target.tree === tree,
      }),
    });
  }
  let service = open();
  t.after(() => service.close());
  return {
    db,
    state,
    sprite,
    approved,
    revoked,
    flags,
    get service() {
      return service;
    },
    connect(credential: string) {
      const principal = clients.get(credential);
      if (!principal) throw Error("Unauthenticated");
      return service.client(principal);
    },
    async restart() {
      await service.close();
      offer.provider = await sprite.restart();
      await db.restart();
      service = open();
    },
    async settle(id: string, wanted: string) {
      await until(async () => {
        await service.tick();
        const reply = await service.person({ kind: "inspect", id });
        return reply.kind === "status" && reply.process.state === wanted;
      });
    },
  };
}

async function plan(client: ProcessClient, action: ClientAction = command) {
  const reply = await client.request(action);
  assert.equal(reply.kind, "plan");
  return reply;
}
async function inspect(client: ProcessClient, id: string) {
  const reply = await client.request({ kind: "inspect", id });
  assert.equal(reply.kind, "status");
  return reply.process;
}

test("without a Thread, one authenticated client discovers, plans, recovers output and cancels", async (t) => {
  const f = await fixture(t);
  const { state } = f;
  assert.throws(() => f.connect("bad-login"), /Unauthenticated/);
  const alice = f.connect("login-A");
  const menu = await alice.request({ kind: "resources" });
  assert.equal(menu.kind, "resources");
  const choice = menu.choices.options.find((option) => option.computer === computer)!;
  const action = { ...command, choice: choice.id, expected: menu.choices.revision };
  await assert.rejects(plan(alice, { ...action, expected: "stale" }), /choice changed/);
  const [first, second] = await Promise.all([plan(alice, action), plan(alice, action)]);
  assert.deepEqual(first, second);
  assert.match(first.summary, /Computer linux.*at revision 3/);
  assert.doesNotMatch(first.summary, /Pi can send|only-a-local-test-token/);
  await assert.rejects(plan(alice, { ...action, command: "other" }), /Conflicting launch key/);
  await assert.rejects(alice.request(start(first)), denied);
  assert.equal(state.creates, 0);
  assert.equal(f.db.pool.spentMicros, 0);
  f.approved.set("person/" + first.id, first.approval);
  const { id } = first;
  await Promise.all([alice.request(start(first)), alice.request(start(first))]);
  await f.service.tick();
  const begun = await inspect(alice, id);
  assert.equal(begun.state, "running");
  assert.equal(begun.threadId, null);
  assert.equal(begun.controller, null);
  assert.equal(begun.computer, computer);
  assert.equal(begun.revision, 3);
  const job = f.service.store.read(id);
  assert.equal(job.caller, "client:person");
  assert.deepEqual(Object.keys(job.op).sort(), ["args", "key", "name", "service", "target"]);
  assert.doesNotMatch(JSON.stringify(job), /login-A|only-a-local-test-token/);
  state.socket!.send(Buffer.from([1, 65, 66]));
  await until(async () => {
    const reply = await alice.request({ kind: "logs", id });
    return reply.kind === "logs" && reply.next === 2;
  });

  // Drop the client and the controller, then retry the original plan/start.
  await f.restart();
  await assert.rejects(alice.request({ kind: "list" }), denied);
  const resumed = f.connect("login-A");
  assert.deepEqual(await plan(resumed, action), first);
  await resumed.request(start(first));
  await f.service.tick();
  await until(() => state.resume.length === 1);
  state.socket!.send(Buffer.from([2, 67]));
  await until(async () => {
    const page = await resumed.request({ kind: "logs", id, cursor: 2 });
    assert.equal(page.kind, "logs");
    if (page.next !== 3) return false;
    assert.equal(page.gap, false);
    assert.deepEqual(page.output, [{ stream: "stderr", data: "Qw==" }]);
    return true;
  });
  const stop = { kind: "stop", key: "stop", id } as const;
  await Promise.all([resumed.request(stop), resumed.request(stop)]);
  await f.service.tick();
  assert.deepEqual(state.signals, ["TERM"]);
  state.socket!.send(Buffer.from([3, 143]));
  await f.settle(id, "cancelled");
  assert.equal((await inspect(resumed, id)).published, 4);
  assert.equal(state.exec.length, 1);
  assert.equal(state.publications, 1);
  assert.equal(state.deletes, 1);
  assert.equal(f.db.pool.spentMicros, 10);
});

test("a queued approval and routing ticket from 911d4d11 survive an upgrade", async (t) => {
  // Recorded by the previous controller with its Computer offline. Seeding
  // both stores preserves the original provider nonce, pool ID and hashes.
  const { pool, job, ticket } = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures/process-before-356.json"), "utf8"),
  );
  const f = await fixture(t, false);
  const { db, state } = f;
  assert.throws(() => f.connect("login-A"), denied);
  f.sprite.db.prepare("UPDATE computer_source SET nonce=?").run(ticket.source);
  db.db.prepare("UPDATE compute_pool SET id=?").run(pool);
  db.db
    .prepare(
      `INSERT INTO compute_queue(id,digest,computer,source,state,deadline,charge,lease)
    VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(
      ticket.id,
      ticket.digest,
      ticket.computer,
      ticket.source,
      ticket.state,
      ticket.deadline,
      ticket.charge,
      ticket.lease,
    );
  db.db
    .prepare(
      `INSERT INTO processes(id,caller,request,approved,active,created,data)
    VALUES(?,?,?,1,1,?,?)`,
    )
    .run(job.info.id, job.caller, job.op.key, job.info.createdAt, JSON.stringify(job));
  await f.restart();
  const retry = { kind: "plan", key: "old-request", command: "printf legacy" } as const;
  assert.deepEqual(await f.service.person(retry), job.plan);
  await f.service.person(start(job.plan));
  await f.service.tick();
  assert.equal(state.exec.length, 1);
  assert.equal(db.pool.spentMicros, 10);
  state.socket!.send(Buffer.from([3, 7]));
  await f.settle(job.info.id, "failed");
  await f.restart();
  const recovered = await f.service.person(start(job.plan));
  assert.equal(recovered.kind, "status");
  assert.equal(recovered.process.exitCode, 7);
  assert.equal(recovered.process.published, 4);
  assert.equal(state.deletes, 1);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM compute_queue").get()?.n, 1);
  assert.equal(state.exec.length, 1);
});

test("clients cannot impersonate the owner, approve work, or access a sibling's Process", async (t) => {
  const f = await fixture(t);
  const alice = f.connect("login-A");
  const bob = f.connect("login-B");
  assert.deepEqual(Object.keys(alice), ["request"]);
  assert.throws(() => f.service.client("client:person"), denied);
  assert.throws(() => f.service.client("other"), denied);

  f.flags.offered = false;
  await assert.rejects(plan(alice), /choice changed/);
  f.flags.offered = true;
  const one = await plan(alice);
  const two = await plan(bob);
  const owner = await f.service.person(command);
  assert.equal(owner.kind, "plan");
  assert.equal(new Set([one.id, two.id, owner.id]).size, 3);
  assert.equal(new Set([one.approval, two.approval, owner.approval]).size, 3);
  const { id } = one;
  f.approved.set("person/" + id, one.approval);
  await assert.rejects(alice.request({ ...start(one), approval: two.approval }), denied);
  await assert.rejects(bob.request(start(one)), denied);
  await assert.rejects(bob.request(start(two)), denied);
  await assert.rejects(f.service.person(start(one)), denied);
  await assert.rejects(alice.request(start(owner)), denied);
  await alice.request(start(one));
  await f.service.tick();
  const empty = await bob.request({ kind: "list" });
  assert.deepEqual(empty, { kind: "list", processes: [], before: null });
  await assert.rejects(bob.request({ kind: "inspect", id }), denied);
  await assert.rejects(bob.request({ kind: "logs", id }), denied);
  await assert.rejects(bob.request({ kind: "stop", id, key: "stop" }), denied);
  const visible = await f.service.person({ kind: "list" });
  assert.equal(visible.kind, "list");
  assert.deepEqual(
    visible.processes.map((p) => p.id),
    [id],
  );
  assert.doesNotMatch(JSON.stringify(visible), /client:|login-A|fixture|only-a-local-test-token/);
  for (const invalid of [
    { ...command, caller: null },
    { ...command, role: "person" },
    { ...command, threadId: id },
    { ...command, project: "other" },
    { ...command, tree },
    { ...command, provider: "linux" },
    { ...command, command: 42 },
    { ...start(one), approved: true },
    { kind: "plan", key: "tty", shell: "bash" },
    { kind: "input", id, key: "input", epoch: 0, text: "no" },
    { kind: "resize", id, key: "resize", epoch: 0, columns: 100, rows: 40 },
    { kind: "handoff", id, key: "give", epoch: 0 },
    { kind: "background", id, key: "promote" },
    { kind: "extend", id, key: "spend", hours: 1 },
    { kind: "logs", id, cursor: -1 },
  ])
    await assert.rejects(alice.request(invalid as ClientAction), denied);
  assert.equal(f.state.exec.length, 1);
  assert.deepEqual(f.state.signals, []);
  f.state.socket!.send(Buffer.from([3, 0]));
  await f.settle(id, "succeeded");
});

async function admitted(t: TestContext) {
  const f = await fixture(t);
  const client = f.connect("login-A");
  const original = await plan(client);
  const { id } = original;
  f.approved.set("person/" + id, original.approval);
  await client.request(start(original));
  return { f, client, original, id };
}

test("private service errors stay behind the port and unavailable authentication fails closed", async (t) => {
  const { f, client, id } = await admitted(t);
  await f.service.tick();
  const unavailable = { message: "Process or permission unavailable" };
  const logs = t.mock.method(f.sprite.provider, "logs", () => {
    throw Error("private path or credential in provider failure");
  });
  await assert.rejects(client.request({ kind: "logs", id }), unavailable);
  assert.equal(logs.mock.callCount(), 1);
  logs.mock.restore();
  f.flags.authOffline = true;
  assert.throws(() => f.connect("login-A"), unavailable);
  await assert.rejects(client.request({ kind: "list" }), unavailable);
  f.state.socket!.send(Buffer.from([3, 0]));
  await f.settle(id, "succeeded");
  assert.equal(f.state.publications, 1);
  assert.equal(f.state.deletes, 1);
});

test("revoking a client withdraws queued work without allowing a new launch or debit", async (t) => {
  const { f, client, id } = await admitted(t);
  f.flags.online = false;
  await f.service.tick();
  assert.equal((await inspect(client, id)).state, "queued");
  f.revoked.add("person");
  f.flags.online = true;
  await assert.rejects(client.request({ kind: "resources" }), denied);
  await assert.rejects(client.request({ kind: "logs", id }), denied);
  assert.throws(() => f.connect("login-A"), denied);
  await f.restart();
  await f.settle(id, "failed");
  assert.equal(f.state.creates, 0);
  assert.equal(f.db.pool.spentMicros, 0);
});

test("a missing launch receipt retains the lease across duplicate delivery and restart", async (t) => {
  const { f, client, id, original } = await admitted(t);
  f.state.loseHandshake = true;
  await f.service.tick();
  const uncertain = await inspect(client, id);
  assert.equal(uncertain.state, "unknown");
  assert.match(uncertain.detail, /Do not repeat/);
  assert.equal(uncertain.exitCode, null);
  assert.equal(uncertain.published, null);
  f.state.loseHandshake = false;
  await f.restart();
  const next = f.connect("login-A");
  assert.deepEqual(await plan(next), original);
  await next.request(start(original));
  await f.service.tick();
  assert.deepEqual(await inspect(next, id), uncertain);
  assert.equal(f.db.pool.spentMicros, 10);
  assert.equal(f.state.exec.length, 1);
  assert.equal(f.state.publications, 0);
  assert.equal(f.state.deletes, 0);
});

test("a proven pre-launch refusal releases the lease without inventing an exit or publication", async (t) => {
  const { f, client, id, original } = await admitted(t);
  const spawn = t.mock.method(f.sprite.provider, "spawn", async () => {
    throw new SpawnRefused("test only");
  });
  await f.service.tick();
  const failed = await inspect(client, id);
  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(failed.state, "failed");
  assert.match(failed.detail, /refused before execution/);
  assert.equal(failed.exitCode, null);
  assert.equal(failed.published, null);
  await f.restart();
  await f.connect("login-A").request(start(original));
  await f.service.tick();
  assert.equal(f.state.exec.length, 0);
  assert.equal(f.state.publications, 0);
  assert.equal(f.state.deletes, 1);
});

test("exit precedes publication and release, even after conflict, restart and revocation", async (t) => {
  const { f, client, id } = await admitted(t);
  await f.service.tick();
  f.state.conflict = true;
  f.state.socket!.send(Buffer.from([3, 7]));
  await f.settle(id, "conflict");
  const pending = await inspect(client, id);
  assert.equal(pending.exitCode, 7);
  assert.equal(pending.published, null);
  assert.equal(f.state.deletes, 0);
  assert.equal(f.state.publications, 0);
  f.revoked.add("person");
  await f.restart();
  await f.service.tick();
  assert.equal(f.state.deletes, 0);
  f.state.conflict = false;
  await f.settle(id, "failed");
  const recovered = await f.service.person({ kind: "inspect", id });
  assert.equal(recovered.kind, "status");
  assert.equal(recovered.process.exitCode, 7);
  assert.equal(recovered.process.published, 4);
  assert.equal(f.state.exec.length, 1);
  assert.equal(f.state.publications, 1);
  assert.equal(f.state.deletes, 1);
  assert.equal(f.db.pool.spentMicros, 10);
});
