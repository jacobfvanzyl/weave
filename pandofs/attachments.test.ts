import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, mode, project } from "./catalog-fixture.ts";
import { TreeCatalog, PermanentAttachments, nativeFiles } from "./index.ts";

async function until(check: () => boolean | Promise<boolean>) {
  for (let n = 0; n < 200; n++) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail("Timed out waiting for the replica");
}
async function setup(t: TestContext) {
  let current: PermanentAttachments | undefined;
  t.after(async () => current?.close());
  const f = fixture(t);
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  await f.catalog.publish(project, tree);
  const { files } = await f.access(tree);
  assert.equal(await files.head(), 1);
  const privateDirectory = f.root + "/private";
  mkdirSync(privateDirectory, { mode: 0o700 });
  const options = {
    mode,
    repository: f.repository,
    binary: resolve("target/debug/weave-replica"),
    privateDirectory,
  } as const;
  const open = () => new PermanentAttachments(options);
  current = open();
  return {
    ...f,
    tree,
    files,
    open,
    options,
    first: current,
    async restart() {
      await current!.close();
      current = open();
      return current;
    },
  };
}
const read = (path: string) => readFileSync(path, "utf8");

test("two-way application, offline capture, reconnect and restoration in a fresh directory", async (t) => {
  const f = await setup(t);
  const a = await f.first.attach(f.tree, f.root + "/Mac project");
  const b = await f.first.attach(f.tree, f.root + "/other");
  const left = a.directory + "/source",
    right = b.directory + "/source";
  assert.equal(read(left), "initial");
  assert.throws(f.open, /locked/);
  await until(() => f.first.list().every((row) => row.worker === "running"));
  const edited = await f.files.edit(1, "source", Buffer.from("Pi"), "pi");
  await Promise.all([a, b].map((row) => f.first.waitApplied(row.id, f.files.id(edited))));
  assert.equal(read(left), "Pi");
  assert.equal(read(right), "Pi");
  await assert.rejects(f.first.waitApplied(a.id, f.files.id(1), 0), /unavailable/);
  assert.equal((await f.first.inspect(a.id)).status!.applied, f.files.id(edited));
  renameSync(f.repository, f.repository + ".away");
  writeFileSync(left, "offline");
  await until(() =>
    f.first.list().some((row) => row.id === a.id && row.status?.failed && row.status.pending > 0),
  );
  const restarted = await f.restart();
  assert.equal(restarted.list()[0]!.replica, a.replica);
  await until(() => restarted.list()[0]!.status?.pending === 1);
  renameSync(f.repository + ".away", f.repository);
  await until(() => read(right) === "offline");
  const version = await f.files.head();
  assert.equal(version, 3);
  assert.equal((await f.files.read(version, "source")).toString(), "offline");
  await until(() =>
    restarted.list().every((row) => row.status?.applied === f.files.id(version) && !row.status.pending),
  );
  await restarted.close();
  writeFileSync(right, "while stopped");
  const again = await f.restart();
  await until(() => read(left) === "while stopped");
  const copy = await again.attach(f.tree, f.root + "/new machine");
  assert.equal(read(copy.directory + "/source"), "while stopped");
  assert.equal(read(f.directory + "/source"), "initial");
});

test("paused attachments reconcile disjoint changes, retain pending edits and require verified detach", async (t) => {
  const f = await setup(t);
  const a = await f.first.attach(f.tree, f.root + "/ordinary");
  await f.first.pause(a.id);
  const owner = await f.restart();
  assert.equal(owner.list()[0]!.worker, "stopped");
  writeFileSync(a.directory + "/mine", "local");
  await assert.rejects(owner.waitApplied(a.id, f.files.id(1), 0), /unavailable/);
  await f.files.edit(1, "source", Buffer.from("other"), "direct");
  const joined = await owner.sync(a.id);
  assert.ok(!joined.conflict && !joined.dirty && joined.base === joined.published);
  assert.equal(read(a.directory + "/source"), "other");
  assert.equal((await f.files.read(await f.files.head(), "mine")).toString(), "local");
  renameSync(f.repository, f.repository + ".away");
  writeFileSync(a.directory + "/mine", "pending");
  await assert.rejects(owner.detach(a.id), /Unverified/);
  assert.equal(owner.list()[0]!.status!.pending, 1);
  renameSync(f.repository + ".away", f.repository);
  await owner.resume(a.id);
  await until(() => owner.list()[0]!.status?.pending === 0);
  const done = await owner.detach(a.id);
  assert.equal(done.intent, "detached");
  assert.equal((await f.files.read(await f.files.head(), "mine")).toString(), "pending");
  assert.ok(existsSync(done.state));
  assert.equal(read(a.directory + "/mine"), "pending");
  const next = await f.restart();
  assert.equal(next.list()[0]!.worker, "stopped");
  await assert.rejects(next.resume(a.id), /active/);
  await assert.rejects(next.attach(f.tree, a.directory), /new directory/);
});

for (const take of ["local", "remote"] as const) {
  test("ambiguous saves retain both variants until a reviewed " + take + " choice", async (t) => {
    const f = await setup(t);
    const owner = f.first;
    const a = await owner.attach(f.tree, f.root + "/review");
    await owner.pause(a.id);
    const source = a.directory + "/source";
    writeFileSync(source, "local");
    writeFileSync(a.directory + "/independent", "kept");
    await f.files.edit(1, "source", Buffer.from("remote"), "direct");
    const conflict = await owner.sync(a.id);
    assert.ok(conflict.conflict);
    assert.equal(read(source), "local");
    await assert.rejects(owner.detach(a.id), /Unverified/);
    const review = await owner.review(a.id, conflict.published);
    assert.equal(review.paths[0]!.local?.name, "source");
    assert.notEqual(review.local, review.remote);
    const receipt = await owner.resolve(a.id, review.revision, take);
    await assert.rejects(owner.resolve(a.id, review.revision, take), /incomplete/);
    const clean = await owner.sync(a.id);
    assert.equal(clean.applied, receipt.revision);
    assert.equal(clean.conflict, false);
    assert.equal(read(source), take);
    assert.equal(read(a.directory + "/independent"), "kept");
    assert.equal((await f.files.read(1, "source")).toString(), "initial");
    assert.equal((await f.files.read(2, "source")).toString(), "remote");
  });
}

test("never adopts an existing directory, nested checkout or replacement at the saved path", async (t) => {
  const f = await setup(t);
  await assert.rejects(f.first.attach(f.tree, f.directory), /new directory/);
  await assert.rejects(f.first.attach(f.tree, f.options.privateDirectory + "/work"), /Nested/);
  await assert.rejects(f.first.attach(f.tree, f.repository + "/work"), /Nested/);
  await assert.rejects(f.first.attach("missing", f.root + "/failed"), /incomplete/);
  const interrupted = f.first.list()[0]!;
  assert.equal(interrupted.intent, "creating");
  await f.first.discard(interrupted.id);
  symlinkSync(f.directory, f.root + "/alias");
  await assert.rejects(f.first.attach(f.tree, f.root + "/alias/new"), /physical parent/);
  const a = await f.first.attach(f.tree, f.root + "/live");
  await assert.rejects(f.first.attach(f.tree, a.directory + "/nested"), /Nested/);
  await f.first.pause(a.id);
  renameSync(a.directory, a.directory + ".saved");
  mkdirSync(a.directory);
  writeFileSync(a.directory + "/source", "wrong");
  await assert.rejects(f.first.sync(a.id), /incomplete/);
  await assert.rejects(f.first.detach(a.id), /incomplete/);
  assert.equal(read(a.directory + "/source"), "wrong");
  assert.equal(read(a.directory + ".saved/source"), "initial");
  assert.equal(await f.files.head(), 1);
});

test("unexpected supervisor death releases the worker and resumes the exact replica", async (t) => {
  const f = await setup(t);
  await f.first.close();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { PermanentAttachments } from "./dist/index.mjs";
    const supervisor=new PermanentAttachments(JSON.parse(process.argv[1]));
    const row=await supervisor.attach(process.argv[2],process.argv[3]);
    const timer=setInterval(()=>{
      if(supervisor.list()[0].worker==="running"){
        clearInterval(timer);
        process.stdout.write(row.replica);
      }
    },25);
  `,
      JSON.stringify(f.options),
      f.tree,
      f.root + "/abrupt",
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  });
  const [identity] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  const owner = await f.restart();
  assert.equal(owner.list()[0]!.replica, identity.toString());
  await until(() => owner.list()[0]!.worker === "running");
  writeFileSync(f.root + "/abrupt/source", "after crash");
  await until(async () => (await f.files.head()) === 2);
  assert.equal((await f.files.read(2, "source")).toString(), "after crash");
});

test("a sessionless Pi edit reaches the directory, then Pi reads a local save without compute", async (t) => {
  const f = await setup(t);
  const a = await f.first.attach(f.tree, f.root + "/project");
  const files = nativeFiles((id) =>
    id === f.tree ? { id: "fixture", files: f.files, writable: true } : undefined,
  );
  const { open }: typeof import("../durable/test/native-client.ts") = await import(
    new URL("../../durable/test/native-client.ts", import.meta.url).href
  );
  const c = await open(t, () => ({ files, session: () => null }));
  await c.thread.grantTree(f.tree);
  await c.submit("create", "edit from-pi");
  const { approvalId } = await c.wait("toolProposed");
  await c.command("approve", "create", {
    kind: "answer",
    requestId: approvalId,
    answer: { kind: "decision", allow: true },
  });
  await c.wait("turnEnded");
  const notes = a.directory + "/notes";
  const accepted = await f.files.head();
  await f.first.waitApplied(a.id, f.files.id(accepted));
  assert.equal(read(notes), "from-pi");
  writeFileSync(notes, "from-editor");
  await until(async () => (await f.files.head()) === 3);
  await c.submit("observe", "read notes");
  await c.wait("turnEnded", 2);
  assert.match((await c.wait("assistant", 2)).text, /from-editor/);
});

test("waiting for an exact revision permits concurrent resume, cancellation and close", async (t) => {
  const f = await setup(t);
  const owner = f.first;
  const a = await owner.attach(f.tree, f.root + "/waiting");
  await owner.pause(a.id);
  const next = f.files.id(await f.files.edit(1, "source", Buffer.from("new"), "second"));
  const cancel = new AbortController();
  const cancelled = assert.rejects(owner.waitApplied(a.id, next, 10000, cancel.signal), /unavailable/);
  await sleep(50);
  cancel.abort();
  await cancelled;
  const apply = owner.waitApplied(a.id, next);
  await owner.resume(a.id);
  assert.equal((await apply).applied, next);
  const stale = assert.rejects(owner.waitApplied(a.id, f.files.id(1)), /unavailable/);
  await owner.close();
  await stale;
});

for (const deleted of [false, true]) {
  test(
    "recover " +
      (deleted ? "deletion against edit" : "binary conflict") +
      " without the original Computer or resolution reply",
    async (t) => {
      const f = await setup(t);
      const a = await f.first.attach(f.tree, f.root + "/conflicted");
      await f.first.pause(a.id);
      const local = Buffer.from([0, 0xff, 0x11, 0x01]);
      const remote = Buffer.from([0, 0xfe, 0x99, 0x65]);
      if (deleted) unlinkSync(a.directory + "/source");
      else writeFileSync(a.directory + "/source", local);
      writeFileSync(a.directory + "/also", "independent");
      await f.files.edit(1, "source", remote, "binary");
      const status = await f.first.sync(a.id);
      assert.equal(status.conflict, true);
      await f.first.close();
      renameSync(a.directory, a.directory + ".away");
      renameSync(a.state, a.state + ".away");
      await assert.rejects(f.files.head(), /conflict/);
      const options = {
        mode,
        repository: f.repository,
        binary: resolve("target/debug/weave-import"),
      } as const;
      const restart = async () => {
        const db = new DatabaseSync(":memory:");
        t.after(() => db.close());
        const catalog = new TreeCatalog(db, options);
        await catalog.refresh(project);
        const { tree } = catalog.select(project);
        assert.throws(() => catalog.conflicts("not-the-project", tree));
        return catalog.conflicts(project, tree);
      };
      const owner = await restart();
      const review = await owner.review();
      assert.ok(review);
      assert.equal(review.revision, status.published);
      assert.equal(review.resolution, null);
      assert.equal((await owner.read(review.revision, "base", "source")).bytes.toString(), "initial");
      if (deleted) {
        assert.equal(review.paths[0]!.local, null);
        await assert.rejects(owner.read(review.revision, "local", "source"));
      } else {
        assert.deepEqual((await owner.read(review.revision, "local", "source")).bytes, local);
      }
      assert.deepEqual(await owner.read(review.revision, "remote", "source", 1, 2), {
        size: 4,
        bytes: remote.subarray(1, 3),
      });
      await assert.rejects(owner.read(review.revision, "remote", "source", 0, 262145));
      await assert.rejects(owner.read(review.revision, "remote", "../source"));
      await assert.rejects(owner.read(f.files.id(1), "local", "source"));
      await assert.rejects(owner.resolve(f.files.id(2), "local"));
      // Lose the reply, then make a later save before reopening the catalog.
      await owner.resolve(review.revision, "local");
      const resolved = await f.files.head();
      const later = await f.files.edit(resolved, "later", Buffer.from("later"), "more");
      const fresh = await restart();
      assert.equal(await fresh.review(), null);
      const proof = await fresh.review(review.revision);
      assert.deepEqual(proof!.resolution, { revision: f.files.id(resolved), take: "local" });
      assert.deepEqual((await fresh.read(review.revision, "remote", "source")).bytes, remote);
      await assert.rejects(fresh.resolve(review.revision, "remote"));
      assert.equal(await f.files.head(), later);
      assert.equal((await f.files.read(later, "also")).toString(), "independent");
      if (deleted) await assert.rejects(f.files.read(later, "source"), { code: "missing" });
      else assert.deepEqual(await f.files.read(later, "source"), local);
    },
  );
}
