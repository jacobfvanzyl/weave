import type { SubmissionId, SubmissionRecord, TaskId } from "@earendil-works/pi-durable";
import type { Pending, ThreadProbe } from "./probe.ts";
import type { Prompt } from "../legacy.ts";
type Origin = { client: { name: string; id: string } };
type Queued = { id: string; origin: Origin; prompt: Prompt };
type State = {
  journal: string;
  head: number;
  cursor: number;
  paused?: string;
  closing?: Origin;
  closed?: boolean;
  cancel?: boolean;
  pending?: ReturnType<typeof question>;
  answer?: { task: TaskId; text: string | null };
  turn?: Queued & { startedAt: number; submission?: SubmissionId; message?: string; uncertain?: boolean };
};
type Log = (event: object) => number;
type Notify = (method: string, params: object) => void;
type Params = {
  auth?: { method: string };
  protocol: { min: number; max: number };
  client?: { name: string };
  threadId: string;
  agentId?: string;
  activity?: string;
  cwd?: string;
  repo?: string;
  labels?: string[];
  cursor?: string;
  turnId?: string;
  trace?: boolean;
  after: { seq: number; journal: string };
  observe?: boolean;
  key?: string;
  prompt: Prompt;
  caller?: unknown;
  origin?: unknown;
  queuedId?: string;
  pendingId?: string;
  elicitation: { action: string; content?: { answer?: string } };
  permission?: unknown;
  clientTool?: unknown;
};
type Loop = {
  submit(key: string, text: string): Promise<{ id: SubmissionId }>;
  answer(task: TaskId, text: string | null): Promise<unknown>;
  abort(): Promise<void>;
  status(id: SubmissionId): Promise<SubmissionRecord>;
  read: ThreadProbe["read"];
};
// One pre-provisioned Thread, speaking the carried subset of Host protocol v3.
// The journal sequence belongs to Weave. A Pi entry can yield zero or several
// events, and a prompt can be accepted before Pi sees it.
import { publish } from "../updates.ts";
import { ask } from "../waits.ts";

const runtime = "runtime:durable";
const agent = {
  id: "durable",
  name: "Pi Durable",
  initialize: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
};
// This authority has no filesystem. The v3 listing requires an absolute cwd.
const cwd = "/";
const maxQueuedBytes = 512 * 1024; // Leave room for the rest of a 1 MiB attach frame.
const encode = JSON.stringify;
class Refusal extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
function check(valid: unknown, message: string, code = -32602): asserts valid {
  if (!valid) throw new Refusal(code, message);
}

function send(socket: WebSocket, data: object) {
  if (socket.readyState === WebSocket.OPEN) socket.send(encode({ jsonrpc: "2.0", ...data }));
}

function question(threadId: string, call: Pending) {
  return {
    id: String(call.task),
    threadId,
    createdAt: Date.now(),
    kind: "elicitation",
    request: {
      mode: "form",
      sessionId: threadId,
      message: call.args.question,
      requestedSchema: {
        type: "object",
        properties: { answer: { type: "string", title: "Answer" } },
        required: ["answer"],
      },
    },
  };
}

export class ClientThread {
  runtime: string;
  ctx: DurableObjectState;
  threadId: string;
  startedAt: number;
  sql: SqlStorage;
  constructor(ctx: DurableObjectState, threadId: string, placement?: boolean) {
    this.runtime = placement ? runtime + ":" + threadId : runtime;
    this.ctx = ctx;
    this.threadId = threadId;
    this.startedAt = Date.now();
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS thread_state (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY, at INTEGER, event TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS queue (id TEXT UNIQUE, data TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS finished (id TEXT UNIQUE, data TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS requests (key TEXT PRIMARY KEY, input TEXT, reply TEXT)");
    this.sql.exec(
      "INSERT OR IGNORE INTO thread_state VALUES (1, ?)",
      encode({ journal: crypto.randomUUID(), head: 0, cursor: 0 }),
    );
  }

  get state(): State {
    return JSON.parse(this.sql.exec<{ data: string }>("SELECT data FROM thread_state WHERE id=1").one().data);
  }

  get views() {
    return this.ctx
      .getWebSockets()
      .filter((s) => s.readyState === WebSocket.OPEN && s.deserializeAttachment()?.attached);
  }

  presence(state: State) {
    return {
      activity: state.pending ? "waiting" : state.turn ? "running" : "idle",
      clients: this.views.filter((s) => !s.deserializeAttachment().observe).length,
      blank: state.head === 0,
    };
  }

  changed() {
    const params = { threadId: this.threadId, ...this.presence(this.state) };
    for (const socket of this.views) send(socket, { method: "thread/changed", params });
  }

  // Acknowledge only after committing admission, its request key and events.
  // Leave no gap between the attach snapshot, replay and subscribing to live events.
  commit<T>(change: (s: State, record: Log, notify: Notify) => T) {
    const notices: object[] = [];
    const result = this.ctx.storage.transactionSync(() => {
      const state = this.state;
      const notify: Notify = (method, params) =>
        notices.push({ method, params: { threadId: this.threadId, ...params } });
      const record: Log = (event) => {
        const at = Date.now();
        const seq = ++state.head;
        this.sql.exec("INSERT INTO journal VALUES (?,?,?)", seq, at, encode(event));
        notify("thread/event", { seq, at, event });
        return seq;
      };
      const reply = change(state, record, notify);
      this.sql.exec("UPDATE thread_state SET data=? WHERE id=1", encode(state));
      return reply;
    });
    for (const socket of this.views) for (const notice of notices) send(socket, notice);
    if (notices.length) this.changed();
    return result;
  }

  snapshot(state: State) {
    const { turn, pending, paused, head, journal } = state;
    const threadId = this.threadId;
    return {
      threadId,
      agent,
      cwd,
      state: "open",
      ...this.presence(state),
      policy: { otherwise: "ask" },
      journal: { id: journal, head },
      turns: turn ? [{ threadId, startedAt: turn.startedAt, origin: turn.origin, turnId: turn.id }] : [],
      queue: this.sql
        .exec<{ data: string }>("SELECT data FROM queue ORDER BY rowid")
        .toArray()
        .map((row) => JSON.parse(row.data)),
      queuePaused: paused,
      pending: pending ? [pending] : [],
    };
  }

  hello(socket: WebSocket, link: { id?: string }, p: Params) {
    check(!link.id && p.auth?.method === "dispatcher", "Expected Dispatcher authentication", -32060);
    check(p.protocol?.min <= 3 && p.protocol.max >= 3, "Expected Host protocol v3", -32061);
    const name = p.client?.name;
    check(typeof name === "string" && name.length > 0 && name.length <= 128, "Invalid client name");
    const id = crypto.randomUUID();
    socket.serializeAttachment({ client: true, name, id });
    return {
      protocol: 3,
      clientId: id,
      host: { id: this.runtime, version: "0.1.0", pid: 0, startedAt: this.startedAt },
      features: ["threadRuntimeV1", "queue", "turnIds", "requestKeys", "thread/observe", "threads/get"],
      acp: { protocolVersion: 1 },
    };
  }

  latest(state: State, id?: string) {
    check(id === undefined || typeof id === "string", "Invalid turn ID");
    if (state.turn && (id === undefined || id === state.turn.id)) {
      const { id: turnId, origin, prompt, startedAt, message } = state.turn;
      return {
        turnId,
        origin,
        prompt,
        startedAt,
        message,
        running: true,
        state: state.pending ? "waiting" : "running",
      };
    }
    if (id !== undefined) {
      const [row] = this.sql.exec<{ data: string }>("SELECT data FROM queue WHERE id=?", id).toArray();
      if (row) {
        const { prompt, origin, queuedAt } = JSON.parse(row.data);
        return { turnId: id, prompt, origin, startedAt: queuedAt, running: false, state: "queued" };
      }
    }
    const [row] = (
      id === undefined
        ? this.sql.exec<{ data: string }>("SELECT data FROM finished ORDER BY rowid DESC LIMIT 1")
        : this.sql.exec<{ data: string }>("SELECT data FROM finished WHERE id=?", id)
    ).toArray();
    check(row || id === undefined, "Unknown turn", -32080);
    return row && JSON.parse(row.data);
  }

  message(socket: WebSocket, request: { id?: number | string; method: string; params: Params }) {
    const { id, method, params: p } = request ?? {};
    if (id == null) return;
    const reply = (result: unknown) => send(socket, { id, result });
    try {
      const link = socket.deserializeAttachment();
      check(p && typeof p === "object", "Expected request parameters");
      if (method === "host/hello") return reply(this.hello(socket, link, p));
      check(link.id, "Say host/hello first", -32060);
      const threadId = this.threadId;
      const state = this.state;
      if (method === "host/status" || method === "threads/list" || method === "threads/get") {
        const { activity, clients } = this.presence(state);
        const thread = {
          info: { sessionId: threadId, cwd },
          agentId: agent.id,
          state: state.closed ? "closed" : "open",
          activity,
          clients,
          headless: false,
        };
        if (method === "host/status")
          return reply({
            protocol: 3,
            version: "0.1.0",
            pid: 0,
            startedAt: this.startedAt,
            service: "onDemand",
            environment: "process",
            threads: state.closed ? [] : [thread],
          });
        if (method === "threads/list") {
          const matches =
            (!p.agentId || p.agentId === agent.id) &&
            (!p.activity || p.activity === activity) &&
            (!p.cwd || p.cwd === cwd) &&
            !p.repo &&
            !p.labels?.length &&
            !p.cursor;
          return reply({ threads: matches ? [thread] : [] });
        }
        check(p.threadId === threadId, "Unknown Thread", -32063);
        return reply({ thread, latestTurn: this.latest(state, p.turnId) });
      }
      check(p.threadId === threadId, "Unknown Thread", -32063);
      if (method === "thread/detach") {
        // Even ifUnused only releases this view. Only thread/close stops work.
        socket.serializeAttachment({ ...link, attached: false });
        reply({});
        return this.changed();
      }
      check(!state.closed, "Thread closed", -32064);
      if (method === "turn/steer" && !state.turn) return reply({ outcome: "notRunning" });
      if (method === "thread/attach") {
        check(!p.trace && (!p.agentId || p.agentId === agent.id), "Unsupported attach options");
        if (p.after) check(Number.isSafeInteger(p.after.seq) && p.after.seq >= 0, "Invalid journal position");
        const reset = p.after?.journal !== state.journal;
        const from = reset ? 1 : p.after.seq + 1;
        socket.serializeAttachment({ ...link, attached: true, observe: p.observe === true });
        reply({ ...this.snapshot(state), replay: { from, reset } });
        for (const { seq, at, event } of this.sql.exec(
          "SELECT * FROM journal WHERE seq >= ? ORDER BY seq",
          from,
        )) {
          send(socket, {
            method: "thread/event",
            params: { threadId, seq, at, event: JSON.parse(String(event)) },
          });
        }
        return this.changed();
      }
      const origin = { client: { name: link.name, id: link.id } };
      reply(this.commit((s, record, notify) => this.command(s, record, notify, method, p, origin)));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      send(socket, { id, error: { code: error.code, message: error.message } });
    }
  }

  start(state: State, record: Log, item: Queued, queued: boolean) {
    const { id, prompt, origin } = item;
    state.turn = { id, prompt, origin, startedAt: Date.now() };
    return record({
      kind: "turnStarted",
      threadId: this.threadId,
      turnId: id,
      prompt,
      origin,
      queuedId: queued ? id : undefined,
    });
  }

  next(state: State, record: Log) {
    if (state.turn || state.paused || state.closed) return;
    const [row] = this.sql
      .exec<{ data: string }>("DELETE FROM queue WHERE rowid=(SELECT MIN(rowid) FROM queue) RETURNING data")
      .toArray();
    if (row) this.start(state, record, JSON.parse(row.data), true);
  }

  command(s: State, record: Log, notify: Notify, method: string, p: Partial<Params>, origin: Origin) {
    const resume = () => {
      if (s.paused) record({ kind: "queueResumed", by: origin });
      delete s.paused;
    };
    switch (method) {
      case "turn/start":
      case "queue/add": {
        const { key, prompt } = p;
        check(!p.caller && !p.origin, "Cannot assign another origin", -32069);
        check(
          Array.isArray(prompt) &&
            prompt.length &&
            prompt.every((b) => b?.type === "text" && typeof b.text === "string"),
          "Expected a text prompt",
        );
        const input = encode([method, prompt]);
        if (key !== undefined) {
          check(typeof key === "string" && key.length && [...key].length <= 200, "Invalid key");
          const [prior] = this.sql.exec("SELECT * FROM requests WHERE key=?", key).toArray();
          if (prior) {
            check(prior.input === input, "Key already used", -32076);
            return JSON.parse(String(prior.reply));
          }
        }
        const queue = method === "queue/add";
        check(queue || !s.turn, "Turn running", -32065);
        const started = !s.turn && (!queue || !s.paused);
        resume();
        const id = crypto.randomUUID();
        const item = { id, prompt, origin, queuedAt: Date.now() };
        let seq;
        if (started) seq = this.start(s, record, item, false);
        else {
          const bytes = this.sql
            .exec("SELECT COALESCE(SUM(length(CAST(data AS BLOB))),0) AS size FROM queue")
            .one().size;
          const data = encode(item);
          check(Number(bytes) + new TextEncoder().encode(data).length <= maxQueuedBytes, "Thread queue full");
          this.sql.exec("INSERT INTO queue VALUES (?,?)", id, data);
          seq = record({ kind: "queued", queuedId: id, prompt, origin });
          this.next(s, record);
        }
        const result = queue ? { queuedId: id, started, seq } : { turnId: id, seq };
        if (key !== undefined)
          this.sql.exec("INSERT INTO requests VALUES (?,?,?)", key, input, encode(result));
        return result;
      }
      case "queue/remove": {
        check(typeof p.queuedId === "string", "Expected queuedId");
        const [row] = this.sql
          .exec<{ data: string }>("DELETE FROM queue WHERE id=? RETURNING data", p.queuedId)
          .toArray();
        if (!row) return {};
        record({ kind: "unqueued", queuedId: p.queuedId, by: origin });
        if (!this.hasQueue()) delete s.paused;
        return { removed: JSON.parse(row.data) };
      }
      case "queue/resume":
        resume();
        this.next(s, record);
        return {};
      case "pending/answer": {
        check(s.pending && s.pending.id === p.pendingId, "Already resolved", -32066);
        const action = p.elicitation?.action;
        const text = action === "accept" ? p.elicitation?.content?.answer : action;
        check(
          !p.permission &&
            !p.clientTool &&
            action &&
            ["accept", "decline", "cancel"].includes(action) &&
            typeof text === "string",
          "Invalid elicitation answer",
        );
        s.answer = { task: Number(s.pending.id) as TaskId, text: action === "accept" ? text : null };
        notify("pending/resolved", { pendingId: s.pending.id, outcome: "answered", by: origin.client.id });
        delete s.pending;
        return {};
      }
      case "thread/close":
        s.closing = origin;
        if (s.turn) s.cancel = true;
        else this.close(s, record);
        return {};
      case "turn/cancel":
        if (s.turn) s.cancel = true;
        return {};
      default:
        throw new Refusal(-32601, "Unsupported Thread method");
    }
  }

  hasQueue() {
    return this.sql.exec("SELECT 1 FROM queue LIMIT 1").toArray().length > 0;
  }

  close(s: State, record: Log) {
    record({ kind: "closed", reason: "Closed by client", by: s.closing });
    s.closed = true;
    delete s.closing;
  }

  // Pi's terminate control ends the run without another model call. Preserve
  // the reason for the person and do not auto-start any queued work.
  uncertain() {
    this.commit((state) => {
      if (state.turn) state.turn.uncertain = true;
    });
  }

  // The same path runs after a command, alarm, Pi wake or constructor recovery.
  // Never wait here for a model, operation or person. Pi deduplicates submission
  // by turn ID and accepts a result signal only on the original sleeping task.
  async advance(pi: Loop) {
    while (true) {
      const { turn, answer, cancel, cursor } = this.state;
      if (!turn) return;
      if (turn.submission == null) {
        const submission = await pi.submit(turn.id, turn.prompt.map((p) => p.text).join("\n"));
        this.commit((s) => {
          s.turn!.submission = submission.id;
        });
        turn.submission = submission.id;
      }
      if (cancel) await pi.abort();
      if (answer) {
        await pi.answer(answer.task, answer.text);
        this.commit((s) => {
          delete s.answer;
        });
      }
      const status = await pi.status(turn.submission);
      let after = cursor;
      let page: Awaited<ReturnType<Loop["read"]>>;
      do {
        page = await pi.read(after);
        if (page.entries.length) {
          this.commit((s, record) => {
            for (const entry of page.entries) {
              publish(entry, {
                update: (_, update) => {
                  if (update.sessionUpdate === "agent_message_chunk")
                    s.turn!.message = (update.content as { text: string }).text;
                  if (update.sessionUpdate === "tool_call") delete s.turn!.message;
                  record({ kind: "update", notification: { sessionId: this.threadId, update } });
                },
              });
              s.cursor = entry.id;
            }
          });
          after = page.entries.at(-1)!.id;
        }
      } while (page.entries.length === 64);
      if (status.status === "placed" || status.status === "queued") {
        const call = page.pending.find((c) => c.name === ask.name);
        if (call && !this.state.pending && !cancel) {
          this.commit((s, _, notify) => {
            s.pending = question(this.threadId, call);
            notify("pending/added", { pending: s.pending });
          });
        }
        return;
      }
      this.commit((s, record, notify) => {
        if (s.pending) {
          notify("pending/resolved", { pendingId: s.pending.id, outcome: "cancelled" });
          delete s.pending;
        }
        const cancelled = cancel || status.reason === "aborted";
        const failed = !cancelled && (s.turn!.uncertain || status.status !== "done");
        const failure = s.turn!.uncertain
          ? "Operation outcome unknown. Check the Host receipt before retrying."
          : "Durable turn failed";
        const outcome = failed
          ? { error: { code: -32603, message: failure } }
          : { response: { stopReason: cancelled ? "cancelled" : "end_turn" } };
        record({ kind: "turnEnded", threadId: this.threadId, ...outcome });
        const { id: turnId, origin, prompt, startedAt, message } = s.turn!;
        const state = cancelled ? "cancelled" : failed ? "failed" : "ended";
        this.sql.exec(
          "INSERT INTO finished VALUES (?,?)",
          turnId,
          encode({ turnId, origin, prompt, startedAt, message, ...outcome, state, running: false }),
        );
        delete s.turn;
        delete s.cancel;
        if ((cancelled || failed) && this.hasQueue()) {
          s.paused = state;
          record({ kind: "queuePaused", reason: s.paused });
        }
        if (s.closing) this.close(s, record);
        else this.next(s, record);
      });
    }
  }
}
