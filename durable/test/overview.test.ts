import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./native-client.ts";
import { platformStore } from "../platform/store.ts";
import { until } from "./platform.ts";

function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "overview-"));
  const store = platformStore(path, () => false);
  t.after(() => {
    store.close();
    rmSync(path, { recursive: true, force: true });
  });
  const dir = store.directory;
  function page(before: number | null = null) {
    const reply = dir.handle({ kind: "overview", before });
    assert.equal(reply.kind, "overview");
    return reply;
  }
  return { store, dir, page };
}

test("the owner pages reservations without opening Threads or returning standing instructions", (t) => {
  const { dir, page } = fixture(t);
  assert.deepEqual(page().threads, []);
  const ids = Array.from({ length: 68 }, (_, i) => dir.create("reserve-" + i));
  const bot = dir.handle({ kind: "createBot", key: "bot", name: "Scout", instructions: "secret" });
  assert.equal(bot.kind, "bot");
  const first = page();
  assert.equal(first.threads.length, 64);
  assert.ok(first.before);
  assert.equal(first.threads[0].bot, "Scout");
  assert.ok(!JSON.stringify(first).includes("secret"));
  dir.create("during-search");
  const second = page(first.before);
  assert.equal(second.before, null);
  assert.deepEqual(
    [...first.threads, ...second.threads].map((r) => r.threadId),
    [bot.bot.threadId, ...ids.reverse()],
  );
  for (const value of [0, -1, 2.5, Number.NaN]) assert.throws(() => page(value));
  assert.throws(() => dir.handle({ kind: "overview", before: null, role: "agent" } as never));
});

test("only Pi's first committed title and exact pending decision survive reindexing", async (t) => {
  const { store, dir, page } = fixture(t);
  const id = dir.create("personal");
  const row = () => page().threads[0];
  let lost = true;
  const c = await open(t, undefined, undefined, undefined, {
    report(head, summary) {
      if (lost && summary.decision) throw Error("directory offline");
      dir.report(id, head, summary);
    },
  });
  const prefix = "ask " + "🌀".repeat(96);
  assert.equal((await c.submit("first", prefix + " hidden details")).kind, "accepted");
  const q = await c.wait("question");
  await c.submit("later", "private follow-up");
  assert.equal(row().decision, null);
  lost = false;
  await c.thread.wake();
  assert.equal(row().title, prefix);
  assert.equal(row().activity, "waiting");
  assert.deepEqual(row().decision, {
    generation: c.latest("state").head.generation,
    kind: "question",
    requestId: q.requestId,
  });
  assert.doesNotMatch(JSON.stringify(row()), /hidden|follow-up|queued|partial/);
  const before = row();
  await c.restart();
  assert.deepEqual(row(), before);
  store.sql("DELETE FROM thread_overview");
  assert.equal(row().decision, null);
  await c.restart();
  assert.deepEqual(row().decision, before.decision);
  assert.equal(row().title, before.title);
  await c.command("answer", "first", {
    kind: "answer",
    requestId: q.requestId,
    answer: { kind: "text", text: "yes" },
  });
  await c.wait("turnEnded", 2);
  await until(async () => row().activity === "idle");
  assert.equal(row().decision, null);
  assert.equal(row().title, prefix);
  await c.thread.closeThread();
  assert.equal(row().activity, "closed");
});

test("a named Thread exposes the Bot name and approval locator, never a command preview", async (t) => {
  const { dir, page } = fixture(t);
  const bot = dir.handle({ kind: "createBot", key: "bot", name: "Scout", instructions: "" });
  assert.equal(bot.kind, "bot");
  const c = await open(t, undefined, undefined, "", {
    report: (head, summary) => dir.report(bot.bot.threadId, head, summary),
  });
  await c.thread.setHome("a");
  await c.submit("build", "run private-build");
  const proposal = await c.wait("toolProposed");
  const read = () => page().threads[0];
  await until(async () => read().activity === "waiting");
  assert.equal(read().bot, "Scout");
  assert.equal(read().title, null);
  assert.equal(read().decision?.kind, "approval");
  assert.equal(read().decision?.requestId, proposal.approvalId);
  assert.doesNotMatch(JSON.stringify(read()), /private-build/);
  await c.command("stop", "build", { kind: "cancel" });
  await until(async () => read().decision === null);
});
