import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { commands, HostProvider, nativeFiles, PandoReplica, TreeCatalog, WorkingTree } from "./index.ts";
import { processTools } from "../durable/native/processes.ts";
import { PublicationConflict, SpawnRefused, type Execution } from "../protocol/compute/index.ts";
import { ComputerPool } from "../durable/compute/pool.ts";
import { NativeProcesses } from "../durable/native/process-controller.ts";
import { start, info, logs } from "../durable/test/process-fixture.ts";
import type { Operation } from "../durable/native/types.ts";

import { assertNotStored } from "./catalog-fixture.ts";
import { host, nativeComputer, until } from "./host-fixture.ts";
import { author, remote, repository as gitURL } from "../durable/test/git-machine.ts";
const mode = "--unencrypted-dev";

async function fixture(
  t: TestContext,
  lifetime: "permanent" | "disposable" = "permanent",
  wrongRoot = false,
  serviceGit?: ReturnType<typeof remote>,
  live = false,
) {
  const dir = realpathSync(mkdtempSync("/tmp/wve322-"));
  const repository = dir + "/repo",
    state = dir + "/state",
    machine = dir + "/machine",
    work = dir + "/work";
  const children: ChildProcess[] = [];
  let db = new DatabaseSync(dir + "/private.db"),
    provider: HostProvider | undefined;
  t.after(async () => {
    await provider?.close();
    db.close();
    for (const child of children.reverse())
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "exit");
        child.kill();
        await closed;
      }
    rmSync(dir, { recursive: true, force: true });
  });
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(resolve("target/debug/pandofs"), [mode, "--json", ...args], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  mkdirSync(dir + "/seed");
  writeFileSync(dir + "/seed/base", "initial");
  cli("init", repository);
  const catalog = new TreeCatalog(db, { mode, repository, binary: resolve("target/debug/weave-import") });
  const project = "compute";
  const preview = await catalog.preview({
    project,
    role: "default",
    source: { kind: "folder", directory: dir + "/seed" },
  });
  await catalog.approve(project, preview.tree, preview.approval);
  await catalog.publish(project, preview.tree);
  const { tree: id } = catalog.select(project);
  const { placement, plan } = nativeComputer(id);
  const git = await serviceGit?.route(placement);
  const authority = catalog.serve(resolve("target/debug/examples/tree_backend"));
  t.after(() => authority.close());
  const { client } = await authority.issue(project, id, {
    prefix: "",
    writable: true,
    expiresAt: Date.now() + 120000,
  });
  let tree = new WorkingTree(client, db);
  const edit = await tree.edit(await tree.head(), "source", Buffer.from("approved"), "edit");
  assert.equal(edit, 2);
  assert.equal((await tree.read(edit, "source")).toString(), "approved");
  assert.equal(await tree.edit(1, "source", Buffer.from("approved"), "edit"), edit);
  assert.ok(!existsSync(machine) && !existsSync(work));

  const config = () =>
    ({
      mode,
      tree,
      repository,
      state,
      binary: resolve("target/debug/weave-replica"),
      lifetime,
      ...(live ? { live: true as const } : {}),
    }) as const;
  const attached = await PandoReplica.attach(config());
  const service = spawn(host, ["serve", machine, wrongRoot ? dir + "/seed" : work], { stdio: "inherit" });
  children.push(service);
  await until(async () => existsSync(machine + "/control.sock"));
  const open = () =>
    new HostProvider({
      connector: [host, "connect", machine],
      git,
      replica: new PandoReplica(config(), attached.attachment),
      placement,
      plan,
      db,
    });
  provider = open();
  return {
    attached,
    placement,
    get provider() {
      return provider!;
    },
    get tree() {
      return tree;
    },
    edit,
    work,
    repository,
    dir,
    cli,
    status: () => cli("replica", state, "status"),
    async restart() {
      await provider!.close();
      db.close();
      db = new DatabaseSync(dir + "/private.db");
      tree = new WorkingTree(client, db);
      provider = open();
    },
    async lease(key: string, command: string, revision = edit) {
      const request: Execution = {
        key,
        tree: id,
        computer: placement.computer.id,
        profile: placement.profile,
        environment: placement.environment,
        revision,
        directory: "",
        program: { mode: "background", command },
      };
      const lease = await provider!.acquire(request);
      await provider!.prepare(lease);
      await provider!.attach(lease);
      return lease;
    },
    start(key: string, command: string, revision = edit) {
      return commands(provider!).start({
        name: "weave_shell",
        key,
        args: { command },
        target: { ...provider!.binding(), revision },
      });
    },
    async exit(key: string) {
      await until(async () => !!(await provider!.reconcile(key))?.exit);
    },
  };
}

test("owner review and previews read bounded exact Working Tree revisions and the explicit Git companion", async (t) => {
  const f = await fixture(t);
  const tree = f.tree.client.tree;
  let active = true;
  let git: { directory: string; branch: string } | undefined;
  const files = nativeFiles((id) =>
    id === tree && active ? { id: "scope", files: f.tree, writable: true, git } : undefined,
  );
  const t1 = { tree, grant: "scope", revision: f.edit, revisionId: f.tree.id(f.edit) };
  assert.equal((await files.resource!(t1, "source", 0, 0)).size, 8);
  assert.equal(Buffer.from((await files.resource!(t1, "source", 2, 3)).bytes).toString(), "pro");
  for (const path of [".git/config", ".env", "../source", "/source", "./base"])
    await assert.rejects(files.resource!(t1, path, 0, 100));
  await assert.rejects(files.resource!({ ...t1, revisionId: f.tree.id(1) }, "base", 0, 5));
  const working = { kind: "working" } as const;
  const result = await files.review!(t1, working, "source");
  assert.deepEqual(result.files, [{ path: "source", kind: "added" }]);
  assert.equal(result.comparison?.before, "");
  assert.equal(result.comparison?.after, "approved");
  assert.equal(result.head, t1.revisionId);
  assert.equal(result.base, f.tree.id(1));
  await assert.rejects(files.review!(t1, { kind: "branch", name: "main" }));
  const prior = await files.review!(t1, { kind: "commit", oid: f.tree.id(1) }, "base");
  assert.equal(prior.comparison?.after, "initial");
  const directory = f.dir + "/private-base";
  mkdirSync(directory);
  const cmd = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: directory, encoding: "utf8" },
    );
  cmd("init", "--quiet", "--template=", "--initial-branch=main");
  writeFileSync(directory + "/base", "initial");
  cmd("add", "base");
  cmd("commit", "-qm", "First");
  cmd("branch", "previous");
  writeFileSync(directory + "/base", "updated");
  cmd("commit", "-qam", "Second");
  git = { directory, branch: "main" };
  const list = await files.review!(t1, working, "base");
  assert.deepEqual(list.files, [
    { path: "base", kind: "modified" },
    { path: "source", kind: "untracked" },
  ]);
  assert.equal(list.comparison?.before, "updated");
  assert.equal(list.comparison?.after, "initial");
  assert.deepEqual(list.branches, ["main", "previous"]);
  for (const selection of [
    { kind: "branch" as const, name: "previous" },
    { kind: "commit" as const, oid: list.commits[0].oid },
  ]) {
    const answer = await files.review!(t1, selection, "base");
    assert.equal(answer.comparison?.before, "initial");
    assert.equal(answer.comparison?.after, "updated");
  }
  await assert.rejects(files.review!(t1, { kind: "commit", oid: "HEAD^" }));
  await assert.rejects(files.review!(t1, { kind: "branch", name: "--help" }));
  active = false;
  await assert.rejects(files.resource!(t1, "source", 0, 10));
  await assert.rejects(files.review!(t1, working));
});

test("live verification catches up to the exact scoped edit but never a superseding revision", async (t) => {
  const f = await fixture(t, "permanent", false, undefined, true);
  const proof = await f.attached.reserve(f.edit, true);
  const newer = await f.tree.edit(f.edit, "source", Buffer.from("received"), "other");
  await assert.rejects(f.attached.verify(proof, f.edit), PublicationConflict);
  await f.attached.verify(proof, newer);
  assert.equal(readFileSync(f.work + "/source", "utf8"), "received");
  assert.equal(await f.attached.checkpointWriter(proof, true, () => {}), newer);
  assert.equal(f.status().live, undefined);
});

test("live exit receipt recovery still releases the writer when the last sibling has gone", async (t) => {
  const f = await fixture(t, "permanent", false, undefined, true);
  const proof = await f.attached.reserve(f.edit, true);
  writeFileSync(f.work + "/output", "once");
  await assert.rejects(
    f.attached.checkpointWriter(
      proof,
      true,
      () => {
        throw Error("lost after capture");
      },
      false,
    ),
    /lost after capture/,
  );
  assert.ok(proof.pending);
  const recovered = structuredClone(proof);
  const saved = await f.attached.checkpointWriter(recovered, true, () => {});
  assert.ok(recovered.stopped);
  assert.equal(f.status().live, undefined);
  assert.equal((await f.tree.read(saved, "output")).toString(), "once");
  const latest = await f.tree.edit(saved, "source", Buffer.from("later"), "advanced");
  assert.equal(await f.attached.checkpointWriter(structuredClone(recovered), true, () => {}), saved);
  assert.equal(await f.tree.head(), latest);
});

test("live displaced writes block another launch and final disposal without losing either version", async (t) => {
  const f = await fixture(t, "permanent", false, undefined, true);
  const proof = await f.attached.reserve(f.edit, true);
  const fd = openSync(f.work + "/source", "r+");
  const fresh = await f.tree.edit(f.edit, "source", Buffer.from("remote"), "remote");
  try {
    await f.attached.verify(proof, fresh);
    writeSync(fd, "local late save");
  } finally {
    closeSync(fd);
  }
  await assert.rejects(f.attached.verify(proof, fresh), PublicationConflict);
  await assert.rejects(
    f.attached.checkpointWriter(proof, true, () => {}),
    PublicationConflict,
  );
  assert.equal((await f.tree.read(fresh, "source")).toString(), "remote");
  assert.ok(existsSync(f.work));
  assert.deepEqual(f.status().live.writer, proof.writer);
});

test("live Pi approval stays bound across a home move, direct edits and a second shell", async (t) => {
  const f = await fixture(t, "permanent", false, undefined, true);
  const { open }: typeof import("../durable/test/native-client.ts") = await import(
    new URL("../../durable/test/native-client.ts", import.meta.url).href
  );
  const { tree, environment, profile } = f.placement;
  const db = new DatabaseSync(resolve(f.dir, "processes.db"));
  const pool = new ComputerPool({
    db,
    computers: [{ provider: f.provider, online: () => true, price: { runMicros: 0, warmMinuteMicros: 0 } }],
  });
  const sessions: (string | null)[] = [];
  let revision = f.edit;
  const service = new NativeProcesses({
    pool,
    pollMs: 75,
    select: async (_, request) => {
      sessions.push(request.home);
      revision = await f.tree.head();
      return { tree, compute: "shared" };
    },
    policy: () => ({
      resolve: () => ({ tree, environment, profile, grant: "project", revision }),
      current: () => true,
    }),
  });
  t.after(async () => {
    await service.close();
    await pool.close();
    db.close();
  });
  const c = await open(t, (_, __, id) => ({
    files: nativeFiles((requested) =>
      requested === tree ? { id: "scope", files: f.tree, writable: true } : undefined,
    ),
    session: (home) => (home === "project" ? { tree, compute: "shared" } : null),
    processes: processTools(service, id),
  }));
  const approve = async (turn: string, index: number) => {
    const request = await c.wait("toolProposed", index);
    assert.ok(request.approvalId);
    await c.command("approval-" + turn, turn, {
      kind: "answer",
      requestId: request.approvalId,
      answer: { kind: "decision", allow: true },
    });
    await c.wait("turnEnded", index);
    return (await c.wait("toolStarted", index)).processId;
  };
  await c.thread.setHome("project");
  await c.submit("tty", "terminal sh");
  const proposed = await c.wait("toolProposed");
  assert.match(proposed.summary, /Persistent interactive Terminal/);
  await c.thread.setHome(null);
  await c.restart();
  const id = await approve("tty", 1);
  assert.ok(id);
  assert.deepEqual(sessions, ["project"]);
  assert.equal((await info(service, id)).state, "running");
  await c.thread.grantTree(tree);
  await c.submit("edit", "edit from-pi");
  await approve("edit", 2);
  await c.submit("read", "run cat notes; printf 'from-shell' > saved");
  const sibling = await approve("read", 3);
  assert.ok(sibling && sibling !== id);
  assert.equal((await info(service, sibling)).state, "succeeded");
  assert.equal((await logs(service, sibling)).text, "from-pi");
  assert.deepEqual(sessions, ["project", null]);
  await c.submit("observe", "read saved");
  await c.wait("turnEnded", 4);
  assert.match((await c.wait("assistant", 4)).text, /from-shell/);
  await c.thread.closeThread();
  assert.equal((await info(service, id)).state, "running");
  await service.person({ kind: "stop", id, key: "done" });
  await until(async () => (await info(service, id)).state === "cancelled");
  assert.equal(f.status().live, undefined);
});

test("shared live Terminal, scoped edits and exit 7 keep the same cwd through supervisor recovery", async (t) => {
  const f = await fixture(t, "permanent", false, undefined, true);
  const { tree, environment, profile } = f.placement;
  const db = new DatabaseSync(resolve(f.dir, "processes.db"));
  let revision = f.edit;
  function open() {
    const pool = new ComputerPool({
      db,
      computers: [{ provider: f.provider, online: () => true, price: { runMicros: 0, warmMinuteMicros: 0 } }],
    });
    const service = new NativeProcesses({
      pool,
      pollMs: 70,
      select: async () => {
        revision = await f.tree.head();
        return { tree, compute: "shared" };
      },
      policy: () => ({
        resolve: () => ({ tree, environment, profile, grant: "local", revision }),
        current: () => true,
      }),
    });
    return {
      service,
      async close() {
        await service.close();
        await pool.close();
      },
    };
  }
  let supervisor = open();
  t.after(async () => {
    await supervisor.close();
    db.close();
  });
  const id = await start(supervisor.service, { key: "term", shell: "sh" });
  await until(async () => (await info(supervisor.service, id)).state === "running");
  const original = f.status().live.writer;
  const inode = statSync(f.work).ino;
  const type = async (key: string, text: string) =>
    supervisor.service.person({ kind: "input", key, id, epoch: 0, text: text + "\n" });
  await type("initial", "printf local-only > .env; printf once >> receipt");
  await until(async () => (await f.tree.head()) > 2);
  const saved = await f.tree.head();
  assert.equal((await f.tree.read(saved, "receipt")).toString(), "once");
  await assert.rejects(f.tree.read(saved, ".env"));
  const remote = await f.tree.edit(saved, "source", Buffer.from("incoming"), "from-pi");
  await until(async () => readFileSync(f.work + "/source", "utf8") === "incoming");
  assert.equal(statSync(f.work).ino, inode);
  await type("verify", "printf 'live-%s' \"$(cat source)\"");
  await until(async () => (await logs(supervisor.service, id)).text.includes("live-incoming"));
  await supervisor.close();
  await f.restart();
  supervisor = open();
  const second = await start(supervisor.service, {
    key: "sibling",
    command: "cat source; printf seven > final; exit 7",
  });
  await until(async () => (await info(supervisor.service, second)).state === "failed");
  const result = await info(supervisor.service, second);
  assert.equal(result.exitCode, 7);
  assert.ok(result.published && result.published > remote);
  assert.equal((await logs(supervisor.service, second)).text, "incoming");
  assert.equal((await f.tree.read(result.published, "final")).toString(), "seven");
  assert.deepEqual(f.status().live.writer, original);
  assert.equal((await info(supervisor.service, id)).state, "running");
  await type("exit", "printf done > stopped; exit 0");
  await until(async () => (await info(supervisor.service, id)).state === "succeeded");
  assert.equal(f.status().live, undefined);
  assert.equal(readFileSync(f.work + "/.env", "utf8"), "local-only");
  assert.equal((await f.tree.read(await f.tree.head(), "stopped")).toString(), "done");
  assert.equal(readFileSync(f.work + "/receipt", "utf8"), "once");
});

test("brokered Git publishes source through the writer but preserves private Git state across restart", async (t) => {
  const server = remote(t);
  const f = await fixture(t, "permanent", false, server);
  await f.start(
    "clone",
    "git clone " + gitURL + " project && git -C project config weave.fixture local-only-git-config",
  );
  await f.exit("clone");
  const first = await commands(f.provider).publish({ key: "clone" });
  assert.equal(first.state, "succeeded", JSON.stringify(first));
  assert.equal((await f.tree.read(first.revision!, "project/hello")).toString(), "published\n");
  assert.equal((await f.tree.read(first.revision!, "project/pack")).length, 256 * 1024);
  await f.restart();
  await f.start(
    "fetch",
    'cd project && test "$(git config weave.fixture)" = local-only-git-config && git fetch origin',
    first.revision!,
  );
  await f.exit("fetch");
  const second = await commands(f.provider).publish({ key: "fetch" });
  assert.equal(second.state, "succeeded", JSON.stringify(second));
  assert.equal(second.revision, first.revision);
  assert.deepEqual(server.calls, ["upload-pack", "upload-pack"]);
  for (const root of [f.repository, f.dir + "/state"]) assertNotStored(root, gitURL, "local-only-git-config");
  server.clean(readFileSync(f.dir + "/private.db"));
  server.clean(readFileSync(f.work + "/project/.git/config"));
});

test("brokered Git recovers a verified local revision separately from an unconfirmed push", async (t) => {
  const server = remote(t);
  const f = await fixture(t, "permanent", false, server);
  server.state.lost = true;
  const key = "push";
  await f.start(
    key,
    [
      "git clone " + gitURL + " project",
      "cd project",
      "echo updated >hello",
      "git " + author + " commit -am update",
      "git push origin main || echo uncertain >status",
    ].join(" && "),
  );
  await f.exit(key);
  assert.equal(server.show("main:hello"), "updated");
  assert.ok(server.state.withheld > 0);
  await f.restart();
  const command = commands(f.provider);
  assert.deepEqual(await command.reconcile({ key }), { state: "publish" });
  const result = await command.publish({ key });
  assert.deepEqual(result, { state: "unknown", revision: f.edit + 1 });
  assert.equal((await f.tree.read(result.revision!, "project/hello")).toString(), "updated\n");
  assert.equal((await f.tree.read(result.revision!, "project/status")).toString(), "uncertain\n");
  await f.restart();
  assert.deepEqual(await commands(f.provider).publish({ key }), result);
  assert.deepEqual(server.calls, ["upload-pack", "receive-pack"]);
});

test("placement recovers a reserved writer and refuses queued work on the changed revision", async (t) => {
  const f = await fixture(t);
  const {
    tree,
    placement: { environment, profile, computer },
  } = f.provider.binding();
  const db = new DatabaseSync(f.dir + "/queue.db");
  const open = () =>
    new ComputerPool({
      db,
      computers: [
        {
          provider: f.provider,
          price: { runMicros: 0, warmMinuteMicros: 0 },
          online: () => true,
        },
      ],
    });
  let pool = open();
  t.after(async () => {
    await pool.close();
    db.close();
  });
  const service = (caller: string) =>
    pool.service(caller, {
      resolve: () => ({ tree, profile, environment, grant: "approved", revision: f.edit }),
      current: () => true,
    });
  function propose(caller: string, command: string): Operation {
    const name = "weave_shell",
      args = { command },
      key = "shell";
    const target = service(caller).resolve({ key, name, args, home: "home", tree, compute: "shared" });
    assert.ok(target);
    return { key, callId: key, name, args, service: "compute", task: 1 as Operation["task"], target };
  }
  const run = propose("first", "cat source >> generated && exit 7");
  await service("first").start(run);
  await until(async () => (await service("first").reconcile!(run))?.state === "publish");
  const queued = propose("second", "touch never");
  assert.equal((await service("second").start(queued))?.state, "retry");
  assert.ok(f.status().writer);
  await f.tree.edit(f.edit, "other", Buffer.from("concurrent"), "independent");
  await pool.close();
  await f.restart();
  pool = open();
  await pool.sweep(computer);
  assert.ok(f.status().writer);
  assert.equal((await service("second").reconcile!(queued))?.state, "retry");
  const result = await service("first").publish!(run);
  assert.equal(result?.state, "failed");
  assert.match(result?.text ?? "", /Exit 7/);
  assert.ok(result?.revision);
  assert.equal((await f.tree.read(result.revision, "generated")).toString(), "approved");
  assert.equal((await f.tree.read(result.revision, "other")).toString(), "concurrent");
  assert.match((await service("second").reconcile!(queued))?.text ?? "", /Working Tree changed/);
  assert.ok(!f.status().writer && !existsSync(f.work + "/never"));
  assert.equal(pool.status(computer).queued, 0);
});

test("live checkpoint preserves the cwd through a concurrent save, restart and exit 7", async (t) => {
  const f = await fixture(t, "disposable");
  const lease = await f.lease(
    "job",
    [
      "mkdir -p .git target/cache",
      'test "$(cat "$XDG_CACHE_HOME/installed")" = local-host-setup || exit 1',
      "printf local-shell-config >.git/config",
      "printf local-shell-env >.env.test",
      "printf live >progress; cat source; read -r line",
      "printf local-shell-output >target/cache/log",
      "printf output >generated; exit 7",
    ].join("; "),
  );
  const handle = await f.provider.spawn(lease);
  await until(async () => (await f.provider.observe(handle, 0)).next === 8);
  const inode = statSync(f.work).ino;
  assert.equal(await f.provider.checkpoint(handle), 3);
  assert.equal((await f.tree.read(3, "progress")).toString(), "live");
  await f.restart();
  await f.tree.edit(3, "concurrent", Buffer.from("other"), "other");
  await f.provider.write(handle, Buffer.from("go\n"));
  await f.exit("job");
  assert.equal(inode, statSync(f.work).ino);
  assert.ok(f.status().writer);
  assert.throws(() => f.cli("replica", f.dir + "/state", "sync", "--repository", f.repository));
  const result = await commands(f.provider).publish({ key: "job" });
  assert.equal(result.state, "failed");
  assert.match(result.text!, /^Exit 7/);
  assert.equal(f.status().detached, true);
  for (const root of [f.repository, f.dir + "/state"]) {
    assertNotStored(root, "local-shell-config", "local-shell-env", "local-shell-output", "local-host-setup");
  }
  assert.equal(readFileSync(f.work + "/.git/config", "utf8"), "local-shell-config");
  assert.equal((await f.tree.read(result.revision!, "generated")).toString(), "output");
  assert.equal((await f.tree.read(result.revision!, "concurrent")).toString(), "other");
  assert.deepEqual(await commands(f.provider).publish({ key: "job" }), result);
});

test("offline exit and lost publication reply recover without running the shell twice", async (t) => {
  const f = await fixture(t);
  await f.start("build", 'printf preserve >"$XDG_CACHE_HOME/tool"; echo once >>count; cat source; exit 7');
  await f.exit("build");
  renameSync(f.repository, f.repository + ".offline");
  await assert.rejects(commands(f.provider).publish({ key: "build" }));
  assert.equal(f.status().pending.length, 1);
  const { handle } = (await f.provider.reconcile("build"))!;
  await assert.rejects(f.provider.detach(handle.lease), /unpublished/);
  renameSync(f.repository + ".offline", f.repository);
  await f.restart();
  f.tree.position = async () => {
    throw Error("reply lost after native commit");
  };
  await assert.rejects(commands(f.provider).publish({ key: "build" }), /reply lost/);
  assert.equal(f.status().pending.length, 0);
  await f.restart();
  const result = await commands(f.provider).publish({ key: "build" });
  assert.equal(result.state, "failed");
  assert.equal(result.revision, 3);
  assert.equal((await f.tree.read(3, "count")).toString(), "once\n");
  assert.equal(f.status().detached, false);
  await f.start("reuse", 'cat "$HOME/.cache/tool"', 3);
  await f.exit("reuse");
  assert.equal((await commands(f.provider).publish({ key: "reuse" })).text, "preserve");
  const listing = await f.tree.client.request({ kind: "browse", revision: f.tree.id(3), path: "" });
  assert.ok(!listing.items.some((i) => i.path.includes("cache")));
});

test("a stale approval cannot launch, the next command catches up to the exact revision", async (t) => {
  const f = await fixture(t);
  const lease = await f.lease("stale", "touch never");
  const fresh = await f.tree.edit(f.edit, "source", Buffer.from("updated"), "advance");
  await assert.rejects(f.provider.spawn(lease), SpawnRefused);
  await f.provider.detach(lease);
  await f.provider.release(lease);
  assert.equal(existsSync(f.work + "/never"), false);
  await f.start("fresh", "cat source", fresh);
  await f.exit("fresh");
  assert.equal((await commands(f.provider).publish({ key: "fresh" })).text, "updated");
});

test("conflicting local and direct edits retain a disposable checkout", async (t) => {
  const f = await fixture(t, "disposable");
  const lease = await f.lease("conflict", "printf local >source; printf done; read -r end");
  const run = await f.provider.spawn(lease);
  await until(async () => (await f.provider.observe(run, 0)).next === 4);
  await f.tree.edit(f.edit, "source", Buffer.from("other"), "other");
  await assert.rejects(f.provider.checkpoint(run), PublicationConflict);
  await f.provider.cancel(run);
  await f.exit("conflict");
  assert.equal((await commands(f.provider).publish({ key: "conflict" })).state, "unknown");
  await assert.rejects(f.provider.detach(lease), /unpublished/);
  assert.equal(f.status().detached, false);
  assert.equal(f.status().conflict, true);
  assert.equal(readFileSync(f.work + "/source", "utf8"), "local");
});

test("the shell leader exiting cannot release a still-writing process group", async (t) => {
  const f = await fixture(t);
  const start = await f.start(
    "group",
    "(sleep 0.25; echo descendant > late) </dev/null >/dev/null 2>&1 & exit 0",
  );
  assert.ok(start.state === "retry" || start.state === "publish", JSON.stringify(start));
  await f.exit("group");
  const result = await commands(f.provider).publish({ key: "group" });
  assert.equal((await f.tree.read(result.revision!, "late")).toString(), "descendant\n");
});

test("outgoing checkpoint defers a disjoint upstream addition until the writer exits", async (t) => {
  const f = await fixture(t, "disposable");
  const lease = await f.lease(
    "concurrent",
    "echo first >progress; printf ready; read -r line; printf second >generated; exit 7",
  );
  const run = await f.provider.spawn(lease);
  await until(async () => (await f.provider.observe(run, 0)).next === 5);
  const inode = statSync(f.work).ino;
  await f.tree.edit(2, "other", Buffer.from("remote"), "incoming");
  await assert.rejects(f.provider.checkpoint(run), PublicationConflict);
  assert.equal(statSync(f.work).ino, inode);
  assert.ok(!existsSync(f.work + "/other"));
  assert.equal(f.status().pending.length, 1);
  await f.restart();
  await f.provider.write(run, Buffer.from("go\n"));
  await f.exit("concurrent");
  const result = await commands(f.provider).publish({ key: "concurrent" });
  assert.equal(result.state, "failed");
  assert.equal((await f.tree.read(result.revision!, "generated")).toString(), "second");
  assert.equal((await f.tree.read(result.revision!, "other")).toString(), "remote");
});

test("ordinary detach cannot masquerade as verified disposal", async (t) => {
  const f = await fixture(t, "disposable");
  await f.start("change", "printf changed > source");
  await f.exit("change");
  const { handle } = (await f.provider.reconcile("change"))!;
  await f.provider.checkpoint(handle);
  f.cli("replica", f.dir + "/state", "detach");
  await assert.rejects(f.provider.detach(handle.lease), /Retain/);
  await assert.rejects(f.provider.release(handle.lease), /Detach/);
  assert.equal(readFileSync(f.work + "/source", "utf8"), "changed");
});

test("a local save between attachment and launch invalidates the original approval", async (t) => {
  const f = await fixture(t);
  const lease = await f.lease("stale-local", "touch never");
  writeFileSync(f.work + "/source", "local");
  await assert.rejects(f.provider.spawn(lease), SpawnRefused);
  await f.provider.detach(lease);
  await f.provider.release(lease);
  assert.equal(existsSync(f.work + "/never"), false);
  assert.equal((await f.tree.read(await f.tree.head(), "source")).toString(), "local");
  assert.ok(!f.status().writer);
});

test("a refused unsafe working directory releases its reservation without running anything", async (t) => {
  const f = await fixture(t);
  const result = await commands(f.provider).start({
    key: "bad",
    name: "weave_shell",
    args: { command: "touch never" },
    target: {
      tree: f.tree.client.tree,
      revision: f.edit,
      directory: "missing",
      placement: f.provider.binding().placement,
    },
  });
  assert.equal(result.state, "failed");
  assert.ok(!f.status().writer);
  await f.start("valid", "cat source");
  await f.exit("valid");
  assert.equal((await commands(f.provider).publish({ key: "valid" })).text, "approved");
});

test("a disposable attachment remains exclusive until the first lease detaches", async (t) => {
  const f = await fixture(t, "disposable");
  const lease = await f.lease("first", "cat source");
  assert.equal((await f.start("second", "touch never")).state, "failed");
  assert.equal(existsSync(f.work + "/never"), false);
  await f.provider.spawn(lease);
  await f.exit("first");
  assert.equal((await commands(f.provider).publish({ key: "first" })).text, "approved");
  assert.equal(f.status().detached, true);
});

test("a different Host directory cannot stand in for the approved checkout", async (t) => {
  const f = await fixture(t, "permanent", true);
  assert.equal((await f.start("wrong", "touch never")).state, "failed");
  assert.equal(existsSync(f.dir + "/seed/never"), false);
  assert.ok(!f.status().writer);
});

test("a superseded writer cannot claim a later command's release or publish its queue", async (t) => {
  const f = await fixture(t);
  const old = await f.attached.reserve(f.edit);
  assert.equal(await f.attached.checkpointWriter(old, true, () => {}), f.edit);
  const next = await f.attached.reserve(f.edit);
  const retry = structuredClone(next);
  writeFileSync(f.work + "/next", "next");
  // Simulate loss of Weave's save after the PandoFS writer was released.
  await assert.rejects(
    f.attached.checkpointWriter(next, true, () => {
      throw Error("lost release");
    }),
    /lost release/,
  );
  assert.equal(f.status().pending.length, 1);
  await assert.rejects(
    f.attached.checkpointWriter(old, true, () => {}),
    /incomplete/,
  );
  await assert.rejects(f.attached.refused(old), /incomplete/);
  assert.equal(await f.tree.head(), f.edit);
  const approved = await f.attached.checkpointWriter(retry, true, () => {});
  assert.equal((await f.tree.read(approved, "next")).toString(), "next");
});

test("a delayed final publication never captures new edits after the writer stopped", async (t) => {
  const f = await fixture(t);
  const proof = await f.attached.reserve(f.edit);
  writeFileSync(f.work + "/script", "from command");
  await assert.rejects(
    f.attached.checkpointWriter(proof, true, () => {
      throw Error("lost release");
    }),
    /lost release/,
  );
  writeFileSync(f.work + "/other", "after release");
  await assert.rejects(
    f.attached.checkpointWriter(proof, true, () => {}),
    /incomplete/,
  );
  assert.equal(await f.tree.head(), f.edit);
  assert.equal(f.status().pending.length, 1);
  assert.equal(readFileSync(f.work + "/other", "utf8"), "after release");
});

test("a lost final acknowledgement replays its receipt even after a new direct save", async (t) => {
  const f = await fixture(t);
  const proof = await f.attached.reserve(f.edit);
  writeFileSync(f.work + "/script", "published");
  const original = await f.attached.checkpointWriter(proof, true, () => {});
  const newer = await f.tree.edit(original, "newer", Buffer.from("independent"), "direct");
  assert.equal(await f.attached.checkpointWriter(structuredClone(proof), true, () => {}), original);
  assert.equal(await f.tree.head(), newer);
  assert.equal(existsSync(f.work + "/newer"), false);
  await f.attached.ready(newer);
  assert.equal(readFileSync(f.work + "/newer", "utf8"), "independent");
});

test("cancelling offline preserves the final edits and only publishes after reconnect", async (t) => {
  const f = await fixture(t, "disposable");
  const key = "cancelled";
  const lease = await f.lease(key, "echo once >>progress; printf ready; read -r line");
  const handle = await f.provider.spawn(lease);
  await until(async () => (await f.provider.observe(handle, 0)).next === 5);
  renameSync(f.repository, f.repository + ".offline");
  await f.provider.cancel(handle);
  await f.exit(key);
  await assert.rejects(commands(f.provider).publish({ key }));
  assert.equal(f.status().detached, false);
  assert.equal(f.status().pending.length, 1);
  renameSync(f.repository + ".offline", f.repository);
  await f.restart();
  const receipt = await commands(f.provider).publish({ key });
  assert.equal(receipt.state, "cancelled");
  assert.equal((await f.tree.read(receipt.revision!, "progress")).toString(), "once\n");
  assert.equal(f.status().detached, true);
  assert.deepEqual(await commands(f.provider).publish({ key }), receipt);
});
