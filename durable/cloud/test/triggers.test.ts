import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { stage } from "./runtime.ts";
import { pair } from "./client.ts";
import { schedules, type Job } from "../schedules.ts";

const prompt = [{ type: "text", text: "ask Ready?" }];
type Run = { id: string; state: string; turnId: string; outcome?: string };
type Scheduled = { id: string; thread: string; nextAt?: number; paused?: string };
type List = { schedules: Scheduled[] };
const options = { timeout: 20_000 };

test(
  "a one-off reaches a Bot with all viewers gone, survives a restart and takes an answer on the other device",
  options,
  async (t) => {
    const p = await stage(t);
    const mac = await pair(p);
    const tablet = await pair(p);
    const created = await mac.catalog({
      kind: "createBot",
      name: "Scout",
      instructions: "Private.",
      key: "bot",
    });
    assert.equal(created.kind, "bot");
    const thread = created.bot.threadId;
    const api = await mac.connect();
    const fields = { name: "Standup", zone: "Africa/Johannesburg", prompt, bot: "scout" };
    const { schedule } = await api.request<{ schedule: Scheduled }>("schedules/add", {
      ...fields,
      at: Date.now() + 650,
    });
    assert.equal(schedule.thread, thread);
    const by = { schedule: schedule.id };
    assert.deepEqual((await api.request<List>("schedules/list", { bot: "Scout" })).schedules, [schedule]);
    await assert.rejects(
      api.request("schedules/add", { ...fields, name: "Bad target", cron: "@hourly", thread }),
      /Thread or Bot/,
    );
    api.close();
    await p.restart();
    const other = await tablet.connect();
    async function runs() {
      return (await other.request<{ occurrences: Run[] }>("occurrences/list", by)).occurrences;
    }
    await t.waitFor(async () => assert.equal((await runs())[0]?.state, "started"), {
      interval: 25,
      timeout: 5000,
    });
    const [run] = await runs();
    const tab = await tablet.thread(thread);
    const pending = tab.initial.pending ? tab.initial : await tab.until("state", (s) => !!s.pending);
    assert.equal(pending.active, run.turnId);
    await other.request("schedules/run", by);
    assert.equal((await runs())[0].state, "skipped");
    tab.send({
      kind: "command",
      generation: tab.generation,
      key: "response",
      turnId: pending.active!,
      action: { kind: "answer", requestId: pending.pending!, answer: { kind: "text", text: "yes" } },
    });
    await tab.until("entry", (e) => e.item.kind === "turnEnded");
    await t.waitFor(async () => assert.equal((await runs()).at(-1)?.outcome, "ended"));
    assert.doesNotMatch(JSON.stringify(tab.log), /Private\./);
    const replay = await mac.thread(thread);
    assert.equal(replay.log.filter((b) => b.kind === "entry" && b.item.kind === "input").length, 1);
    assert.equal(replay.initial.pending, null);
    assert.equal((await other.request<List>("schedules/list")).schedules[0].nextAt, undefined);
    await other.request("schedules/remove", by);
    assert.deepEqual(await other.request("schedules/list"), { schedules: [] });
    replay.close();
    tab.close();
    other.close();
  },
);

test("calendar, pause, resume, target checks and deduplicated operator events", options, async (t) => {
  const p = await stage(t);
  const device = await pair(p);
  const thread = await device.create();
  const api = await device.connect();
  const fields = { thread, name: "Daily", cron: "15 7 * * 1-5", zone: "Africa/Johannesburg", prompt };
  await assert.rejects(api.request("schedules/add", { ...fields, host: "machine" }));
  await assert.rejects(api.request("schedules/add", { ...fields, cron: "* * * * * *" }));
  await assert.rejects(api.request("schedules/add", { ...fields, zone: "Not/Here" }));
  await assert.rejects(api.request("schedules/add", { ...fields, overlap: "allow" }));
  await assert.rejects(api.request("schedules/add", { ...fields, thread: "unreserved" }));
  const { schedule } = await api.request<{ schedule: Scheduled }>("schedules/add", fields);
  const next = new Date(schedule.nextAt!);
  assert.equal(next.getUTCHours(), 5);
  assert.equal(next.getUTCMinutes(), 15);
  const by = { schedule: "Daily" };
  await api.request("schedules/pause", by);
  assert.equal((await api.request<List>("schedules/list")).schedules[0].nextAt, undefined);
  await api.request("schedules/resume", by);
  assert.equal((await api.request<List>("schedules/list")).schedules[0].nextAt, schedule.nextAt);
  await api.request("schedules/remove", by);
  const event = { thread, key: "source/42", prompt: "Event 42" };
  await assert.rejects(api.request("triggers/deliver", event));
  const result = await p.operator("triggers/deliver", event);
  assert.deepEqual(await p.operator("triggers/deliver", event), result);
  await assert.rejects(p.operator("triggers/deliver", { ...event, prompt: "Conflict" }));
  const attached = await device.thread(thread);
  if (!attached.log.some((v) => v.kind === "entry" && v.item.kind === "turnEnded"))
    await attached.until("entry", (v) => v.item.kind === "turnEnded");
  attached.close();
  api.close();
  await p.restart();
  assert.deepEqual(await p.operator("triggers/deliver", event), result);
  const restored = await device.thread(thread);
  assert.equal(restored.log.filter((v) => v.kind === "entry" && v.item.kind === "input").length, 1);
  restored.close();
});

test("lost admission reply retries only the same key, target and cursor. Missed runs coalesce.", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE threads(id TEXT, generation TEXT); INSERT INTO threads VALUES('thread','')");
  const now = Date.UTC(2026, 11, 18, 4);
  t.mock.timers.enable({ apis: ["Date"], now });
  let lookups = 0;
  const attempts: Job[] = [];
  const open = () =>
    schedules(
      (q, ...args) => db.prepare(q).all(...args),
      (f) => f(),
      async () => ({ entryId: ++lookups, generation: "start" }),
      async (job) => {
        attempts.push(job);
        if (attempts.length === 1) throw Error("Lost reply");
        return { accepted: true, outcome: { kind: "completed" } };
      },
    );
  const clock = open();
  const fields = { thread: "thread", prompt, name: "Hourly", cron: "@hourly" };
  clock.request("schedules/add", fields);
  clock.request("schedules/add", { ...fields, name: "Skip", missed: "skip" });
  assert.equal(clock.deadline(), now + 3600_000);
  const delayed = now + 5 * 3600_000 + 120_000;
  t.mock.timers.setTime(delayed);
  await clock.wake(delayed);
  assert.equal(attempts.length, 1);
  const restored = open();
  assert.equal(restored.deadline(), delayed + 5_000);
  await restored.wake(delayed + 5_000);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(lookups, 1);
  assert.match(attempts[1].prompt, /Late schedule/);
  const result = restored.request("occurrences/list", {}) as { occurrences: Run[] };
  assert.equal(result.occurrences.filter((o) => o.state === "skipped").length, 3);
  assert.equal(result.occurrences.filter((o) => o.outcome === "ended").length, 1);
});

test(
  "lost Worker RPC response resumes an approved child creation behind the original question",
  options,
  async (t) => {
    const p = await stage(t);
    const [desktop, tablet] = await Promise.all([pair(p), pair(p)]);
    const thread = await desktop.create();
    const api = await desktop.connect();
    const { schedule } = await api.request<{ schedule: Scheduled }>("schedules/add", {
      thread,
      name: "Recovery",
      cron: "@daily",
      prompt: [{ type: "text", text: "ask Lost reply?" }],
    });
    const { occurrence } = await api.request<{ occurrence: Run }>("schedules/run", { schedule: schedule.id });
    const client = await desktop.thread(thread);
    const question = client.initial.pending
      ? client.initial
      : await client.until("state", (s) => !!s.pending);
    assert.equal(question.active, occurrence.turnId);
    await client.submit("child", 'api {"method":"thread.create","args":{"key":"one"}}');
    await client.until("state", (s) => s.queued.some((q) => q.turnId === "child"));
    client.close();
    api.close();
    await p.restart();
    const status = await tablet.connect();
    await t.waitFor(
      async () => {
        const { occurrences } = await status.request<{ occurrences: Run[] }>("occurrences/list", {
          schedule: schedule.id,
        });
        assert.equal(occurrences[0]?.state, "started");
      },
      { interval: 100, timeout: 9000 },
    );
    const second = await tablet.thread(thread);
    assert.equal(second.initial.pending, question.pending);
    assert.equal(second.initial.queued.length, 1);
    second.send({
      kind: "command",
      key: "answer",
      generation: second.generation,
      turnId: question.active!,
      action: { kind: "answer", requestId: question.pending!, answer: { kind: "text", text: "yes" } },
    });
    const approve = await second.until("state", (s) => !!s.pending && s.active === "child");
    const original = await desktop.thread(thread);
    assert.equal(original.initial.pending, approve.pending);
    original.send({
      kind: "command",
      generation: original.generation,
      turnId: "child",
      key: "approve",
      action: { kind: "answer", requestId: approve.pending!, answer: { kind: "decision", allow: true } },
    });
    await second.until("entry", (e) => e.item.kind === "turnEnded" && e.item.turnId === "child");
    assert.equal(second.log.filter((e) => e.kind === "entry" && e.item.kind === "input").length, 2);
    const listed = await desktop.catalog({ kind: "list" });
    assert.equal(listed.kind, "list");
    assert.equal(listed.threadIds.length, 2);
    const child = await tablet.thread(listed.threadIds.find((id) => id !== thread)!);
    assert.equal(child.initial.active, null);
    for (const s of [child, second, original, status]) s.close();
  },
);
