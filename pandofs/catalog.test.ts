import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Operation, Receipt } from "../durable/native/types.ts";
import { nativeFiles, TreeCatalog, TreeClient, WorkingTree } from "./index.ts";

const mode = "--unencrypted-dev";
const project = "project-A";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync("/tmp/weave-catalog-"));
  const directory = root + "/source",
    repository = root + "/store";
  mkdirSync(directory);
  const options = { mode, repository, binary: resolve("target/debug/weave-import") } as const;
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(resolve("target/debug/pandofs"), [mode, "--json", ...args], { encoding: "utf8" }),
    );
  cli("init", repository);
  const database = root + "/catalog.db";
  let db = new DatabaseSync(database);
  let catalog = new TreeCatalog(db, options);
  const services: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    db.close();
    for (const child of services)
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  const write = (path: string, value: string) => writeFileSync(directory + "/" + path, value);
  write("source", "initial");
  return {
    root,
    directory,
    repository,
    cli,
    git,
    write,
    get db() {
      return db;
    },
    get catalog() {
      return catalog;
    },
    folder: { project, role: "default", source: { kind: "folder", directory } } as const,
    init() {
      git("init", "--quiet", "--template=", "-b", "main");
      write("to-delete", "old");
      write(".gitignore", "ignored\n");
      git("add", ".");
      git("commit", "-qm", "initial");
      return git("rev-parse", "HEAD");
    },
    restart() {
      db.close();
      db = new DatabaseSync(database);
      catalog = new TreeCatalog(db, options);
    },
    async access(tree: string, prefix = "") {
      const server = spawn("bun", ["fixture.mjs", mode, repository, tree, prefix], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      services.push(server);
      const lines = createInterface({ input: server.stdout });
      const hello = (await lines[Symbol.asyncIterator]().next()).value;
      if (!hello) throw Error("No grant");
      const { url, token } = JSON.parse(hello);
      const scoped = (id: string) => TreeClient.loopback(new URL(url), id, token);
      return { files: new WorkingTree(scoped(tree), db), scoped };
    },
  };
}

test("a Project shares its default and explicitly selects independent alternatives", async (t) => {
  const f = fixture(t);
  const first = await f.catalog.preview(f.folder);
  assert.deepEqual(f.catalog.list(project), []);
  await assert.rejects(f.catalog.publish(project, first.tree), /approval/);
  await assert.rejects(f.catalog.approve("other", first.tree, first.approval), /Unknown/);
  await assert.rejects(f.catalog.approve(project, first.tree, "wrong"), /approval/);
  await f.catalog.approve(project, first.tree, first.approval);
  const result = await f.catalog.publish(project, first.tree);
  await assert.rejects(f.catalog.preview(f.folder), /already/);
  const second = await f.catalog.preview({ ...f.folder, role: "alternative" });
  await f.catalog.approve(project, second.tree, second.approval);
  const alt = await f.catalog.publish(project, second.tree);
  f.restart();
  assert.deepEqual(f.catalog.select(project), result);
  assert.deepEqual(f.catalog.select(project, second.tree), alt);
  assert.throws(() => f.catalog.select("other", second.tree));
  assert.equal(f.catalog.list(project).length, 2);
  const { files, scoped } = await f.access(first.tree);
  assert.equal(await files.head(), 1);
  assert.equal(files.id(1), result.initialRevision);
  await assert.rejects(scoped(second.tree).request({ kind: "head" }), { code: "forbidden", status: 403 });
  assert.equal(await files.edit(1, "source", Buffer.from("direct"), "edit"), 2);
  assert.equal((await files.read(2, "source")).toString(), "direct");
  const other = await f.access(second.tree);
  assert.equal((await other.files.read(await other.files.head(), "source")).toString(), "initial");
  assert.equal(readFileSync(f.directory + "/source", "utf8"), "initial");
});

test("approval binds identity and bytes, and only one preview gets the default slot", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.catalog.preview({ ...f.folder, role: "alternative" }), /default/);
  const older = await f.catalog.preview(f.folder);
  f.write("source", "changed");
  await assert.rejects(f.catalog.approve(project, older.tree, older.approval), /changed/);
  f.catalog.discard(project, older.tree);
  const a = await f.catalog.preview(f.folder),
    b = await f.catalog.preview(f.folder);
  await assert.rejects(f.catalog.approve(project, b.tree, a.approval), /approval/);
  const race = await Promise.allSettled([a, b].map((v) => f.catalog.approve(project, v.tree, v.approval)));
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  const pending = f.catalog.pending(project);
  assert.equal(pending.length, 1);
  assert.throws(() => f.catalog.select(project));
  await f.catalog.publish(project, pending[0]!);
  assert.equal(f.catalog.list(project).length, 1);
});

test("an approved folder survives lost prepare and publish replies and removal of its source", async (t) => {
  const f = fixture(t);
  f.write("run", "script");
  chmodSync(f.directory + "/run", 0o755);
  symlinkSync("source", f.directory + "/link");
  f.write("omit", "private");
  f.write(".env", "synthetic");
  mkdirSync(f.directory + "/node_modules");
  const v = await f.catalog.preview({ ...f.folder, exclude: ["omit"] });
  assert.deepEqual(
    v.excluded.map((e) => e.path),
    [".env", "node_modules", "omit"],
  );
  f.db.exec(
    "CREATE TEMP TRIGGER lost BEFORE UPDATE OF proposal ON tree_catalog BEGIN SELECT RAISE(ABORT,'lost prepare'); END",
  );
  await assert.rejects(f.catalog.approve(project, v.tree, v.approval), /lost prepare/);
  rmSync(f.directory, { recursive: true });
  f.restart();
  assert.deepEqual(f.catalog.pending(project), [v.tree]);
  f.db.exec(
    "CREATE TEMP TRIGGER lost BEFORE UPDATE OF revision ON tree_catalog BEGIN SELECT RAISE(ABORT,'lost publication'); END",
  );
  await assert.rejects(f.catalog.publish(project, v.tree), /lost publication/);
  f.restart();
  assert.deepEqual(f.catalog.pending(project), [v.tree]);
  const accepted = await f.catalog.publish(project, v.tree);
  assert.deepEqual(await f.catalog.publish(project, v.tree), accepted);
  assert.deepEqual(f.catalog.pending(project), []);
  const { files } = await f.access(v.tree);
  assert.equal(await files.head(), 1);
  const stat = async (path: string) =>
    (await files.client.request({ kind: "stat", revision: files.id(1), path })).node;
  assert.deepEqual(await stat("link"), { kind: "link", target: "source" });
  const script = await stat("run");
  assert.ok(script.kind === "file" && script.executable);
  for (const path of ["omit", ".env", "node_modules"]) await assert.rejects(stat(path));
});

test("Git refs import the selected commit and reject a moving branch, even with identical files", async (t) => {
  const f = fixture(t);
  const commit = f.init();
  f.git("tag", "initial");
  const source = { kind: "git", repository: f.directory, ref: "refs/heads/main" } as const;
  const v = await f.catalog.preview({ ...f.folder, source });
  f.git("commit", "--allow-empty", "-qm", "next");
  f.write("source", "local only");
  await assert.rejects(f.catalog.approve(project, v.tree, v.approval), /changed/);
  const tag = await f.catalog.preview({ ...f.folder, source: { ...source, ref: "refs/tags/initial" } });
  assert.equal(tag.provenance.kind === "git" && tag.provenance.commit, commit);
  await f.catalog.approve(project, tag.tree, tag.approval);
  await f.catalog.publish(project, tag.tree);
  const { files } = await f.access(tag.tree);
  assert.equal((await files.read(await files.head(), "source")).toString(), "initial");
  assert.equal(readFileSync(f.directory + "/source", "utf8"), "local only");
  assert.equal(f.git("branch", "--show-current"), "main");
  await assert.rejects(
    f.catalog.preview({
      ...f.folder,
      project: "B",
      source: { ...source, repository: "https://user:secret@example.invalid/repo" },
    }),
    /credential-free/,
  );
});

test("dirty checkout imports final tracked bytes and only selected untracked files, without modifying the index", async (t) => {
  const f = fixture(t);
  const commit = f.init();
  f.git(
    "remote",
    "add",
    "origin",
    "https://fixture:synthetic-secret@example.invalid/owner/repo.git?credential=foo",
  );
  f.write("source", "staged");
  f.git("add", "source");
  f.write("source", "dirty");
  rmSync(f.directory + "/to-delete");
  f.write("keep", "untracked");
  f.write("skip", "unselected");
  f.write("ignored", "ignored");
  f.write(".env", "private");
  const index = f.directory + "/.git/index";
  const before = readFileSync(index),
    mtime = statSync(index).mtimeMs;
  const source = { kind: "checkout", directory: f.directory, include: ["keep"] } as const;
  await assert.rejects(f.catalog.preview(f.folder), /checkout/);
  await assert.rejects(
    f.catalog.preview({ ...f.folder, source: { ...source, include: [".env"] } }),
    /protected/,
  );
  const v = await f.catalog.preview({ ...f.folder, source: { ...source, include: ["keep"] } });
  assert.deepEqual(v.provenance, {
    kind: "checkout",
    commit,
    ref: "refs/heads/main",
    origin: "https://example.invalid/owner/repo.git",
  });
  assert.deepEqual(v.deleted, ["to-delete"]);
  assert.deepEqual(
    v.excluded.map((e) => e.path),
    [".env", ".git", "ignored", "skip"],
  );
  await f.catalog.approve(project, v.tree, v.approval);
  await f.catalog.publish(project, v.tree);
  assert.ok(!JSON.stringify(f.db.prepare("SELECT * FROM tree_catalog").all()).includes("synthetic-secret"));
  const { files } = await f.access(v.tree);
  const head = await files.head();
  assert.equal((await files.read(head, "source")).toString(), "dirty");
  assert.equal((await files.read(head, "keep")).toString(), "untracked");
  for (const path of [".git", "skip", "ignored", "to-delete", ".env"])
    await assert.rejects(files.read(head, path));
  assert.deepEqual(readFileSync(index), before);
  assert.equal(statSync(index).mtimeMs, mtime);
});

test("source and authority state stay separate and an unsafe symlink cannot be imported", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.catalog.preview({ ...f.folder, source: { kind: "folder", directory: f.root } }),
    /separate/,
  );
  await assert.rejects(
    f.catalog.preview({ ...f.folder, source: { kind: "folder", directory: f.repository } }),
    /separate/,
  );
  const other = f.root + "/other";
  f.cli("init", other);
  assert.throws(
    () => new TreeCatalog(f.db, { mode, repository: other, binary: resolve("target/debug/weave-import") }),
    /another/,
  );
  symlinkSync("../catalog.db", f.directory + "/unsafe");
  await assert.rejects(f.catalog.preview(f.folder), /incomplete/);
  assert.deepEqual(f.catalog.pending(project), []);
  const review = await f.catalog.preview({ ...f.folder, exclude: ["unsafe"] });
  assert.deepEqual(
    review.snapshot.items.map((i) => i.path),
    ["source"],
  );
});

test("a tracked build script and a selected ignored file survive checkout import", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("build", "script");
  mkdirSync(f.directory + "/dist");
  f.write("dist/checked-in", "intentional");
  f.git("add", "build", "dist/checked-in");
  f.write("ignored", "important");
  mkdirSync(f.directory + "/unselected");
  f.write("unselected/other", "unselected");
  mkdirSync(f.directory + "/extra");
  f.write("extra/choice", "nested");
  f.write("extra/other", "unselected");
  const v = await f.catalog.preview({
    ...f.folder,
    source: { kind: "checkout", directory: f.directory, include: ["ignored", "extra/choice"] },
  });
  await f.catalog.approve(project, v.tree, v.approval);
  await f.catalog.publish(project, v.tree);
  const { files } = await f.access(v.tree);
  const head = await files.head();
  await assert.rejects(files.read(head, "extra/other"), { code: "missing" });
  await assert.rejects(files.client.request({ kind: "stat", revision: files.id(head), path: "unselected" }), {
    code: "missing",
  });
  for (const [path, text] of [
    ["build", "script"],
    ["dist/checked-in", "intentional"],
    ["ignored", "important"],
    ["extra/choice", "nested"],
  ] as const)
    assert.equal((await files.read(head, path)).toString(), text);
});

async function fileFixture(t: TestContext) {
  const f = fixture(t);
  mkdirSync(f.directory + "/src");
  f.write("src/notes", "hello π\n");
  f.write("src/duplicate", "aaa");
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  await f.catalog.publish(project, tree);
  const { files } = await f.access(tree, "src");
  const grant = { id: "scoped-v1", files, writable: true };
  const service = nativeFiles((id) => (id === tree ? grant : undefined));
  let counter = 0;
  async function prepare(tool: string, args: Operation["args"] = {}): Promise<Operation> {
    const name = "weave_" + tool;
    const target = service.resolve({ name, tree, home: "session", directory: "src", args });
    assert.ok(target);
    const key = "op/" + ++counter;
    return {
      name,
      args,
      service: "files",
      target: { ...target, ...(await service.pin!(target)) },
      key,
      task: 1 as Operation["task"],
      callId: key,
      requestId: key,
      answer: { kind: "decision", allow: true },
    };
  }
  const run = async (tool: string, args: Operation["args"] = {}, state: Receipt["state"] = "succeeded") => {
    const result = await service.start(await prepare(tool, args));
    assert.equal(result?.state, state, tool + ": " + result?.text);
    return result!;
  };
  return { f, tree, files, grant, service, prepare, run };
}

test("Pi file tools use exact snapshots, scoped names, byte ranges and reversible writes", async (t) => {
  const { run, files, prepare, service, f } = await fileFixture(t);
  const path = "notes";
  assert.equal((await run("checkpoint")).revision, 1);
  assert.match((await run("list", { path: "." })).text!, /"path":"notes"/);
  assert.match((await run("glob", { path: ".", pattern: "n*" })).text!, /"notes"/);
  assert.match((await run("search", { query: "π" })).text!, /"offset":6/);
  assert.match((await run("stat", { path })).text!, /"size":9/);
  assert.match((await run("read", { path, offset: 6, length: 2 })).text!, /π$/);
  await run("read", { path, offset: 7, length: 1 }, "failed");
  assert.match((await run("read", { path, length: 7 })).text!, /Bytes 0\.\.6 of 9\nhello $/);
  const before = await prepare("read", { path });
  await run("patch", { path: "duplicate", oldText: "aa", text: "b" }, "failed");
  assert.equal((await run("patch", { path, oldText: "π", text: "world" })).revision, 2);
  assert.match((await service.start(before))!.text!, /hello π/);
  assert.match((await run("diff", { path })).text!, /-hello π\n\+hello world/);
  assert.match((await run("search", { query: "π", revision: 1 })).text!, /"notes"/);
  assert.match((await run("history", { path })).text!, /"revision":2,"kind":"changed"/);
  assert.equal((await run("rename", { path, to: "renamed" })).revision, 3);
  assert.equal((await run("delete", { path: "renamed" })).revision, 4);
  assert.equal((await run("edit", { path: "other", text: "keep" })).revision, 5);
  assert.equal((await run("restore", { path, revision: 1 })).revision, 6);
  assert.match((await run("read", { path })).text!, /hello π/);
  assert.match((await run("read", { path, revision: 2 })).text!, /hello world/);
  assert.match((await run("diff", { path, from: 2 })).text!, /\+hello π/);
  assert.equal((await files.read(6, "src/other")).toString(), "keep");
  assert.equal(readFileSync(f.directory + "/src/notes", "utf8"), "hello π\n");
});

test("file access enforces the directory, both rename paths, tree, original grant and approval", async (t) => {
  const { run, files, prepare, service, tree, grant } = await fileFixture(t);
  const path = "notes";
  for (const bad of ["..", "/notes", "../source", "a/../source", "a//b", "a\\b", "c:/test", "x\0"]) {
    await run("read", { path: bad }, "failed");
    await run("rename", { path, to: bad }, "failed");
  }
  await run("delete", { path: "." }, "failed");
  await run("edit", { path, text: "wrong version", expectedRevision: 3 }, "failed");
  const op = await prepare("edit", { path, text: "deny" });
  assert.equal((await service.start({ ...op, answer: undefined }))?.state, "failed");
  assert.equal(
    (await service.start({ ...op, target: { ...op.target, revisionId: "wrong" } }))?.state,
    "failed",
  );
  assert.equal(service.resolve({ tree: "other", home: null, name: "weave_read", args: { path } }), null);
  await assert.rejects(files.read(1, "source"), { code: "forbidden" });
  grant.writable = false;
  assert.equal(service.resolve({ tree, home: null, name: op.name, args: op.args }), null);
  assert.equal(await service.authorized(op), false);
  grant.writable = true;
  grant.id = "rotated";
  assert.equal((await service.start(op))?.state, "failed");
  assert.equal((await service.reconcile!({ ...op, started: true }))?.state, "unknown");
  assert.equal(await files.head(), 1);
});

test("stale approval fails and an unacknowledged write recovers its original revision exactly once", async (t) => {
  const { prepare, service, files, run } = await fileFixture(t);
  const path = "notes";
  const stale = await prepare("delete", { path });
  const op = await prepare("edit", { path, text: "changed" });
  const position = files.position.bind(files);
  files.position = async () => {
    throw Error("reply lost");
  };
  assert.equal((await service.start(op))?.state, "retry");
  files.position = position;
  assert.equal(await files.head(), 2);
  assert.equal((await service.start(stale))?.state, "failed");
  await run("edit", { path, text: "later" });
  assert.equal((await service.reconcile!({ ...op, started: true }))?.revision, 2);
  assert.equal(await files.head(), 3);
  assert.equal((await files.read(3, "src/notes")).toString(), "later");
});

// Resolve Pi through Node so it uses its own installed provider registry.
async function nativeClient(): Promise<typeof import("../durable/test/native-client.ts")> {
  return import(new URL("../../durable/test/native-client.ts", import.meta.url).href);
}

test("real Pi uses PandoFS without compute and keeps the original directory through restart and move", async (t) => {
  const { open } = await nativeClient();
  const { files, tree, service, f, grant } = await fileFixture(t);
  const c = await open(t, () => ({
    files: service,
    session: (id) => (id === "a" ? { tree, directory: "src" } : null),
  }));
  await c.thread.setHome("a");
  await c.submit("read", "read notes");
  await c.wait("turnEnded");
  assert.match((await c.wait("assistant")).text, /hello π/);
  await c.submit("change", "edit approved");
  const proposal = await c.wait("toolProposed", 2);
  assert.ok(proposal.approvalId);
  assert.match(proposal.summary, /src/);
  await c.thread.setHome(null);
  await c.restart();
  await c.command("allow", "change", {
    kind: "answer",
    requestId: proposal.approvalId,
    answer: { kind: "decision", allow: true },
  });
  await c.wait("turnEnded", 2);
  assert.equal(await files.head(), 2);
  assert.equal((await files.read(2, "src/notes")).toString(), "approved");
  assert.doesNotMatch(JSON.stringify(c.frames), /scoped-v1/);
  const root = await f.access(tree);
  Object.assign(grant, { files: root.files, id: "root-v2" });
  await c.thread.grantTree(tree);
  await c.submit("detached", "read source");
  await c.wait("turnEnded", 3);
  assert.match((await c.wait("assistant", 3)).text, /initial/);
  await files.edit(2, "src/notes", Buffer.from("concurrent"), "outside");
  await c.submit("stale", "edit stale");
  await c.wait("turnEnded", 4);
  assert.match((await c.wait("assistant", 4)).text, /changed/);
  assert.equal(await files.head(), 3);
});

test("Pi recovers a committed file mutation after eviction without overwriting a later save", async (t) => {
  const { open } = await nativeClient();
  const { files, tree, service } = await fileFixture(t);
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const start = service.start;
  let starts = 0;
  service.start = async (c) => {
    starts++;
    const result = await start(c);
    committed.resolve();
    await release.promise;
    return result;
  };
  const c = await open(t, () => ({ files: service, session: () => ({ tree, directory: "src" }) }));
  await c.thread.setHome("a");
  await c.submit("write", "edit once");
  const { approvalId } = await c.wait("toolProposed");
  await c.command("allow", "write", {
    kind: "answer",
    requestId: approvalId,
    answer: { kind: "decision", allow: true },
  });
  await committed.promise;
  assert.equal((await files.read(2, "src/notes")).toString(), "once");
  await files.edit(2, "src/notes", Buffer.from("later"), "concurrent");
  await c.restart();
  release.resolve();
  await c.wait("turnEnded");
  assert.equal(starts, 1);
  assert.match((await c.wait("assistant")).text, /Revision 2/);
  assert.equal(await files.head(), 3);
  assert.equal((await files.read(3, "src/notes")).toString(), "later");
});
