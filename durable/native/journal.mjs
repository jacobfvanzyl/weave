// WVE-308. SQLite is the admission boundary. A client receives a receipt only
// after the event and the private work to deliver have committed together.
const protocol = "weave.thread.v1";
const encode = JSON.stringify;
const id = (s) => typeof s === "string" && s.length > 0;
const fields = (o, ...keys) =>
  o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));

function valid(a) {
  switch (a?.kind) {
    case "submit":
    case "steer":
      return (
        fields(a, "kind", "prompt") &&
        Array.isArray(a.prompt) &&
        a.prompt.length &&
        a.prompt.every((p) => p?.kind === "text" && fields(p, "kind", "text") && id(p.text))
      );
    case "answer":
      return (
        fields(a, "kind", "requestId", "answer") &&
        id(a.requestId) &&
        (a.answer?.kind === "text"
          ? fields(a.answer, "kind", "text") && id(a.answer.text)
          : a.answer?.kind === "decision" &&
            fields(a.answer, "kind", "allow") &&
            typeof a.answer.allow === "boolean")
      );
    case "cancel":
      return fields(a, "kind");
    default:
      return false;
  }
}

// Object member order isn't significant in a typed command.
function canonical(a) {
  return encode(a, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

export class Journal {
  constructor({ sql, atomic, threadId, broadcast, settings }) {
    if (!/^wt-[A-Za-z0-9_-]{22}$/.test(threadId)) throw Error("Invalid Thread ID");
    Object.assign(this, { sql, atomic, threadId, broadcast });
    atomic(() => {
      sql("CREATE TABLE IF NOT EXISTS native (id INTEGER PRIMARY KEY, state TEXT NOT NULL)");
      sql(
        "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, receipt TEXT UNIQUE, record TEXT NOT NULL)",
      );
      sql("CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, queued INTEGER UNIQUE)");
      sql("CREATE TABLE IF NOT EXISTS intents (task INTEGER PRIMARY KEY, name TEXT, args TEXT)");
      sql(
        "INSERT OR IGNORE INTO native VALUES (1,?)",
        encode({
          threadId,
          settings,
          journal: crypto.randomUUID(),
          seq: 0,
          cursor: 0,
          home: null,
          tree: null,
        }),
      );
      const s = this.state;
      if (s.threadId !== threadId || canonical(s.settings) !== canonical(settings))
        throw Error("Cannot change the identity or model grant of an existing Thread");
    });
  }

  get state() {
    return JSON.parse(this.sql("SELECT state FROM native WHERE id=1")[0].state);
  }

  frame(body) {
    return { protocol, threadId: this.threadId, body };
  }

  commit(change) {
    const frames = [];
    const value = this.atomic(() => {
      const previous = this.sql("SELECT state FROM native WHERE id=1")[0].state;
      const s = JSON.parse(previous);
      const append = (event, turnId = s.turn.id) => {
        const record = { seq: ++s.seq, at: Date.now(), turnId, event };
        this.sql("INSERT INTO events VALUES (?,?,?)", s.seq, event.key ?? null, encode(record));
        frames.push(this.frame({ kind: "event", journal: s.journal, record }));
      };
      const answer = change(s, append);
      const updated = encode(s);
      if (updated !== previous) this.sql("UPDATE native SET state=? WHERE id=1", updated);
      return answer;
    });
    for (const frame of frames) this.broadcast(frame);
    return value;
  }

  // Replay and registration are synchronous. No event can land in between.
  receive(frame, view) {
    const b = frame?.body;
    if (
      !fields(frame, "protocol", "threadId", "body") ||
      frame.protocol !== protocol ||
      frame.threadId !== this.threadId ||
      encode(frame).length > 128 * 1024
    )
      throw Error("Invalid envelope");
    if (b?.kind === "attach" && fields(b, "kind", "after")) {
      const { journal, seq } = this.state;
      const head = { journal, seq };
      const a = b.after;
      view.attach(false);
      if (a !== undefined) {
        if (!fields(a, "seq", "journal") || !id(a.journal) || !Number.isSafeInteger(a.seq) || a.seq < 0)
          throw Error("Invalid cursor");
        if (a.journal !== journal || a.seq > seq)
          return view.send(this.frame({ kind: "resetRequired", head }));
      }
      let pos = a?.seq ?? 0;
      while (pos < seq) {
        for (const row of this.sql("SELECT record FROM events WHERE seq>? ORDER BY seq LIMIT 64", pos)) {
          const record = JSON.parse(row.record);
          view.send(this.frame({ kind: "event", journal, record }));
          pos = record.seq;
        }
      }
      view.attach(true);
      view.send(this.frame({ kind: "attached", head }));
      return;
    }
    if (
      b?.kind !== "command" ||
      !view.attached ||
      !id(b.key) ||
      !fields(b, "kind", "journal", "turnId", "key", "action")
    )
      throw Error("Expected attached command");
    const reply = this.commit((s, append) => this.admit(s, append, b));
    view.send(this.frame(reply));
  }

  admit(s, append, { journal, key, turnId, action }) {
    const reject = (reason) => ({ kind: "rejected", key, reason });
    const accept = (seq) => ({ kind: "accepted", key, position: { journal, seq } });
    if (journal !== s.journal) return reject("staleJournal");
    if (!id(turnId) || !valid(action)) return reject("invalid");
    const receipt = this.sql("SELECT record FROM events WHERE receipt=?", key)[0];
    if (receipt) {
      const prior = JSON.parse(receipt.record);
      return prior.turnId === turnId && canonical(prior.event.action) === canonical(action)
        ? accept(prior.seq)
        : reject("keyConflict");
    }
    if (s.closed) return reject("forbidden");
    const row = this.sql("SELECT queued FROM turns WHERE id=?", turnId)[0];
    const t = s.turn;
    if (action.kind === "submit") {
      if (row) return reject("staleTurn");
      this.sql("INSERT INTO turns VALUES (?,?)", turnId, s.seq + 1);
    } else if (action.kind === "cancel" && row?.queued) {
      this.sql("UPDATE turns SET queued=NULL WHERE id=?", turnId);
    } else {
      if (t?.id !== turnId || t.cancel) return reject("staleTurn");
      if (action.kind === "cancel") t.cancel = true;
      if (action.kind === "steer") t.steers.push(s.seq + 1);
      if (action.kind === "answer") {
        const c = t.call;
        if (c?.requestId !== action.requestId || c.answer) return reject("requestClosed");
        if (action.answer.kind !== (c.name === "weave_ask" ? "text" : "decision")) return reject("invalid");
        c.answer = action.answer;
      }
    }
    append({ kind: "commandAccepted", key, action }, turnId);
    return accept(s.seq);
  }

  next() {
    return this.commit((s, append) => {
      const row = this.sql("SELECT id,queued FROM turns WHERE queued IS NOT NULL ORDER BY queued LIMIT 1")[0];
      if (!row || s.closed) return;
      this.sql("UPDATE turns SET queued=NULL WHERE id=?", row.id);
      s.turn = { id: row.id, input: row.queued, steers: [], spent: 0 };
      append({ kind: "turnStarted" });
      return s.turn;
    });
  }

  input(seq) {
    const record = JSON.parse(this.sql("SELECT record FROM events WHERE seq=?", seq)[0].record);
    return record.event.action.prompt.map((p) => p.text).join("\n");
  }

  // Pi coalesces live text and commits the final assistant entry separately.
  // Use only a live view whose transcript boundary matches the journal, and
  // persist the prefix in the same transaction as its deltas.
  partial(view) {
    const message = view.docs["pi.live"]?.generation?.message;
    if (!message) return;
    const s = this.state;
    if (!s.turn || s.turn.cancel || s.cursor !== view.entries.at(-1)?.id) return;
    this.commit((s, append) => text(s, append, message, false));
  }

  project(entries) {
    if (!entries.length) return;
    this.commit((s, append) => {
      for (const { id, model } of entries) {
        if (id <= s.cursor) continue;
        for (const m of model ?? []) {
          if (m.role !== "assistant" || s.turn.cancel) continue;
          if (m.stopReason === "length") s.turn.truncated = true;
          text(s, append, m, true);
        }
        s.cursor = id;
      }
    });
  }
}

function text(s, append, message, final) {
  const t = s.turn;
  const visible = message.content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("");
  if (!visible && !t.partial) return;
  if (!t.partial) {
    t.partial = { partId: String(s.seq + 1), prefix: "" };
    append({ kind: "textStarted", partId: t.partial.partId });
  }
  const { partId, prefix } = t.partial;
  if (!visible.startsWith(prefix)) {
    // A replacement cannot overwrite already published text in v1.
    t.changedOutput = true;
  } else {
    for (const text of visible.slice(prefix.length).match(/[^]{1,4096}/gu) ?? [])
      append({ kind: "textDelta", partId, text });
    t.partial.prefix = visible;
  }
  if (final) {
    append({ kind: "textEnded", partId });
    delete t.partial;
  }
}
