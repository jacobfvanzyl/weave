import type { Conversation, EntryId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Cursor, ThreadOverview } from "../../protocol/thread/v2.ts";
import type { Options, OverviewUpdate, Snapshot, Sql } from "./types.ts";
import { project } from "./protocol.ts";

// Only the Thread reads Pi. Find its first committed input once, including
// after recovery. Never use an unsubmitted draft, a queued turn, a tool
// argument or a model response as the title.
export function reporter(root: Conversation, report: NonNullable<Options["report"]>, privateTitle: boolean) {
  let title: string | null | undefined = privateTitle ? null : undefined;
  let scanned = 0;
  let sent: string | undefined;
  async function first(head: number) {
    if (title !== undefined || head <= scanned) return;
    let cursor;
    do {
      const page = await root.entries(
        { order: "ascending", minEntryId: (scanned + 1) as EntryId, maxEntryId: head as EntryId },
        16,
        cursor,
        context,
      );
      for (const entry of page.items) {
        if (entry.kind !== "weave.input") continue;
        const item = project(entry);
        if (item?.kind === "input") {
          title = Array.from(item.text.trim().replace(/\s+/gu, " ")).slice(0, 100).join("") || null;
          return;
        }
      }
      cursor = page.next;
    } while (cursor);
    scanned = head;
  }
  return async (state: Snapshot, question: boolean, tree?: string | null) => {
    const { head, closed, pending, active, queued } = state;
    await first(head.entryId);
    const decision: OverviewUpdate["decision"] =
      !closed && pending
        ? { generation: head.generation, requestId: pending, kind: question ? "question" : "approval" }
        : null;
    const activity = closed ? "closed" : decision ? "waiting" : active || queued.length ? "running" : "idle";
    // The head can stay fixed across cancellations and decisions. Conversely
    // partial token updates must not cause directory writes.
    const key = JSON.stringify([head, activity, decision]);
    if (key === sent) return;
    await report(head, { activity, decision, title: title ?? null }, tree);
    sent = key;
  };
}

// A disposable projection per reservation, never a replay source. Keep the
// original activity time on cold starts and retries after a lost reply.
export function overview(sql: Sql) {
  sql(`CREATE TABLE IF NOT EXISTS thread_overview(
    id TEXT PRIMARY KEY REFERENCES threads(id), generation TEXT, entry INTEGER,
    summary TEXT, updated INTEGER NOT NULL)`);
  function reserve(id: string) {
    sql("INSERT INTO thread_overview(id,updated) VALUES(?,?)", id, Date.now());
  }
  function report(id: string, head: Cursor, value: OverviewUpdate) {
    // A hot or reconnecting reporter may have scanned the original title
    // before promotion. Never put it back in the owner's index.
    if (value.title !== null && sql("SELECT 1 FROM named_threads WHERE thread_id=?", id).length)
      value = { ...value, title: null };
    sql(
      `INSERT INTO thread_overview(id,generation,entry,summary,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET generation=excluded.generation, entry=excluded.entry,
      summary=excluded.summary, updated=CASE
        WHEN generation IS NULL AND excluded.entry=0 AND ?='idle' THEN updated ELSE excluded.updated END
      WHERE generation IS NULL OR generation<>excluded.generation OR entry<excluded.entry
        OR (entry=excluded.entry AND summary<>excluded.summary)`,
      id,
      head.generation,
      head.entryId,
      JSON.stringify(value),
      Date.now(),
      value.activity,
    );
  }
  function hideTitle(id: string) {
    sql(
      "UPDATE thread_overview SET summary=json_set(summary,'$.title',NULL) WHERE id=? AND summary IS NOT NULL",
      id,
    );
  }
  function page(before: number | null) {
    const rows = sql(
      `SELECT t.rowid AS seq,t.id,t.parent,t.generation,name,summary,updated FROM threads t
      LEFT JOIN named_threads n ON n.thread_id=t.id LEFT JOIN thread_overview o ON o.id=t.id
      WHERE t.rowid<? ORDER BY t.rowid DESC LIMIT 65`,
      before ?? Number.MAX_SAFE_INTEGER,
    );
    const threads = rows.slice(0, 64).map((row): ThreadOverview => {
      const summary: OverviewUpdate = row.summary
        ? JSON.parse(String(row.summary))
        : { title: null, activity: "idle", decision: null };
      return {
        threadId: String(row.id),
        bot: row.name === null ? null : String(row.name),
        updatedAt: Number(row.updated ?? 0),
        ...summary,
        ...(row.name === null && row.parent === "" && row.generation === "" && summary.activity !== "closed"
          ? { canTurnIntoBot: true }
          : {}),
      };
    });
    return { kind: "overview" as const, threads, before: rows.length > 64 ? Number(rows[63].seq) : null };
  }
  return { reserve, report, hideTitle, page };
}
