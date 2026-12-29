import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { instructions, select, tools, workspace } from "../agent/workspace.ts";
import type { Operation } from "../native/types.ts";
import { open } from "./native-client.ts";

const linux = { skip: process.platform !== "linux" };

export function repository(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "weave-agent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const root = join(dir, "state");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo], {
    env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return { dir, repo, root };
}

async function setup(t: TestContext) {
  const { dir, repo, root } = repository(t);
  const p = select(repo, root);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const s = await workspace(p, (q, ...args) => db.prepare(q).all(...args));
  const propose = async (name: string, args: Operation["args"]) => {
    const service = name === "weave_shell" ? s.compute! : s.files;
    const resolved = service.resolve({ ...s.defaults, home: null, name, args })!;
    assert.ok(resolved);
    const target = { ...resolved, ...(await service.pin!(resolved)) };
    const op = {
      key: randomUUID(),
      callId: randomUUID(),
      task: 1 as Operation["task"],
      service: name === "weave_shell" ? "compute" : "files",
      target,
      name,
      args,
    } as Operation;
    return {
      start: (signal?: AbortSignal) => service.start(op, signal),
      reconcile: () => service.reconcile!(op),
      op,
    };
  };
  const run = async (name: string, args: Operation["args"]) => (await (await propose(name, args)).start())!;
  return { dir, repo, root, db, s, p, propose, run };
}

test("local project instructions and skill metadata follow the selected directory", linux, async (t) => {
  const { dir, repo, root } = repository(t);
  const lib = join(repo, "lib");
  mkdirSync(join(repo, ".pi/skills/lang"), { recursive: true });
  mkdirSync(join(lib, ".agents/skills/internal"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "root text");
  writeFileSync(join(lib, "AGENTS.override.md"), "lib text");
  writeFileSync(join(lib, "AGENTS.md"), "overridden");
  writeFileSync(join(dir, "AGENTS.md"), "outside");
  writeFileSync(
    join(repo, ".pi/skills/lang/SKILL.md"),
    "---\nname: lang\ndescription: Follow syntax rules\n---\nbody stays local",
  );
  writeFileSync(
    join(lib, ".agents/skills/internal/SKILL.md"),
    "---\nname: manual-only\ndisable-model-invocation: true\n---",
  );
  const p = select(lib, root, true);
  const text = await instructions(p);
  assert.doesNotMatch(text, /provider requests per turn|output tokens per request/);
  assert.ok(text.indexOf("root text") >= 0 && text.indexOf("root text") < text.indexOf("lib text"));
  assert.match(text, /Follow syntax rules/);
  assert.doesNotMatch(text, /manual-only|body stays local|overridden|outside/);
  assert.equal(p.focus, "lib");
  assert.ok(!tools(p).some((name) => ["weave_edit", "weave_patch", "weave_shell"].includes(name)));
  assert.throws(() => select(repo, join(repo, "state")));
  assert.throws(() => select(dir, root));
});

test("only the bound writable checkout can preapprove local work", linux, async (t) => {
  const { p, s, db, propose } = await setup(t);
  const { op } = await propose("weave_shell", { command: "true" });
  const sql = (q: string) => db.prepare(q).all();
  const auto = await workspace({ ...p, yolo: true }, sql);
  const ro = await workspace({ ...p, readOnly: true }, sql);
  assert.equal(s.preapproved!(op), false);
  assert.equal(auto.preapproved!(op), false);
  const target = auto.compute!.resolve({ ...auto.defaults, home: null, name: op.name, args: op.args })!;
  const local = { ...op, target };
  assert.equal(auto.preapproved!(local), true);
  assert.equal(auto.preapproved!({ ...local, target: { ...target, compute: "other" } }), false);
  assert.equal(auto.preapproved!({ ...local, name: "weave_unknown" }), false);
  assert.equal(ro.preapproved!(local), false);
  assert.equal(ro.compute, undefined);
  assert.equal(ro.files.resolve({ ...ro.defaults, home: null, name: "weave_edit", args: {} }), null);
});

test("private paths, traversal, hard links and symlinks are never file tools", linux, async (t) => {
  const { dir, repo, run } = await setup(t);
  writeFileSync(join(dir, "hidden"), "sensitive");
  writeFileSync(join(repo, ".env.local"), "sensitive");
  symlinkSync(join(dir, "hidden"), join(repo, "alias"));
  linkSync(join(dir, "hidden"), join(repo, "linked"));
  symlinkSync(dir, join(repo, "outside"));
  for (const path of [".env.local", "../hidden", "alias", "linked", "outside/hidden", ".git/config"]) {
    assert.equal((await run("weave_read", { path })).state, "failed", path);
    assert.equal((await run("weave_edit", { path, text: "changed" })).state, "failed", path);
  }
  assert.equal(readFileSync(join(dir, "hidden"), "utf8"), "sensitive");
  assert.doesNotMatch((await run("weave_search", { query: "sensitive" })).text!, /sensitive/);
});

test("scoped coding tools apply one exact edit and run a real regression test", linux, async (t) => {
  const { repo, run, propose } = await setup(t);
  const path = "calc.mjs";
  const text = "export const double = x => x + 2;\n";
  writeFileSync(join(repo, path), text);
  writeFileSync(
    join(repo, "calc.test.mjs"),
    'import { double } from "./calc.mjs"; import assert from "node:assert/strict"; assert.equal(double(3),6);',
  );
  const suite = { command: "node --test calc.test.mjs" };
  assert.equal((await run("weave_shell", suite)).state, "failed");
  assert.match((await run("weave_glob", { path: ".", pattern: "**/*.test.mjs" })).text!, /calc.test.mjs/);
  assert.match((await run("weave_search", { query: "double", path })).text!, /calc.mjs:1:/);
  assert.match(
    (await run("weave_read", { path, offset: 13, length: 6 })).text!,
    /double.*\n\[continue at byte 19/,
  );
  assert.equal((await run("weave_patch", { path, oldText: "x", text: "no" })).state, "failed");
  const edit = await propose("weave_patch", { path, oldText: "x + 2", text: "x * 2" });
  const one = await edit.start();
  assert.equal(one?.state, "succeeded");
  assert.deepEqual(await edit.start(), one);
  assert.deepEqual(await edit.reconcile(), one);
  assert.equal(readFileSync(join(repo, path), "utf8"), text.replace("x + 2", "x * 2"));
  assert.equal((await run("weave_shell", suite)).state, "succeeded");
});

test(
  "approved shell is offline, owner secrets stay out and missing receipts do not replay",
  linux,
  async (t) => {
    const { dir, repo, db, propose, run } = await setup(t);
    const sibling = join(dir, "private");
    writeFileSync(sibling, "outside-sentinel");
    const visible = await run("weave_shell", {
      command: `git status --short && test -z "$SSH_AUTH_SOCK" && ! cat ${sibling} && ! touch ${dir}/escape && /bin/bash -c 'echo >/dev/tcp/127.0.0.1/1' 2>&1 | grep -qi 'Operation not permitted' && echo restricted`,
    });
    assert.equal(visible.state, "succeeded", visible.text);
    assert.match(visible.text!, /restricted/);
    assert.doesNotMatch(visible.text!, /outside-sentinel/);
    assert.equal(existsSync(join(dir, "escape")), false);
    const command = await propose("weave_shell", { command: "echo once >> effect" });
    assert.equal((await command.start())?.state, "succeeded");
    db.exec("UPDATE agent_receipts SET receipt=NULL");
    assert.equal((await command.reconcile())?.state, "unknown");
    assert.equal((await command.start())?.state, "unknown");
    assert.equal(readFileSync(join(repo, "effect"), "utf8"), "once\n");
  },
);

test("same-size edits and branch switches both revoke approval", linux, async (t) => {
  const { repo, propose } = await setup(t);
  const path = join(repo, "notes");
  writeFileSync(path, "one");
  const edit = await propose("weave_edit", { path: "notes", text: "mine" });
  writeFileSync(path, "two");
  assert.equal((await edit.start())?.state, "failed");
  const pending = await propose("weave_shell", { command: "echo replayed > notes" });
  execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/next"], { cwd: repo });
  assert.equal((await pending.start())?.state, "failed");
  assert.equal(readFileSync(path, "utf8"), "two");
});

test("changing a pinned checkout or replacing its root invalidates pending approval", linux, async (t) => {
  const { repo, propose } = await setup(t);
  const edit = await propose("weave_edit", { path: "notes", text: "mine" });
  writeFileSync(join(repo, "notes"), "theirs");
  assert.equal((await edit.start())?.state, "failed");
  assert.equal(readFileSync(join(repo, "notes"), "utf8"), "theirs");
  const shell = await propose("weave_shell", { command: "echo should-not-run > effect" });
  renameSync(repo, repo + ".old");
  mkdirSync(join(repo, ".git"), { recursive: true });
  assert.equal((await shell.start())?.state, "failed");
  assert.ok(!existsSync(join(repo, "effect")));
});

test("private owner review binds the exact pending command, including after restart", linux, async (t) => {
  const { repo, root } = repository(t);
  const p = select(repo, root);
  const c = await open(t, (sql) => workspace(p, sql));
  const command = "echo unique-marker >> result";
  await c.submit("one", "run " + command);
  const id = (await c.wait("toolProposed")).approvalId!;
  assert.equal(await c.thread.reviewOperation("different"), undefined);
  assert.equal((await c.thread.reviewOperation(id))?.args.command, command);
  await c.restart();
  assert.equal((await c.thread.reviewOperation(id))?.args.command, command);
  const accept = { kind: "answer", requestId: id, answer: { kind: "decision", allow: true } };
  const first = await c.command("key", "one", accept);
  assert.equal(first.kind, "accepted");
  assert.deepEqual(await c.command("key", "one", accept), first);
  assert.equal((await c.command("later", "one", accept)).kind, "rejected");
  await c.wait("turnEnded");
  assert.equal(await c.thread.reviewOperation(id), undefined);
  assert.equal(readFileSync(join(repo, "result"), "utf8"), "unique-marker\n");
});

test("search, patches and shell output support continuation beyond the pilot cutoffs", linux, async (t) => {
  const { repo, run, propose } = await setup(t);
  const path = "large";
  writeFileSync(join(repo, path), "prefix\n".repeat(610000) + "tail-marker");
  assert.match((await run("weave_search", { path, query: "tail-marker" })).text!, /610001/);
  assert.equal((await run("weave_patch", { path, oldText: "tail-marker", text: "done" })).state, "succeeded");
  const shell = await propose("weave_shell", { command: "printf '%070000d' 123" });
  shell.op.key = "7";
  shell.op.callId = "7";
  assert.match((await shell.start())!.text!, /outputId 7 page 1/);
  const last = await run("weave_read", { path: ".", outputId: "7", page: 2 });
  assert.match(last.text!, /123$/);
  assert.equal((await run("weave_read", { path: ".", outputId: "8", page: 0 })).state, "failed");
});

test("search pages include late matches without exposing prefixes of binary files", linux, async (t) => {
  const { repo, run } = await setup(t);
  writeFileSync(join(repo, "binary"), "needle-private\n\0");
  writeFileSync(join(repo, "lines"), ("needle" + "a".repeat(64) + "\n").repeat(600) + "needle-last");
  const first = (await run("weave_search", { query: "needle" })).text!;
  assert.doesNotMatch(first, /needle-private/);
  const offset = Number(first.match(/continue with offset (\d+)/)?.[1]);
  assert.ok(offset > 0);
  assert.match((await run("weave_search", { query: "needle", offset })).text!, /needle-last/);
  writeFileSync(join(repo, "emoji"), "a".repeat(32767) + "🌱");
  const head = (await run("weave_read", { path: "emoji" })).text!;
  assert.match(head, /continue at byte 32767/);
  assert.match((await run("weave_read", { path: "emoji", offset: 32767 })).text!, /🌱/);
});
