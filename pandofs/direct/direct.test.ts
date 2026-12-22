import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
  existsSync,
  unlinkSync,
  renameSync,
  chmodSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { Direct } from "./index.ts";
import type { Binding } from "../../compute/contract/machine.ts";
const binary = process.env.PANDOFS_ATTACH!;
const allow = () => true;
function setup(t: { after: (fn: () => void) => void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "here-")));
  const path = join(root, "dir"),
    home = join(root, "home");
  mkdirSync(path);
  mkdirSync(home, { mode: 0o700 });
  const db = new DatabaseSync(join(home, "commands.sqlite"));
  t.after(() => {
    db.close();
    rmSync(root, { force: true, recursive: true });
  });
  const create = () => new Direct({ home, db, binary, local: ["mac"] });
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: path, encoding: "utf8" });
  const write = (p: string, value: string | Buffer) => writeFileSync(join(path, p), value);
  const read = (p: string) => readFileSync(join(path, p), "utf8");
  async function run(c: Direct, key: string, continuous = false) {
    const reference = await c.claim(path, "mac", key, continuous);
    const b: Binding = {
      computer: "mac",
      identity: "one",
      id: key,
      key,
      work: { kind: "directory", reference, continuous },
    };
    const r = await c.prepare(b, allow);
    const ref = await c.verify(b, r.input!, allow);
    const target = c.directory(b.computer, ref);
    return { b, target, r };
  }
  return { root, path, home, db, create, run, write, read, git };
}

for (const fault of ["offline", "edited", "ignored", "revoked", "partial", "malformed", "refused", "receive"]) {
  test("interrupted direct negotiation stays bounded and fails closed when " + fault, async (t) => {
    const { create, path, git, write } = setup(t);
    git("init", "-b", "test");
    write("input", "original");
    const c = create();
    const seen: string[] = [];
    let active = true;
    c.register("remote", async function* (_, data) {
      const head = await data[Symbol.asyncIterator]().next();
      const q = JSON.parse(Buffer.from(head.value).toString());
      seen.push(q.kind);
      if (q.kind === "offer") {
        if (fault === "revoked") active = false;
        if (fault === "edited") write("input", "new work");
        if (fault === "ignored") write(".git/info/exclude", "input\n");
        if (fault === "partial") yield Buffer.from("{");
        if (fault === "malformed") return yield Buffer.from("invalid\n");
        if (fault === "refused" || fault === "receive") {
          const reply = {
            version: 1,
            operation: q.operation,
            root: q.expectedRoot,
            state: fault === "refused" ? "blocked" : "offered",
            offer: { version: 2, digest: q.proposal.digest, have: 0, bases: [] },
          };
          yield Buffer.from(JSON.stringify(reply) + "\n");
          return;
        }
      }
      throw Error("disconnect");
    });
    const ref = await c.claim(path, "remote", "key", false);
    const binding: Binding = {
      computer: "remote",
      identity: "peer",
      key: "key",
      id: "test",
      work: { kind: "directory", reference: ref },
    };
    await assert.rejects(c.prepare(binding, () => active));
    assert.deepEqual(
      seen,
      fault === "offline" ? ["offer", "offer"] : fault === "receive" ? ["offer", "receive"] : ["offer"],
    );
    await c.refused(binding);
  });
}

test("direct Git worktree, selected dirty files, deletion, mode, reuse and conflict", async (t) => {
  const { create, write, read, git, run } = setup(t);
  git("init", "-b", "demo");
  write("a", "staged");
  git("add", "a");
  write("a", "dirty");
  write("b", "untracked");
  write(".env", "local");
  write(".gitignore", "ignored\n");
  write("ignored", "local");
  const c = create();
  const { b, r, target } = await run(c, "first");
  assert.equal(readFileSync(join(target, "a"), "utf8"), "dirty");
  for (const file of [".git", ".env", "ignored"]) assert.equal(existsSync(join(target, file)), false);
  unlinkSync(join(target, "b"));
  writeFileSync(join(target, "a"), "final");
  writeFileSync(join(target, "c"), "added");
  chmodSync(join(target, "c"), 0o755);
  const out = await create().capture(b, r.input!, allow);
  assert.equal(out.state, "applied");
  assert.equal(read("a"), "final");
  assert.equal(git("show", ":a"), "staged");
  assert.equal(statSync(join(target, "c")).mode & 0o111, 0o111);
  assert.equal(read("c"), "added");
  assert.equal((await c.resume(b, allow)).root, out.root);
  const next = await run(c, "second");
  assert.equal(target, next.target);
  assert.equal(next.r.transferred, 0);
  assert.equal((await c.resume(next.b, allow)).state, "unchanged");
  write("a", "next");
  const third = await run(c, "third");
  write("a", "local");
  writeFileSync(join(target, "a"), "remote");
  const conflict = await c.resume(third.b, allow);
  assert.deepEqual(conflict.conflicts, ["a"]);
  assert.equal(read("a"), "local");
});
test("reject a replaced checkout and a replaced Computer directory", async (t) => {
  const { path, create, write, run } = setup(t);
  write("file", "same");
  const c = create();
  const first = await run(c, "a");
  renameSync(path, path + ".old");
  mkdirSync(path);
  write("file", "same");
  await assert.rejects(c.resume(first.b, allow));
  rmSync(path, { recursive: true });
  renameSync(path + ".old", path);
  assert.equal((await c.resume(first.b, allow)).state, "unchanged");
  renameSync(first.target, first.target + ".old");
  mkdirSync(first.target, { mode: 0o700 });
  writeFileSync(join(first.target, "file"), "same");
  await assert.rejects(run(c, "b"), /replaced/);
});

import { Objects } from "./objects.test-support.ts";
import { pendingStore, type PendingIntent } from "@pandofs/contracts/pending";
import { helper, destination, hash } from "./helper.ts";
import { isDeepStrictEqual as equal } from "node:util";
test("recover a lost reply after disposing the writer, then resume interrupted cleanup", async (t) => {
  const { path, root, home, db, read, write } = setup(t);
  const device = join(root, "device");
  const bucket = new Objects();
  let online = true,
    lost = true,
    kept = true,
    writes = 0,
    pinned: PendingIntent | undefined;
  const create = () =>
    new Direct({
      home,
      db,
      binary,
      local: [],
      available: () => online,
      machine: () => ({
        disposable: true,
        open: (p, s, current) => helper(binary, destination(device, p), current),
      }),
      recovery: {
        retains: async () => kept,
        open: async (i, current) => {
          pinned ??= i;
          const store = pendingStore(bucket, (_, v) => current() && equal(v, pinned));
          return {
            ...store,
            put: async (...args) => {
              writes++;
              const proof = await store.put(...args);
              if (lost) {
                lost = false;
                throw Error("lost response");
              }
              return proof;
            },
          };
        },
      },
    });
  write("before", "remove me");
  write("change", "input");
  write("keep", "unmodified-private");
  const c = create();
  const ref = await c.claim(path, "one", "k", false);
  const b: Binding = {
    id: "cmd",
    key: "k",
    computer: "one",
    identity: "dev",
    work: { kind: "directory", reference: ref },
  };
  const r = await c.prepare(b, allow);
  const pair = await c.verify(b, r.input!, allow);
  assert.equal(bucket.bytes.size, 0);
  const marker = join(home, "returns", hash(path));
  assert.ok(existsSync(marker));
  const d = destination(device, pair);
  unlinkSync(join(d.root, "before"));
  writeFileSync(join(d.root, "new"), "created");
  writeFileSync(join(d.root, "change"), "after");
  online = false;
  kept = false;
  await assert.rejects(c.capture(b, r.input!, allow), /independent/);
  kept = true;
  await assert.rejects(c.resume(b, allow), /lost response/);
  assert.equal(readFileSync(join(d.root, "new"), "utf8"), "created");
  const stored = await create().resume(b, allow);
  assert.equal(stored.state, "secured");
  assert.equal(writes, 1);
  assert.ok(!Buffer.concat([...bucket.bytes.values()]).includes("unmodified-private"));
  rmSync(device, { recursive: true });
  online = true;
  await assert.rejects(create().resume(b, () => false));
  assert.equal(read("change"), "input");
  bucket.failDelete = true;
  await assert.rejects(create().resume(b, allow));
  assert.equal(read("change"), "after");
  assert.equal(read("new"), "created");
  assert.equal(existsSync(join(path, "before")), false);
  write("new", "saved since first application");
  bucket.failDelete = false;
  assert.equal((await create().resume(b, allow)).state, "applied");
  assert.equal(read("new"), "saved since first application");
  assert.equal(existsSync(device), false);
  assert.equal(bucket.bytes.size, 1);
  assert.equal(existsSync(marker), false);
});

import { privateRepository } from "@pandofs/contracts/private";
import type { Call } from "@pandofs/contracts/hosted";
test("a hosted pin requires the current head, returns a conditional publication and recovers a lost reply", async (t) => {
  const { home, db } = setup(t);
  const tree = "demo",
    bucket = new Objects();
  const repo = privateRepository({ tree, bucket, stagingScope: "test" });
  const f = (path: string, v: string) => ({ path, bytes: Buffer.from(v), executable: false });
  const original = await repo.initialize({
    operation: "init",
    files: [f("file", "old"), f("remove", "remove")],
  });
  let revoked = false,
    dropped = true;
  const authority = {
    ...repo,
    async commit(...args: Parameters<typeof repo.commit>) {
      const result = await repo.commit(...args);
      if (dropped) {
        dropped = false;
        throw Error("lost response");
      }
      return result;
    },
  };
  const repositories = new Map([[tree, { tree, repository: authority, authorize: (q: Call) => !revoked }]]);
  const open = () => new Direct({ home, db, binary, local: ["mac"], repositories });
  const b: Binding = {
    id: "publish",
    key: "a",
    computer: "mac",
    identity: "local",
    work: { kind: "hosted", tree, ...original },
  };
  const c = open();
  const r = await c.prepare(b, allow);
  const dir = c.directory("mac", await c.verify(b, r.input!, allow));
  assert.equal(readFileSync(join(dir, "file"), "utf8"), "old");
  writeFileSync(join(dir, "file"), "new");
  unlinkSync(join(dir, "remove"));
  await assert.rejects(c.capture(b, r.input!, allow), /lost response/);
  revoked = true;
  await assert.rejects(open().resume(b, allow));
  revoked = false;
  const result = await open().resume(b, allow);
  assert.equal(result.state, "applied");
  assert.equal(result.published?.revision, 2);
  assert.equal((await repo.head()).revision, 2);
  const files = (await repo.checkout(await repo.head())).files;
  assert.equal(files.length, 1);
  assert.equal(Buffer.from(files[0].bytes).toString(), "new");
  await assert.rejects(open().prepare({ ...b, id: "stale", key: "stale" }, allow));
  const second = { ...b, id: "another", key: "b", work: { ...b.work, ...(await repo.head()) } } as Binding;
  const input = (await c.prepare(second, allow)).input!;
  const next = c.directory("mac", await c.verify(second, input, allow));
  writeFileSync(join(next, "file"), "remote save");
  await repo.publish({ operation: "elsewhere", files: [f("file", "other edit")], base: await repo.head() });
  const conflict = await c.capture(second, input, allow);
  assert.equal(conflict.state, "conflict");
  assert.equal((await repo.head()).revision, 3);
});

test("an interrupted sender with a newer save needs a durable refusal before replanning", async (t) => {
  const { path, home, db, write, root } = setup(t);
  let dropped = false,
    refused = 0,
    cancelled = 0;
  const device = join(root, "peer");
  const open = () =>
    new Direct({
      home,
      db,
      binary,
      local: [],
      machine: () => ({
        open: (p, s, current) => {
          const peer = helper(binary, destination(device, p), current);
          return {
            send: peer.send,
            async run(r, body) {
              if (r.kind === "refuse") refused++;
              const c =
                r.kind === "receive" && !dropped
                  ? (async function* () {
                      for await (const piece of body!) {
                        dropped = true;
                        yield piece.subarray(0, 4);
                        await new Promise((resolve) => setTimeout(resolve, 70));
                        throw Error("lost stream");
                      }
                    })()
                  : body;
              const out = await peer.run(r, c);
              if (r.kind === "refuse" && out.state === "refused") cancelled++;
              return out;
            },
          };
        },
      }),
    });
  write("input", "first");
  const b: Binding = {
    computer: "out",
    identity: "a",
    key: "one",
    id: "one",
    work: { kind: "directory", reference: await open().claim(path, "out", "one", false) },
  };
  await assert.rejects(open().prepare(b, allow));
  write("input", "updated after interruption");
  const c = open();
  const command = await c.prepare(b, allow);
  const copy = await c.verify(b, command.input!, allow);
  assert.equal(refused, 1);
  assert.equal(cancelled, 1);
  assert.equal(
    readFileSync(join(device, "copies", copy, "work", "input"), "utf8"),
    "updated after interruption",
  );
});

import { temporaryReturns } from "./pending.ts";
test("temporary returns require the original scope and exact result for explicit discard", async (t) => {
  const { path, root, home, db, write, read } = setup(t);
  const device = join(root, "disposable");
  const bucket = new Objects();
  let online = true,
    grant = true;
  const actions = new Set<string>();
  const recovery = temporaryReturns(bucket, {
    retained: async () => true,
    authorize: async (action, intent) => {
      actions.add(action);
      return grant && intent.from === "right";
    },
  });
  const c = new Direct({
    home,
    db,
    binary,
    local: [],
    available: () => online,
    recovery,
    machine: () => ({
      disposable: true,
      open: (p, s, current) => helper(binary, destination(device, p), current),
    }),
  });
  write("file", "existing");
  const b: Binding = {
    id: "discard",
    key: "k",
    computer: "one",
    identity: "disk",
    work: { kind: "directory", reference: await c.claim(path, "one", "k", false) },
  };
  const r = await c.prepare(b, allow);
  const p = await c.verify(b, r.input!, allow);
  writeFileSync(join(destination(device, p).root, "file"), "result");
  online = false;
  const secured = await c.capture(b, r.input!, allow);
  assert.equal(secured.state, "secured");
  await assert.rejects(c.discard(b, r.input!, allow));
  grant = false;
  await assert.rejects(c.discard(b, secured.root!, allow));
  grant = true;
  const discarded = await c.discard(b, secured.root!, allow);
  assert.equal(discarded.state, "discarded");
  assert.ok(actions.has("discard"));
  assert.equal(read("file"), "existing");
  assert.equal(bucket.bytes.size, 1);
});
test("a branch switch stops delivery until the original checkout and branch return", async (t) => {
  const { run, write, read, git, create } = setup(t);
  git("init", "-b", "initial");
  write("file", "base");
  git("add", "file");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "synthetic",
  );
  const c = create();
  const a = await run(c, "branch");
  writeFileSync(join(a.target, "file"), "changed");
  git("switch", "-qc", "other");
  await assert.rejects(c.resume(a.b, allow));
  assert.equal(read("file"), "base");
  git("switch", "-q", "initial");
  assert.equal((await create().resume(a.b, allow)).state, "applied");
  assert.equal(read("file"), "changed");
});
