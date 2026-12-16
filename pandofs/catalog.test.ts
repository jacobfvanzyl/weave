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
import { TreeCatalog, TreeClient, WorkingTree } from "./index.ts";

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
    async access(tree: string) {
      const server = spawn("bun", ["fixture.mjs", mode, repository, tree], {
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
