import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostProvider } from "../../compute/engine/host.ts";
import type { Replica } from "../../compute/engine/leased.ts";
import { commands, shellService } from "../../compute/engine/commands.ts";
import { gitAccess, type GitAccess, type GitBroker } from "../connections/git.ts";
import { fixtures, grant } from "../native/fixture.ts";
import { author, exerciseGit, remote, repository, run } from "./git-machine.ts";
import { binary, permanent } from "./permanent.ts";
import { open } from "./native-client.ts";
import { plain, until } from "./machine.ts";
import { replica } from "./environment-machine.ts";
import { controller, operation as placed, selection } from "./pool.ts";

const opts = { skip: !binary };
const clone = "git clone " + repository + " checkout";
const push = [
  clone,
  "cd checkout",
  "echo pushed >hello",
  "git add hello",
  "git " + author + " commit -m work",
  "git push origin main",
].join(" && ");

test("approved foreground commands clone, fetch and push through the broker", opts, async (t) => {
  const { connector, start, placement } = permanent(t);
  await start();
  await exerciseGit(t, placement, (options) => new HostProvider({ ...options, connector }));
});

async function machine(t: TestContext) {
  const { connector, start, placement, dir, root, state } = permanent(t);
  const stop = await start();
  const server = remote(t);
  function create(git?: GitAccess, name = "receipt.db", checkout: Replica = replica) {
    const db = new DatabaseSync(join(dir, name));
    try {
      const provider = new HostProvider({ connector, db, replica: checkout, plan: plain, placement, git });
      t.after(async () => {
        await provider.close();
        if (db.isOpen) db.close();
      });
      return { provider, db };
    } catch (e) {
      db.close();
      throw e;
    }
  }
  return { server, create, dir, root, state, placement, stop, start };
}

test("a queued placement keeps its original Git scope and rejects another Thread", opts, async (t) => {
  const { server, placement, create } = await machine(t);
  const { tree, environment, profile } = placement;
  const git = await server.route(placement, "owner", false);
  const { provider, db } = create(git);
  let online = false;
  const c = controller(t, [{ provider, online: () => online, price: { runMicros: 0, warmMinuteMicros: 0 } }]);
  const service = (caller: string, access?: string) =>
    c.pool.service(caller, {
      resolve: () => ({ tree, environment, profile, access, revision: 1, grant: "test" }),
      current: () => true,
    });
  const context = { ...selection, tree, environment: environment.id, directory: "" };
  assert.equal(service("other", git.reference).resolve(context), null);
  assert.equal(service("owner").resolve(context), null);
  const owner = service("owner", git.reference);
  const op = placed(owner, "git", clone, context);
  assert.ok(owner.describe(op).includes("Git fetch only " + repository));
  assert.ok(!owner.describe(op).includes(git.reference));
  assert.equal((await owner.start(op))?.state, "retry");
  server.state.active = false;
  online = true;
  assert.equal((await owner.reconcile!(op))?.state, "failed");
  assert.equal(db.prepare("SELECT * FROM leases").get(), undefined);
  assert.deepEqual(server.calls, []);
});

test("two accounts with the same Git URL use separate brokers and separate checkouts", opts, async (t) => {
  const personal = await machine(t),
    work = await machine(t);
  const brokers = new Map([...work.server.brokers, ...personal.server.brokers]);
  const first = await personal.server.issue(personal.placement, "personal");
  const second = await work.server.issue(work.placement, "work");
  const p = personal.create(gitAccess("personal", first, brokers)).provider;
  const w = work.create(gitAccess("work", second, brokers)).provider;
  const original = work.server.head();
  const [a, b] = await Promise.all([run(p, push), run(w, clone)]);
  assert.equal(a.state, "succeeded");
  assert.equal(b.state, "succeeded");
  assert.equal(personal.server.show("main:hello"), "pushed");
  assert.equal(work.server.head(), original);
  assert.equal(readFileSync(join(work.root, "checkout/hello"), "utf8"), "published\n");
  work.server.state.offline = true;
  const failed = await run(w, "git -C checkout fetch");
  assert.equal(failed.state, "failed");
  assert.deepEqual(work.server.calls, ["upload-pack"]);
  assert.deepEqual(personal.server.calls, ["upload-pack", "receive-pack"]);
  for (const { server } of [personal, work]) server.clean(JSON.stringify([a, b, failed]));
});

test("revocation during writer reservation releases it without launching a command", opts, async (t) => {
  const { server, create, placement, root } = await machine(t);
  const events: string[] = [];
  const proof = { writer: { replica: "test", id: "one" }, root: { device: "1", inode: "2" } };
  const { provider, db } = create(await server.route(placement), "writer.db", {
    binding: "writer",
    revision: async () => 1,
    ready: async () => {},
    reserve: async () => {
      events.push("reserved");
      server.state.active = false;
      return proof;
    },
    refused: async (receipt) => {
      assert.deepEqual(receipt, proof);
      events.push("released");
    },
    published: async () => assert.fail("did not launch"),
    checkpointWriter: async () => assert.fail("did not launch"),
  });
  const result = await run(provider, "touch launched && " + clone);
  assert.equal(result.state, "failed");
  assert.equal(existsSync(join(root, "launched")), false);
  assert.deepEqual(events, ["reserved", "released"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM leases WHERE active=1").get()?.n, 0);
  assert.deepEqual(server.calls, []);
});

test("only canonical credential-free Git repositories and the original caller may bind", async (t) => {
  const service = remote(t);
  const { placement } = permanent(t);
  const a = await service.issue(placement, "alpha");
  assert.throws(() => gitAccess("beta", a, service.brokers), /Invalid Git Grant/);
  for (const url of [
    "ssh://git@example.invalid/team/test.git",
    "https://test:password@example.invalid/r.git",
    repository + "?query",
    repository + "#branch",
    "https://example.invalid/../repo.git",
    "https://example.invalid/%61.git",
    "https://example.invalid/repo name.git",
    "file:///tmp/test.git",
  ]) {
    const denied = await service.issue(placement, "alpha", true, url);
    assert.throws(() => gitAccess("alpha", denied, service.brokers), /Invalid Git Grant/);
  }
  assert.deepEqual(service.calls, []);
});

test(
  "a read-only Grant rejects push, prefix matches and unapproved transports without an account fallback",
  opts,
  async (t) => {
    const { server, create, placement } = await machine(t);
    const { provider } = create(await server.route(placement, "owner", false));
    const first = server.head();
    const result = await run(
      provider,
      [
        "set -eu",
        "if git ls-remote " + repository + "-other; then exit 8; fi",
        "if git ls-remote https://other.invalid/team/fixture.git; then exit 9; fi",
        "if git ls-remote ssh://weave.invalid/else; then exit 10; fi",
        clone,
        "cd checkout",
        "if git push origin main:new; then exit 11; fi",
        "git fetch origin",
      ].join("\n"),
    );
    assert.equal(result.state, "succeeded", JSON.stringify(result));
    assert.deepEqual(server.calls, ["upload-pack", "upload-pack"]);
    assert.equal(server.head(), first);
    server.clean(JSON.stringify(result));
    server.state.offline = true;
    const offline = await run(provider, "git -C checkout fetch");
    assert.equal(offline.state, "failed");
    server.clean(JSON.stringify(offline));
    assert.equal(server.calls.length, 2);
  },
);

test(
  "a different caller, account, computer or unscoped service cannot inherit a Git installation",
  opts,
  async (t) => {
    const { server, create, placement, stop, start, root } = await machine(t);
    const other = remote(t);
    const binding = await server.route(placement);
    const { provider } = create(binding);
    const compute = shellService(provider, {
      resolve: () => null,
      describe: () => "test",
      authorized: () => true,
    });
    await assert.rejects(
      open(t, (sql, atomic) => ({ ...fixtures(sql, atomic), compute })),
      /Wrong service caller/,
    );
    const otherGrant = await other.route(placement);
    assert.throws(() => create(otherGrant), /Incompatible Computer store/);
    const alternate = await other.route({ ...placement, tree: "other" });
    assert.throws(() => create(alternate, "alternate.db"), /Incompatible access scope/);
    const unbound = await other.route({ ...placement, computer: { ...placement.computer, id: "other" } });
    assert.throws(() => create(unbound, "other.db"), /Incompatible access scope/);
    const request = {
      ...provider.binding().placement,
      tree: placement.tree,
      revision: 1,
      directory: "",
      key: "forged",
    };
    await assert.rejects(
      provider.acquire({
        ...request,
        access: otherGrant.reference,
        program: { mode: "command", command: "id" },
      }),
      /Incompatible placement/,
    );
    await assert.rejects(
      provider.acquire({ ...request, program: { mode: "background", command: "id" } }),
      /Incompatible placement/,
    );
    assert.equal((await run(provider, clone)).state, "succeeded");
    await provider.close();
    await stop();
    await start();
    for (const [i, grant] of [otherGrant, await server.route(placement, "unrelated"), undefined].entries()) {
      const wrong = create(grant, "different-" + i + ".db").provider;
      assert.equal((await run(wrong, "touch leaked")).state, "failed");
    }
    assert.equal(existsSync(join(root, "leaked")), false);
    const original = create(binding).provider;
    assert.equal((await run(original, "git -C checkout fetch")).state, "succeeded");
    assert.deepEqual(other.calls, []);
  },
);

test(
  "a process outside the approved group cannot use the helper, and revocation stops the next fetch",
  opts,
  async (t) => {
    const { server, create, placement, root, state } = await machine(t);
    const { provider } = create(await server.route(placement));
    const bridge = commands(provider);
    const key = "waiting";
    const receipt = await bridge.start({
      key,
      name: "weave_shell",
      target: { ...provider.binding(), revision: 1 },
      args: { command: "touch ready; while [ ! -f go ]; do sleep 0.05; done; " + clone },
    });
    assert.equal(receipt.state, "retry");
    await until(async () => existsSync(join(root, "ready")));
    const handle = (await provider.reconcile(key))!.handle;
    assert.throws(() =>
      execFileSync(binary!, ["git", state, handle.id, "weave.invalid", "git-upload-pack '/repository'"], {
        stdio: "pipe",
        timeout: 2000,
      }),
    );
    server.state.active = false;
    writeFileSync(join(root, "go"), "");
    await until(async () => !!(await provider.reconcile(key))?.exit);
    assert.equal((await bridge.publish({ key })).state, "failed");
    assert.deepEqual(server.calls, []);
    assert.equal(existsSync(join(root, "checkout")), false);
  },
);

test(
  "a lost push acknowledgement survives provider restart, even when the shell hides the exit code",
  opts,
  async (t) => {
    const { server, create, placement, dir, root } = await machine(t);
    server.state.lost = true;
    const git = await server.route(placement);
    const { provider, db } = create(git);
    const key = "proposal";
    const bridge = commands(provider);
    await bridge.start({
      key,
      name: "weave_shell",
      target: { ...provider.binding(), revision: 1 },
      args: { command: "(" + push + ") || touch no-reply" },
    });
    await until(async () => !!(await provider.reconcile(key))?.exit);
    assert.equal(server.show("main:hello"), "pushed");
    assert.ok(server.state.withheld > 0);
    assert.ok(existsSync(join(root, "no-reply")));
    assert.deepEqual((await provider.reconcile(key))?.exit, { kind: "exited", code: 0 });
    await provider.close();
    db.close();
    const restored = create(git).provider;
    const recovery = commands(restored);
    assert.deepEqual(await recovery.reconcile({ key }), { state: "publish" });
    assert.deepEqual(await recovery.publish({ key }), { state: "unknown", revision: 1 });
    assert.equal((await restored.reconcile(key))?.unconfirmed, true);
    assert.deepEqual(server.calls, ["upload-pack", "receive-pack"]);
    server.clean(readFileSync(join(dir, "receipt.db")));
  },
);

for (const change of ["move", "replace", "revoke", "deny", "lost"] as const) {
  test("Pi keeps the original Git Grant through a move and restart, " + change, opts, async (t) => {
    const { server, create, placement } = await machine(t);
    const other = remote(t);
    const systems: string[] = [];
    let selected = server;
    const c = await open(
      t,
      async (sql, atomic, caller) => {
        const { files } = fixtures(sql, atomic);
        const route = await selected.route(placement, caller);
        const { provider } = create(route, selected === server ? "original.db" : "other.db");
        return {
          files,
          session: (id) => ({ tree: id === "a" ? placement.tree : "elsewhere", compute: "chosen" }),
          compute: shellService(provider, {
            resolve: (req) => ({ tree: req.tree, revision: 1 }),
            describe: (op) => String(op.args.command),
            authorized: () => true,
          }),
        };
      },
      grant(undefined, (context) => systems.push(JSON.stringify(context))),
    );
    await c.thread.setHome("a");
    await c.submit("one", "run " + (change === "lost" ? push : clone));
    const proposal = await c.wait("toolProposed");
    assert.ok(proposal.approvalId);
    assert.ok(proposal.summary.includes("Git fetch and push " + repository));
    assert.deepEqual(server.calls, []);
    await c.thread.setHome("b");
    if (change === "replace") selected = other;
    if (change === "revoke") server.state.active = false;
    if (change === "lost") server.state.lost = true;
    await c.restart();
    const action = {
      kind: "answer",
      requestId: proposal.approvalId,
      answer: { kind: "decision", allow: change !== "deny" },
    };
    await c.command("answer", "one", action);
    const end = await c.wait("turnEnded");
    if (change === "lost") assert.equal(end.outcome.kind, "failed");
    if (change !== "deny")
      assert.equal(
        (await c.wait("toolEnded")).outcome,
        change === "move" ? "succeeded" : change === "lost" ? "unknown" : "failed",
      );
    await c.restart();
    await c.command("answer", "one", action);
    assert.deepEqual(
      server.calls,
      change === "move" ? ["upload-pack"] : change === "lost" ? ["upload-pack", "receive-pack"] : [],
    );
    assert.deepEqual(other.calls, []);
    for (const r of [server, other]) {
      r.clean(JSON.stringify([c.frames, systems]));
      r.clean(readFileSync(join(c.dir, "pi.sqlite")));
    }
  });
}

test("a controller can reconnect before Git starts without relaunching the shell", opts, async (t) => {
  const { server, placement, root, create } = await machine(t);
  const route = await server.route(placement);
  const { provider, db } = create(route);
  const key = "wait-for-git";
  await commands(provider).start({
    key,
    name: "weave_shell",
    target: { ...provider.binding(), revision: 1 },
    args: { command: "echo started >> marker; while [ ! -e go ]; do sleep 0.05; done; " + clone },
  });
  await until(async () => existsSync(join(root, "marker")));
  await provider.close();
  db.close();
  const recovered = create(route).provider;
  assert.equal((await commands(recovered).reconcile({ key })).state, "retry");
  writeFileSync(join(root, "go"), "");
  await until(async () => !!(await recovered.reconcile(key))?.exit);
  const result = await commands(recovered).publish({ key });
  assert.equal(result.state, "succeeded", JSON.stringify(result));
  assert.equal(readFileSync(join(root, "marker"), "utf8"), "started\n");
  assert.deepEqual(server.calls, ["upload-pack"]);
});

for (const interruption of ["disconnect", "cancel", "revoke"] as const) {
  test("a push in flight remains unconfirmed after " + interruption, opts, async (t) => {
    const { server, placement, create } = await machine(t);
    const approval = await server.issue(placement, "caller");
    const name = approval.connection.broker;
    const upstream = server.brokers.get(name)!;
    let committed = false;
    let stopped = false;
    const delayed: GitBroker = async (access, pack, signal) => {
      const peer = await upstream(access, pack, signal);
      if (pack === "upload-pack") return peer;
      return {
        ...peer,
        acknowledged: peer.acknowledged.then(() => {
          committed = true;
          return new Promise<void>((_, reject) =>
            signal.addEventListener(
              "abort",
              () => {
                stopped = true;
                reject(Error("acknowledgement lost"));
              },
              { once: true },
            ),
          );
        }),
      };
    };
    const route = gitAccess("caller", approval, new Map([[name, delayed]]));
    const { provider, db } = create(route);
    const key = "in-flight";
    await commands(provider).start({
      key,
      name: "weave_shell",
      target: { ...provider.binding(), revision: 1 },
      args: { command: push },
    });
    await until(async () => committed);
    assert.equal(server.show("main:hello"), "pushed");
    const running = await provider.reconcile(key);
    assert.ok(running?.unconfirmed);
    assert.equal(running.exit, null);
    if (interruption === "revoke") server.state.active = false;
    if (interruption === "cancel") await provider.cancel(running.handle);
    if (interruption !== "disconnect") await until(async () => stopped);
    await provider.close();
    assert.ok(stopped);
    db.close();
    const restored = create(route).provider;
    await until(async () => !!(await restored.reconcile(key))?.exit);
    assert.deepEqual(await commands(restored).publish({ key }), { state: "unknown", revision: 1 });
    assert.deepEqual(server.calls, ["upload-pack", "receive-pack"]);
  });
}
