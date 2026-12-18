// Native triggers use the same ordinary Pi command, admission receipt and
// turnEnded entry as a live client. Persist intent and the original cursor
// before delivery. Only an unacknowledged command may be retried.
import { Cron } from "croner";
import { z } from "zod";
import type { Cursor, Frame, TurnOutcome } from "../../protocol/thread/v2.ts";
import type { Atomic, Sql } from "../native/types.ts";
import { random } from "./devices.ts";
import { Refusal } from "./transport.ts";

const label = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}]+$/u);
const target = { thread: label.optional(), bot: label.optional() };
const add = z.strictObject({
  ...target,
  name: label,
  prompt: z.array(z.strictObject({ type: z.literal("text"), text: z.string() })).min(1),
  cron: label.optional(),
  at: z.int().positive().optional(),
  zone: label.default("UTC"),
  missed: z.enum(["latest", "skip"]).default("latest"),
  overlap: z.literal("skip").default("skip"),
});
const event = z.strictObject({ ...target, key: label, prompt: z.string() });
const by = z.strictObject({ schedule: label });
const occurrences = z.strictObject({
  schedule: label.optional(),
  limit: z.int().positive().max(256).default(25),
});
const list = z.strictObject({ bot: label.optional() });
const refuse = (reason: string): never => {
  throw new Refusal(-32602, reason);
};

type Occurrence = {
  id: string;
  scheduleId: string;
  threadId: string;
  turnId: string;
  scheduledAt: number;
  recordedAt: number;
  manual: boolean;
  late: boolean;
  state: "skipped" | "waiting" | "started" | "finished" | "failed";
  endedAt?: number;
  why?: string;
  outcome?: "ended" | "failed" | "cancelled" | "interrupted";
};
type Schedule = Omit<z.infer<typeof add>, "prompt" | "thread" | "cron"> & {
  id: string;
  createdAt: number;
  prompt: string;
  thread: string;
  cron: string;
  nextAt?: number;
  paused?: string;
  failures: number;
};
export type Job = { id: string; thread: string; prompt: string; head?: Cursor; accepted: boolean };
export type Progress = { accepted: boolean; outcome?: TurnOutcome };
export type Sender = (job: Required<Job>) => Promise<Progress>;

function plan(cron: string, zone: string) {
  if (
    !/^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$/i.test(cron) &&
    cron.split(/\s+/).length !== 5
  )
    return refuse("Expected a five-field cron expression");
  // No callback or timer. The Dispatcher owns the alarm and missed-run policy.
  const clock = new Cron(cron, { timezone: zone, paused: true });
  if (clock.getPattern()?.split(/\s+/).length !== 5 && !cron.startsWith("@"))
    refuse("Expected a five-field cron expression");
  return clock;
}

function display(zone: string, at: number) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(at));
}
function times(s: Schedule, now: number) {
  if (s.at) return s.at > now ? s.at : undefined;
  return plan(s.cron, s.zone).nextRun(new Date(now))?.getTime();
}

export function schedules(sql: Sql, atomic: Atomic, position: (id: string) => Promise<Cursor>, send: Sender) {
  sql(
    "CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, value TEXT, due INTEGER)",
  );
  sql(`CREATE TABLE IF NOT EXISTS occurrences(
    id TEXT PRIMARY KEY, schedule TEXT, target TEXT, value TEXT, prompt TEXT,
    due INTEGER, head TEXT, accepted INTEGER DEFAULT 0, event TEXT UNIQUE)`);
  sql("CREATE INDEX IF NOT EXISTS due_runs ON occurrences(due) WHERE due IS NOT NULL");
  sql("CREATE INDEX IF NOT EXISTS schedule_runs ON occurrences(schedule)");
  const get = (name: string) => {
    const [row] = sql(
      "SELECT value FROM schedules WHERE id=? OR name=? ORDER BY id=? DESC LIMIT 1",
      name,
      name,
      name,
    );
    if (!row) return refuse("Unknown schedule");
    return JSON.parse(String(row.value)) as Schedule;
  };
  function targetId({ thread, bot }: { thread?: string; bot?: string }) {
    if (!!thread === !!bot) return refuse("Choose a Thread or Bot");
    const [row] = bot
      ? sql("SELECT thread_id AS id FROM named_threads WHERE thread_id=? OR name=?", bot, bot)
      : sql("SELECT id FROM threads WHERE id=? AND generation NOT LIKE 'app/%'", thread!);
    if (!row) return refuse("Unknown Thread or Bot");
    return String(row.id);
  }
  function save(s: Schedule) {
    sql(
      `INSERT INTO schedules VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        value=excluded.value, due=excluded.due`,
      s.id,
      s.name,
      JSON.stringify(s),
      s.paused ? null : (s.nextAt ?? null),
    );
  }
  function history(schedule: string | undefined, limit: number) {
    const rows = schedule
      ? sql("SELECT value FROM occurrences WHERE schedule=? ORDER BY rowid DESC LIMIT ?", schedule, limit)
      : sql("SELECT value FROM occurrences WHERE schedule<>'' ORDER BY rowid DESC LIMIT ?", limit);
    return rows.map((row) => JSON.parse(String(row.value)) as Occurrence);
  }
  function show(s: Schedule) {
    return { ...s, next: s.nextAt ? display(s.zone, s.nextAt) : undefined, last: history(s.id, 1)[0] };
  }
  function check(prompt: string) {
    if (!prompt.trim() || new TextEncoder().encode(prompt).length > 65_536) refuse("Invalid trigger prompt");
    return prompt;
  }
  function queue(
    scheduleId: string,
    threadId: string,
    text: string,
    at: number,
    now: number,
    options: { manual?: boolean; why?: string; key?: string } = {},
  ) {
    const id = "run-" + random(15);
    const { key, why, manual = false } = options;
    const value: Occurrence = {
      id,
      scheduleId,
      threadId,
      turnId: id,
      recordedAt: now,
      scheduledAt: at,
      manual,
      late: now - at > 60_000,
      state: why ? "skipped" : "waiting",
      ...(why ? { why, endedAt: now } : {}),
    };
    sql(
      "INSERT INTO occurrences(id,schedule,target,value,prompt,due,event) VALUES(?,?,?,?,?,?,?)",
      id,
      scheduleId,
      threadId,
      JSON.stringify(value),
      text,
      why ? null : now,
      key ?? null,
    );
    return value;
  }
  function fire(s: Schedule, at: number, now: number, manual: boolean) {
    const late = now - at > 60_000;
    const busy = sql("SELECT 1 FROM occurrences WHERE schedule=? AND due IS NOT NULL LIMIT 1", s.id).length;
    const why = busy
      ? "Previous occurrence still active"
      : late && s.missed === "skip"
        ? "Missed while offline"
        : undefined;
    const prompt = late ? `Late schedule ${s.name}, due ${display(s.zone, at)}.\n${s.prompt}` : s.prompt;
    return queue(s.id, s.thread, prompt, at, now, { why, manual });
  }
  function request(method: string, params: unknown, now = Date.now()) {
    if (method === "schedules/list") {
      const { bot } = list.parse(params);
      const id = bot ? targetId({ bot }) : undefined;
      const rows: Schedule[] = sql("SELECT value FROM schedules ORDER BY rowid").map((r) =>
        JSON.parse(String(r.value)),
      );
      return { schedules: rows.filter((s) => !id || s.thread === id).map(show) };
    }
    if (method === "occurrences/list") {
      const { schedule, limit } = occurrences.parse(params);
      return { occurrences: history(schedule ? get(schedule).id : undefined, limit) };
    }
    if (method === "schedules/add") {
      const parsed = add.parse(params);
      const { at, cron, zone, name } = parsed;
      if (!!at === !!cron || (at && at <= now)) return refuse("Choose one future time or cron expression");
      display(zone, now);
      if (Number(sql("SELECT COUNT(*) AS n FROM schedules")[0].n) >= 128) refuse("Schedule limit reached");
      if (sql("SELECT 1 FROM schedules WHERE name=?", name).length) refuse("Schedule name already in use");
      const s: Schedule = {
        ...parsed,
        id: "s-" + random(12),
        thread: targetId(parsed),
        createdAt: now,
        failures: 0,
        prompt: check(parsed.prompt.map((p) => p.text).join("\n")),
        cron: cron ?? "",
      };
      s.nextAt = times(s, now);
      if (!s.nextAt) return refuse("Schedule has no future occurrence");
      save(s);
      return { schedule: show(s) };
    }
    const s = get(by.parse(params).schedule);
    switch (method) {
      case "schedules/pause":
        s.paused = "Paused";
        delete s.nextAt;
        break;
      case "schedules/resume":
        if (s.paused) {
          delete s.paused;
          s.failures = 0;
          s.nextAt = times(s, now);
        }
        break;
      case "schedules/remove":
        sql("DELETE FROM occurrences WHERE schedule=?", s.id);
        sql("DELETE FROM schedules WHERE id=?", s.id);
        return {};
      case "schedules/run":
        return { occurrence: fire(s, now, now, true) };
      default:
        throw new Refusal(-32601, "Method not found");
    }
    save(s);
    return { schedule: show(s) };
  }

  function due(now: number) {
    for (const row of sql("SELECT value FROM schedules WHERE due<=? ORDER BY due LIMIT 8", now)) {
      const s = JSON.parse(String(row.value)) as Schedule;
      const first = s.nextAt!;
      let latest = first;
      if (!s.at && now - first >= 60_000) {
        const clock = plan(s.cron, s.zone);
        latest = clock.previousRuns(1, new Date(now + 1))[0]?.getTime() ?? first;
        latest = Math.max(first, latest);
      }
      if (latest !== first) queue(s.id, s.thread, "", first, now, { why: "Earlier occurrences missed" });
      if (now - latest > 7 * 86_400_000)
        queue(s.id, s.thread, "", latest, now, { why: "Older than seven days" });
      else fire(s, latest, now, false);
      s.nextAt = times(s, now);
      save(s);
    }
  }
  function finish(id: string, result: Progress, now: number) {
    const [record] = sql("SELECT schedule,value FROM occurrences WHERE id=? AND due IS NOT NULL", id);
    if (!record) return;
    const item = JSON.parse(String(record.value)) as Occurrence;
    const { outcome } = result;
    if (!outcome) {
      item.state = "started";
      sql(
        "UPDATE occurrences SET value=?,accepted=1,due=? WHERE id=?",
        JSON.stringify(item),
        now + 300_000,
        id,
      );
      return;
    }
    item.state = result.accepted ? "finished" : "failed";
    item.endedAt = now;
    item.outcome = outcome.kind === "completed" ? "ended" : outcome.kind;
    if (outcome.kind === "failed") item.why = "Scheduled turn failed";
    sql(
      "UPDATE occurrences SET value=?,due=NULL,accepted=? WHERE id=?",
      JSON.stringify(item),
      +result.accepted,
      id,
    );
    if (!record.schedule) return;
    const s = get(String(record.schedule));
    s.failures = item.outcome === "failed" || item.outcome === "interrupted" ? s.failures + 1 : 0;
    if (s.failures >= 3) {
      s.paused = "Three consecutive failures";
      delete s.nextAt;
    }
    save(s);
  }
  function deadline() {
    const first = sql("SELECT MIN(due) AS n FROM schedules WHERE due IS NOT NULL")[0].n;
    const second = sql("SELECT MIN(due) AS n FROM occurrences WHERE due IS NOT NULL")[0].n;
    return Math.min(Number(first ?? Infinity), Number(second ?? Infinity));
  }
  async function wake(now = Date.now()) {
    atomic(() => due(now));
    for (const { id, prompt, target, head, accepted } of sql(
      "SELECT * FROM occurrences WHERE due<=? ORDER BY rowid LIMIT 4",
      now,
    )) {
      const job = { id: String(id), thread: String(target), prompt: String(prompt), accepted: !!accepted };
      try {
        const cursor = head ? (JSON.parse(String(head)) as Cursor) : await position(job.thread);
        if (!sql("SELECT 1 FROM occurrences WHERE id=? AND due IS NOT NULL", job.id).length) continue;
        sql("UPDATE occurrences SET head=? WHERE id=?", JSON.stringify(cursor), job.id);
        const result = await send({ ...job, head: cursor });
        atomic(() => finish(job.id, result, now));
      } catch {
        // A lost response can mean Pi already accepted the submission.
        sql("UPDATE occurrences SET due=? WHERE id=? AND due IS NOT NULL", now + 5_000, job.id);
      }
    }
  }
  function observe(thread: string, frames: Frame[]) {
    for (const { body } of frames) {
      if (body.kind !== "entry" || body.item.kind !== "turnEnded") continue;
      const { turnId, outcome } = body.item;
      if (!turnId.startsWith("run-")) continue;
      if (sql("SELECT 1 FROM occurrences WHERE id=? AND target=? AND due IS NOT NULL", turnId, thread).length)
        atomic(() => finish(turnId, { accepted: true, outcome }, Date.now()));
    }
  }
  return {
    request: (method: string, params: unknown) => atomic(() => request(method, params)),
    deadline,
    observe,
    wake,
    trigger: (payload: unknown) =>
      atomic(() => {
        const parsed = event.parse(payload);
        const { key, prompt } = parsed;
        const thread = targetId(parsed);
        const [prior] = sql("SELECT id,target,prompt FROM occurrences WHERE event=?", key);
        if (prior) {
          if (prior.target !== thread || prior.prompt !== prompt) refuse("Conflicting event");
          return { id: prior.id };
        }
        const now = Date.now();
        return { id: queue("", thread, check(prompt), now, now, { key }).id };
      }),
  };
}
