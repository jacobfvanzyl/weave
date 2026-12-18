import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, writeFile, readFile, rm, link, symlink } from "node:fs/promises";
import { importTree } from "../../scripts/tree-import.ts";
import { sha } from "../replica/store.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "weave-overlay-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const project = join(dir, "project");
  const receipts = join(dir, "receipts");
  await mkdir(project);
  const base = { revision: 1, revisionId: sha("base") };
  const calls: object[] = [];
  const empty = async (method: string, data?: object) => {
    if (method === "tree/status") return { tree: "working", ...base };
    assert.ok(data && method === "tree/import" && "kind" in data);
    if (data.kind === "manifest") return { files: [], next: null };
    calls.push(data);
    return { token: sha("page") };
  };
  return { dir, project, receipts, base, calls, empty };
}

test("preview of a Git checkout selects tracked working bytes, skips secrets and build products and writes nothing", async (t) => {
  const { project, receipts, calls, empty } = await fixture(t);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd: project,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  git("init", "--quiet");
  await mkdir(join(project, "lib"));
  await mkdir(join(project, "lib", "build"));
  await writeFile(join(project, "lib", "build", "ignored"), "generated");
  await writeFile(join(project, "lib", "one"), "indexed");
  await writeFile(join(project, "build"), "ok", { mode: 0o700 });
  await writeFile(join(project, ".env.dev"), "private");
  git("add", "-f", ".");
  await writeFile(join(project, "untracked"), "local");
  await writeFile(join(project, "lib", "one"), "working");
  const index = await readFile(join(project, ".git", "index"));
  const plan = await importTree(project, undefined, receipts, empty);
  assert.ok("approval" in plan && plan.approval);
  assert.equal(plan.files, 2);
  assert.deepEqual(
    plan.entries?.map((e) => [e.path, e.executable]),
    [
      ["build", true],
      ["lib/one", false],
    ],
  );
  assert.ok(plan.skipped?.includes(".env.dev") && plan.skipped.includes("lib/build/"));
  assert.equal(calls.length, 0);
  assert.deepEqual(await readFile(join(project, ".git", "index")), index);
  await assert.rejects(
    importTree(project, plan.approval, receipts, async (method, data) => {
      if (data && "kind" in data && data.kind === "publish") return { kind: "conflict" };
      return empty(method, data);
    }),
    /Working Tree changed/,
  );
  assert.equal(calls.length, 1);
  assert.ok(JSON.stringify(calls[0]).includes(Buffer.from("working").toString("base64")));
  assert.deepEqual(await readFile(join(project, ".git", "index")), index);
});

test("a linked or changing source cannot send unapproved bytes even during a multipart upload", async (t) => {
  const { project, receipts, calls, empty } = await fixture(t);
  const file = join(project, "x");
  const alias = join(project, "alias");
  const large = Buffer.alloc((4 << 20) + 5, 1);
  await writeFile(file, large);
  await link(file, alias);
  await assert.rejects(importTree(project, undefined, receipts, empty));
  await rm(alias);
  await symlink(file, alias);
  await assert.rejects(importTree(project, undefined, receipts, empty));
  await rm(alias);
  const plan = await importTree(project, undefined, receipts, empty);
  assert.ok("approval" in plan && plan.approval);
  await assert.rejects(
    importTree(project, plan.approval, receipts, async (method, data) => {
      if (data && "kind" in data && data.kind === "manifest") {
        large[15] = 2;
        await writeFile(file, large);
      }
      return empty(method, data);
    }),
    /File changed/,
  );
  assert.equal(calls.length, 0);
});

test("a multipart retry resumes at the first unacknowledged part of the approved file", async (t) => {
  const { project, receipts, empty } = await fixture(t);
  const large = Buffer.alloc((9 << 20) + 9, 7);
  await writeFile(join(project, "x"), large);
  const plan = await importTree(project, undefined, receipts, empty);
  assert.ok("approval" in plan && plan.approval);
  const seen: number[] = [];
  const transmit = async (method: string, data?: object) => {
    if (data && "kind" in data) {
      if (data.kind === "part" && "index" in data) {
        seen.push(Number(data.index));
        if (seen.length === 2) throw Error("interrupted");
        return { part: sha(String(data.index)) };
      }
      if (data.kind === "publish")
        return { kind: "published", head: { revision: 2, revisionId: sha("head") } };
    }
    return empty(method, data);
  };
  await assert.rejects(importTree(project, plan.approval, receipts, transmit), /interrupted/);
  await importTree(project, plan.approval, receipts, transmit);
  assert.deepEqual(seen, [0, 1, 1, 2]);
});

test("a scattered overlay respects the directory limit even when every change fits in a byte", async (t) => {
  const { project, receipts, empty } = await fixture(t);
  for (let i = 0; i < 11; i++) {
    const folder = join(project, String(i), "a/".repeat(49));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "x"), "x");
  }
  const plan = await importTree(project, undefined, receipts, empty);
  assert.ok("approval" in plan && plan.approval);
  const sizes: number[] = [];
  await importTree(project, plan.approval, receipts, async (method, data) => {
    if (data && "kind" in data) {
      if (data.kind === "stage" && "changes" in data && Array.isArray(data.changes))
        sizes.push(data.changes.length);
      if (data.kind === "publish")
        return { kind: "published", head: { revision: 2, revisionId: sha("head") } };
    }
    return empty(method, data);
  });
  assert.deepEqual(sizes, [5, 5, 1]);
});

test("a preview is bound to its installation and refuses a file/directory collision before any upload", async (t) => {
  const { project, receipts, calls, empty } = await fixture(t);
  await mkdir(join(project, "src"));
  await writeFile(join(project, "src/a"), "a");
  const first = await importTree(project, undefined, receipts, empty, "https://first.invalid");
  assert.ok("approval" in first && first.approval);
  await assert.rejects(
    importTree(project, first.approval, receipts, empty, "https://second.invalid"),
    /approval changed/,
  );
  await assert.rejects(
    importTree(project, undefined, receipts, async (method, data) => {
      if (method === "tree/import" && data && "kind" in data && data.kind === "manifest") {
        return { files: [{ path: "src", size: 0, id: sha(""), executable: false }], next: null };
      }
      return empty(method, data);
    }),
    /share a path/,
  );
  assert.equal(calls.length, 0);
});
