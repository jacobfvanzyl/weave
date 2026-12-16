import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fixture, project } from "./catalog-fixture.ts";

const session = { kind: "session", id: "editing" } as const;
const operation = { kind: "operation", id: "editing" } as const;
async function setup(t: TestContext) {
  // This synthetic owner creates flat pins. Unseal their directories
  // after all checks, before fixture() removes this test's private root.
  t.after(() => {
    if (!existsSync(privateDirectory)) return;
    for (const item of readdirSync(privateDirectory, { withFileTypes: true, recursive: true })) {
      if (item.name === "pin" && item.isDirectory()) chmodSync(item.parentPath + "/pin", 0o700);
    }
  });
  const f = fixture(t);
  const privateDirectory = f.root + "/owner";
  const { tree, approval } = await f.catalog.preview(f.folder);
  await f.catalog.approve(project, tree, approval);
  const { initialRevision } = await f.catalog.publish(project, tree);
  const { files } = await f.access(tree);
  assert.equal(await files.head(), 1);
  await files.edit(1, "source", Buffer.from("updated"), "direct");
  const pin = { project, tree, revision: initialRevision, access: "read-only" } as const;
  mkdirSync(privateDirectory, { mode: 0o700 });
  return { f, files, pin, privateDirectory };
}

test("a Session pin and operation scratch copy survive restart without following or publishing", async (t) => {
  const { f, files, pin, privateDirectory } = await setup(t);
  const sessions = f.catalog.copies(privateDirectory, session);
  const jobs = f.catalog.copies(privateDirectory, operation);
  const preview = await sessions.create(pin);
  const build = await jobs.create({ ...pin, access: "overlay", seconds: 3600 });
  assert.equal(preview.expires, null);
  assert.ok(build.expires && build.expires > Date.now() / 1000);
  assert.equal(readFileSync(preview.directory + "/source", "utf8"), "initial");
  assert.equal(readFileSync(build.directory + "/source", "utf8"), "initial");
  assert.equal(statSync(preview.directory).mode & 0o222, 0);
  assert.equal(statSync(preview.directory + "/source").mode & 0o222, 0);
  assert.deepEqual(jobs.list(), [{ id: build.id, incomplete: false }]);
  await assert.rejects(sessions.release(build.id), /Missing/);
  await assert.rejects(jobs.create({ ...pin, seconds: 0 }), /Invalid/);
  await assert.rejects(jobs.create({ ...pin, project: "other" }), /unavailable/);
  writeFileSync(build.directory + "/source", "scratch");
  await files.edit(2, "source", Buffer.from("latest"), "another");
  assert.equal((await jobs.inspect(build.id)).dirty, true);
  assert.equal((await sessions.inspect(preview.id)).dirty, false);
  assert.equal((await files.read(3, "source")).toString(), "latest");
  assert.equal(readFileSync(preview.directory + "/source", "utf8"), "initial");
  assert.equal(await files.head(), 3);
  renameSync(f.repository, f.repository + ".away");
  f.restart();
  assert.equal((await f.catalog.copies(privateDirectory, session).release(preview.id)).released, true);
  assert.equal((await f.catalog.copies(privateDirectory, operation).release(build.id)).released, true);
  renameSync(f.repository + ".away", f.repository);
  assert.equal(await (await f.access(pin.tree)).files.head(), 3);
  f.restart();
  const again = f.catalog.copies(privateDirectory, operation);
  assert.equal((await again.inspect(build.id)).released, true);
  assert.equal((await again.release(build.id)).dirty, true);
  assert.equal(readFileSync(build.directory + "/source", "utf8"), "scratch");
});

test("a forced write to a pinned revision and a replaced overlay never become shared work", async (t) => {
  const { f, files, pin, privateDirectory } = await setup(t);
  const copies = f.catalog.copies(privateDirectory, operation);
  const preview = await copies.create(pin);
  chmodSync(preview.directory + "/source", 0o600);
  writeFileSync(preview.directory + "/source", "tamper");
  assert.equal((await copies.inspect(preview.id)).tampered, true);
  assert.equal((await copies.release(preview.id)).dirty, true);
  const build = await copies.create({ ...pin, access: "overlay" });
  renameSync(build.directory, build.directory + ".old");
  mkdirSync(build.directory);
  await assert.rejects(copies.release(build.id), /incomplete/);
  assert.equal(await files.head(), 2);
  assert.equal((await files.read(1, "source")).toString(), "initial");
});

test("whole-tree restore checks tree, expected head and operation, preserving later saves on replay", async (t) => {
  const { f, files, pin, privateDirectory } = await setup(t);
  const { tree, approval } = await f.catalog.preview({ ...f.folder, role: "alternative" });
  await f.catalog.approve(project, tree, approval);
  const other = await f.catalog.publish(project, tree);
  const request = {
    project,
    tree: pin.tree,
    source: pin.revision,
    expected: files.id(2),
    operation: "restore",
  };
  await assert.rejects(f.catalog.restoreRevision({ ...request, source: other.initialRevision }));
  await assert.rejects(
    f.catalog.copies(privateDirectory, session).create({ ...pin, revision: other.initialRevision }),
  );
  await assert.rejects(f.catalog.restoreRevision({ ...request, expected: pin.revision, operation: "stale" }));
  const restored = await f.catalog.restoreRevision(request);
  assert.equal(await files.head(), 3);
  assert.equal(files.id(3), restored);
  assert.equal((await files.read(3, "source")).toString(), "initial");
  assert.equal((await files.read(2, "source")).toString(), "updated");
  await files.edit(3, "source", Buffer.from("after restore"), "later");
  assert.equal(await f.catalog.restoreRevision(request), restored);
  await assert.rejects(f.catalog.restoreRevision({ ...request, expected: files.id(4) }));
  assert.equal(await files.head(), 4);
  assert.equal((await files.read(4, "source")).toString(), "after restore");
});

test("expiry retires access without disposing of an overlay or changing the tree", async (t) => {
  const { f, files, pin, privateDirectory } = await setup(t);
  const copies = f.catalog.copies(privateDirectory, operation);
  const build = await copies.create({ ...pin, access: "overlay", seconds: 2 });
  writeFileSync(build.directory + "/result", "build output");
  await wait(Math.max(0, build.expires! * 1000 - Date.now() + 50));
  assert.equal((await copies.inspect(build.id)).released, true);
  assert.equal(readFileSync(build.directory + "/result", "utf8"), "build output");
  assert.equal(await files.head(), 2);
});
