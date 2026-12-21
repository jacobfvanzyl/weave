import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { projects } from "../cloud/projects.ts";
import { sha } from "../cloud/replica/store.ts";
import { verifyLease, type UploadAck } from "../cloud/upload-lease.ts";
import { worktrees, type WorktreeResult } from "../cloud/worktree.ts";
import type { Sql } from "../native/types.ts";

const minute = 60_000;
const who = { id: "test-link", version: 1 };
const origin = "https://example.invalid";
const proof = "1".repeat(64) + "." + "2".repeat(64);
const base = { revision: 1, revisionId: "a".repeat(64) };
const secret = Buffer.alloc(32, 44).toString("base64url");

async function setup(t: TestContext, run: boolean) {
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql: Sql = (q, ...v) => db.prepare(q).all(...v);
  const control = {
    revoked: false,
    onStage: () => {},
    deadline: async (): Promise<number | null> => Date.now() + 60 * minute,
    fence: async (_project: string, _owner: string, _through: number) => {},
    result: { kind: "refused", message: "offline" } as WorktreeResult,
  };
  const request = sha((run ? "run " : "") + origin + " " + proof);
  const api = () =>
    worktrees(
      sql,
      projects(sql, (f) => f()),
      {
        allowed: async (p) =>
          !control.revoked && p.expiresAt > Date.now() && p.id === who.id && p.version === 1,
        upload: { secret, deadline: () => control.deadline(), fence: (...args) => control.fence(...args) },
        initialize: async () => {},
        store: () => ({
          current: async () => base,
          manifest: async () => ({ files: [], next: null }),
          readFiles: async () => [],
          browsePage: async () => ({}),
          stagePart: async () => ({ part: sha("part") }),
          stagePack: async () => ({ pack: sha("pack") }),
          stage: async (page) => {
            control.onStage();
            return { token: sha(JSON.stringify(page)) };
          },
          proof: async () => null,
          commit: async () => ({ kind: "conflict" }),
        }),
        command: async () => control.result,
      },
    );
  const post = (body: object) => {
    const data = JSON.stringify(body);
    return api().handle(
      new Request(origin + "/mcp/worktree", {
        method: "POST",
        body: data,
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(data)),
          authorization: (run ? "WeaveRun " : "WeaveWorktree ") + proof,
        },
      }),
    );
  };
  const spec = run ? { request, computer: "builder", command: "private script" } : { request };
  await api().authorize(who, spec);
  const open = () => post({ kind: "open", project: null });
  const { project } = ((await (await open()).json()) as { value: { project: string } }).value;
  const action = (request: object) => post({ project, request });
  const page = {
    kind: "stage",
    operation: "sync-" + request,
    previous: null,
    base,
    changes: [{ kind: "put", path: "private-name", executable: false, data: "eA==" }],
  };
  return { api, control, action, page, open, request, spec, project, post };
}

for (const run of [true, false]) {
  test(
    (run ? "run" : "publish") + " renews on actual work across restarts, never on observation or replay",
    async (t) => {
      const { api, action, page, open, control, request } = await setup(t, run);
      const view = () => api().status(who, request);
      const expiry = Number((await view()).expiresAt);
      t.mock.timers.tick(15 * minute - 1);
      control.onStage = () => t.mock.timers.tick(25_000);
      assert.equal((await action(page)).status, 200);
      const after = await view();
      assert.ok(Number(after.expiresAt) >= Date.now() + 14 * minute);
      assert.ok(Date.now() > expiry);
      assert.equal(after.phase, "upload");
      assert.doesNotMatch(JSON.stringify(after), /private-name|private script|xA==|1111111111/);
      t.mock.timers.tick(7 * minute);
      control.onStage = () => {};
      assert.equal((await action(page)).status, 200);
      assert.equal((await action({ kind: "head" })).status, 200);
      assert.equal((await open()).status, 200);
      assert.equal((await view()).expiresAt, after.expiresAt);
      t.mock.timers.setTime(Number(after.expiresAt));
      assert.equal((await action(page)).status, 403);
      assert.equal((await view()).expired, true);
    },
  );
}

test("a revoked transfer cannot finish its page or read progress through another connection", async (t) => {
  const { api, action, page, control, request } = await setup(t, true);
  await assert.rejects(api().status({ ...who, version: 2 }, request));
  await assert.rejects(api().status({ ...who, id: "other" }, request));
  control.onStage = () => (control.revoked = true);
  assert.equal((await action(page)).status, 403);
  await assert.rejects(api().status(who, request));
  control.revoked = false;
  assert.equal((await api().status(who, request)).phase, "preparing");
});

test("reports and malformed or reordered pages do not keep an idle helper alive", async (t) => {
  const { api, post, project, request, action } = await setup(t, true);
  const status = () => api().status(who, request);
  const initial = await status();
  const progress = {
    phase: "upload",
    completedFiles: 2,
    completedBytes: 8,
    totalFiles: 8,
    totalBytes: 32,
    resumedFiles: 1,
    resumedBytes: 4,
    bytesPerSecond: 4,
    etaSeconds: 6,
  };
  const report = { project, request: { kind: "report" }, progress };
  t.mock.timers.tick(5 * minute);
  assert.equal((await post(report)).status, 200);
  assert.deepEqual((await status()).transfer, progress);
  assert.equal((await post({ ...report, progress: { ...progress, path: "secret" } })).status, 400);
  assert.equal((await post({ ...report, progress: { ...progress, resumedBytes: 12 } })).status, 400);
  assert.equal((await status()).expiresAt, initial.expiresAt);
  assert.equal((await action({ kind: "manifest", base, cursor: null })).status, 200);
  const renewed = await status();
  assert.ok(renewed.expiresAt > initial.expiresAt);
  t.mock.timers.tick(5 * minute);
  assert.equal(
    (await action({ cursor: null, base: { revisionId: base.revisionId, revision: 1 }, kind: "manifest" }))
      .status,
    200,
  );
  assert.equal((await status()).expiresAt, renewed.expiresAt);
  t.mock.timers.tick(10 * minute);
  assert.equal((await post(report)).status, 403);
});

test("only an active accepted command extends observation, never a repeat of an exit", async (t) => {
  const { api, action, control, project, request } = await setup(t, true);
  const status = () => api().status(who, request);
  const info = {
    id: "command",
    name: "private name",
    computer: "builder",
    tree: project,
    revision: 1,
    published: null,
    pty: false,
    state: "starting" as const,
    exitCode: null,
    createdAt: 1,
    startedAt: null,
    deadline: null,
    controller: null,
    epoch: 1,
    detail: "secret",
  };
  const copy = {
    phase: "install" as const,
    completedFiles: 8,
    totalFiles: 12,
    completedBytes: 999,
    totalBytes: null,
    resumedFiles: 0,
    resumedBytes: 0,
    bytesPerSecond: 100,
    etaSeconds: 5,
  };
  const result = { kind: "execution" as const, info, output: [], next: 0, gap: false, screen: null };
  control.result = { ...result, copy };
  const command = { kind: "command", base, observe: false };
  t.mock.timers.tick(14 * minute);
  assert.equal((await action(command)).status, 200);
  assert.deepEqual((await status()).transfer, copy);
  control.result = { ...result, info: { ...info, state: "running" } };
  const check = { ...command, observe: true };
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(14 * minute);
    assert.equal((await action(check)).status, 200);
    assert.equal((await status()).expiresAt, Date.now() + 15 * minute);
  }
  control.result = { ...result, info: { ...info, state: "failed", published: 2, exitCode: 7 } };
  assert.equal((await action(check)).status, 200);
  const finished = await status();
  assert.equal(finished.phase, "reconcile");
  assert.doesNotMatch(JSON.stringify(finished), /private name|secret|script/);
  t.mock.timers.tick(14 * minute);
  assert.equal((await action(check)).status, 200);
  assert.equal((await status()).expiresAt, finished.expiresAt);
  t.mock.timers.tick(minute);
  assert.equal((await action(check)).status, 403);
});

function direct(ticket: string, run = true, value = proof, url = origin) {
  return verifyLease(
    new Request(url + "/mcp/worktree", {
      headers: { "Weave-Upload": ticket, Authorization: (run ? "WeaveRun " : "WeaveWorktree ") + value },
    }),
    secret,
  );
}

test("only an authenticated storage receipt extends a signed upload, including after restart", async (t) => {
  const { api, action, page, project, request } = await setup(t, true);
  const original = (await api().status(who, request)).expiresAt;
  t.mock.timers.tick(30_000);
  const result = await action({ kind: "lease", operation: page.operation, base });
  assert.equal(result.status, 200);
  const {
    value: { ticket },
  } = (await result.json()) as { value: { ticket: string } };
  const lease = direct(ticket);
  assert.ok(lease);
  assert.equal(lease.project, project);
  assert.equal(lease.expires, Date.now() + 120_000);
  assert.equal(lease.request, request);
  assert.equal(direct(ticket, false), null);
  assert.equal(direct(ticket, true, proof.replace(/^1/, "2")), null);
  assert.equal(direct(ticket, true, proof, "https://other.invalid"), null);
  assert.equal(direct(ticket.slice(0, -1) + (ticket.endsWith("1") ? "2" : "1")), null);
  assert.equal((await api().status(who, request)).expiresAt, original);
  const ack: UploadAck = { lease, kind: "pack", value: { pack: sha("a") } };
  assert.ok(api().acknowledge(ack));
  const fresh = await api().status(who, request);
  assert.equal(fresh.expiresAt, original + 30_000);
  t.mock.timers.tick(120_001);
  assert.equal(direct(ticket), null);
  assert.ok(api().acknowledge(ack));
  assert.equal((await api().status(who, request)).expiresAt, fresh.expiresAt);
  t.mock.timers.tick(90_000);
  assert.equal(api().acknowledge(ack), false);
});

test("a slow direct receipt renews the deadline without overwriting newer progress", async (t) => {
  const { api, request, action, page } = await setup(t, true);
  const response = await action({ kind: "lease", base, operation: page.operation });
  const {
    value: { ticket },
  } = (await response.json()) as { value: { ticket: string } };
  const lease = direct(ticket);
  assert.ok(lease);
  const progress = {
    phase: "upload" as const,
    completedFiles: 6,
    completedBytes: 24,
    totalFiles: 11,
    totalBytes: 44,
    resumedFiles: 0,
    resumedBytes: 0,
    bytesPerSecond: 4,
    etaSeconds: 5,
  };
  assert.ok(api().acknowledge({ lease, kind: "pack", value: { pack: sha("B") }, progress }));
  const first = await api().status(who, request);
  t.mock.timers.tick(11_000);
  assert.ok(
    api().acknowledge({
      lease,
      kind: "pack",
      value: { pack: sha("A") },
      progress: { ...progress, completedFiles: 1, completedBytes: 4 },
    }),
  );
  const next = await api().status(who, request);
  assert.equal(next.expiresAt, first.expiresAt + 11_000);
  assert.deepEqual(next.transfer, progress);
});

test("a one-way lease clamps to the grant, request, admitted operation and exact revision", async (t) => {
  const { control, action, page } = await setup(t, false);
  control.deadline = async () => Date.now() + 50;
  const input = { kind: "lease", operation: page.operation, base };
  assert.equal((await action({ ...input, operation: "sync-" + "f".repeat(64) })).status, 403);
  assert.equal((await action({ ...input, base: { ...base, revision: 2 } })).status, 409);
  const r = await action(input);
  const {
    value: { ticket, validMs },
  } = (await r.json()) as { value: { ticket: string; validMs: number } };
  assert.equal(validMs, 50);
  assert.ok(direct(ticket, false));
  t.mock.timers.tick(50);
  assert.equal(direct(ticket, false), null);
});

test("unlink fences a concurrent lease and pending receipts even if a Tree is unreachable", async (t) => {
  const { api, action, page, control, project } = await setup(t, true);
  const input = { kind: "lease", operation: page.operation, base };
  const {
    value: { ticket },
  } = (await (await action(input)).json()) as { value: { ticket: string } };
  const lease = direct(ticket)!;
  let count = 0;
  control.fence = async (tree, id, through) => {
    assert.equal(id, who.id);
    assert.equal(tree, project);
    assert.ok(through > lease.expires);
    if (++count === 1) throw Error("Tree unavailable");
  };
  control.deadline = async () => {
    await assert.rejects(api().unlink!(who.id), /Tree unavailable/);
    return Date.now() + minute;
  };
  assert.equal((await action(input)).status, 403);
  assert.equal(api().acknowledge({ lease, kind: "pack", value: { pack: sha("a") } }), false);
  await api().unlink!(who.id);
  assert.equal(count, 2);
  assert.equal((await action(input)).status, 403);
});
