import { randomUUID as id } from "node:crypto";
import { hostname } from "node:os";
import { readFileSync, readSync, openSync, closeSync, constants, fstatSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { capabilities, startCodex } from "./codex.mjs";
import { check, request, save, uuid } from "./wire.mjs";

const childTask = "Use read_marker once. Reply with the value and nothing else.";
const serverTool = { "ag-ui:tool-execution": "server" };
const active = (t) => ["starting", "running", "waiting", "stopping"].includes(t.status);
const summary = (t) => ({
  ref: t.ref,
  title: t.title,
  project: t.project,
  parent: t.parent,
  status: t.status,
  cursor: t.cursor,
  updated: t.updated,
  provider: t.provider,
  turn: t.turn,
  detached: t.detached,
});

// The wire unit is an atomic replacement, never an append of replayed text.
// Start a fresh observer on attach and on resumption of the original turn.
function projection(t, observer) {
  const { ref: threadId, run: runId, interrupt, status } = t;
  const events = [];
  if (observer.run !== runId) {
    observer.run = runId;
    events.push({ type: "RUN_STARTED", threadId, runId });
  }
  events.push(
    { type: "MESSAGES_SNAPSHOT", messages: t.messages },
    {
      type: "STATE_SNAPSHOT",
      snapshot: {
        weave: {
          status,
          partial: t.partial,
          operation: t.operation,
          uncertain: t.uncertain,
          child: t.child,
          active: active(t) ? t.turn : null,
        },
      },
    },
  );
  if (interrupt || status === "completed") {
    events.push({
      type: "RUN_FINISHED",
      threadId,
      runId,
      outcome: interrupt ? { type: "interrupt", interrupts: [interrupt] } : { type: "success" },
    });
    observer.run = undefined;
  } else if (!active(t)) {
    events.push({ type: "RUN_ERROR", code: status, message: t.failure || status });
    observer.run = undefined;
  }
  return { ...summary(t), events };
}

function readMarker(cwd) {
  check(realpathSync(cwd) === cwd, "checkout changed");
  const fd = openSync(cwd + "/marker", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check(s.isFile() && s.size <= 128, "invalid marker");
    const buffer = Buffer.alloc(129);
    const length = readSync(fd, buffer);
    check(length === s.size, "marker changed");
    const value = buffer.toString("utf8", 0, length).trim();
    check(/^[a-zA-Z0-9 ._-]{1,128}$/.test(value), "invalid marker");
    return value;
  } finally {
    closeSync(fd);
  }
}

export class Authority {
  sessions = new Map();
  listeners = new Map();

  constructor(home, options = {}, harness = startCodex) {
    this.home = home;
    this.options = options;
    this.harness = harness;
    this.db = JSON.parse(readFileSync(home + "/state.json", "utf8"));
    for (const t of this.db.threads) this.detach(t);
  }
  persist() {
    // Never acknowledge a mutation or dispatch its effect if the commit fails.
    try {
      save(this.home + "/state.json", this.db);
    } catch {
      console.error("Agent state write failed");
      process.exit(1);
    }
  }
  commit(t) {
    t.updated = Date.now();
    ++t.cursor;
    this.persist();
    this.publish(t);
  }
  publish(t) {
    for (const send of this.listeners.get(t.ref) || []) send();
  }
  detach(t) {
    if (t.detached) return;
    clearTimeout(this.sessions.get(t.ref)?.deadline);
    this.sessions.delete(t.ref);
    t.detached = true;
    if (active(t)) {
      t.status = "unknown";
      if (t.interrupt) t.run = id();
      t.uncertain = t.interrupt || t.operation;
      delete t.interrupt;
      delete t.partial;
    }
    this.commit(t);
  }
  catalog() {
    const { owner, name, projects, threads } = this.db;
    return {
      owner,
      name,
      hostname: hostname(),
      platform: process.platform,
      projects,
      capabilities: { ...capabilities, delegate: this.options.delegate },
      threads: threads.map(summary),
    };
  }
  handle(q, send, limited = false) {
    if (!limited && q.op === "catalog") {
      send(this.catalog());
      return;
    }
    check(q.owner === this.db.owner, "wrong authority");
    if (limited) {
      if (q.op === "offer" && this.options.accept && q.source === this.options.accept) {
        check(!this.db.grantUsed, "grant spent");
        const { owner, name, projects } = this.db;
        send({ owner, name, project: projects[0].id, cwd: projects[0].cwd });
        return;
      }
      const [source, parent, ...rest] = String(q.parent).split("/");
      check(
        this.options.accept &&
          source === this.options.accept &&
          uuid(parent) &&
          !rest.length &&
          q.op === "commission" &&
          q.project === this.db.projects[0].id &&
          Object.keys(q).every((k) => ["owner", "op", "key", "parent", "project"].includes(k)),
        "outside grant",
      );
    } else {
      check(q.op !== "commission", "use the limited endpoint");
      if (q.op === "receipt") {
        check(uuid(q.key), "invalid key");
        const receipt = this.db.receipts[q.key];
        send(receipt ? { ...receipt.result, request: receipt.command } : { unknown: true });
        return;
      }
      if (q.op === "watch") {
        const t = this.thread(q.ref);
        check(!q.cursor || q.cursor <= t.cursor, "owner behind cursor");
        const observer = {};
        const emit = () => send(projection(t, observer));
        if (!this.listeners.has(t.ref)) this.listeners.set(t.ref, new Set());
        this.listeners.get(t.ref).add(emit);
        emit();
        return () => this.listeners.get(t.ref).delete(emit);
      }
    }
    check(uuid(q.key), "operation key required");
    const old = this.db.receipts[q.key];
    if (old) {
      check(isDeepStrictEqual(old.command, q), "receipt conflict");
      send({ ...old.result, replayed: true });
      return;
    }
    const [t, effect] = this.admit(q);
    const result = { key: q.key, ref: t.ref, turn: t.turn, status: t.status };
    this.db.receipts[q.key] = { command: q, result };
    this.commit(t);
    send(result);
    // The socket may already have gone away. Work belongs to this authority.
    effect();
  }
  thread(ref) {
    const t = this.db.threads.find((x) => x.ref === ref);
    check(t, "no such Thread");
    return t;
  }
  admit(q) {
    const child = q.op === "commission";
    if (child || q.op === "new" || q.op === "say") {
      const text = child ? childTask : q.text;
      check(typeof text === "string" && text.trim() && text.length <= 2000, "invalid message");
      let t;
      if (q.op === "say") {
        t = this.thread(q.ref);
        check(!t.detached && !t.parent && !active(t) && !t.operation, "cannot continue");
      } else {
        const project = child ? this.db.projects[0] : this.db.projects.find((p) => p.id === q.project);
        check(project, "unknown checkout");
        if (child) {
          check(!this.db.grantUsed, "grant spent");
          this.db.grantUsed = q.key;
        }
        t = {
          ref: this.db.owner + "/" + id(),
          project: project.id,
          title: text.slice(0, 60),
          messages: [],
          cursor: 0,
          parent: child ? q.parent : undefined,
        };
        this.db.threads.push(t);
      }
      t.run = q.key;
      t.turn = q.key;
      t.status = "starting";
      delete t.providerTurn;
      delete t.failure;
      t.messages.push({ id: q.key, role: "user", content: text });
      return [t, () => this.start(t, text)];
    }
    const t = this.thread(q.ref);
    const s = this.sessions.get(t.ref);
    check(s && active(t) && q.turn === t.turn, "stale turn");
    if (q.op === "stop") {
      check(t.status !== "stopping", "already stopping");
      t.status = "stopping";
      if (t.interrupt || t.operation?.tool === "read_marker") {
        t.messages.push({
          id: id(),
          role: "tool",
          toolCallId: t.operation.call,
          content: "canceled before execution",
          metadata: serverTool,
        });
        delete t.operation;
        delete s.answer;
      }
      if (t.interrupt) {
        t.run = q.key;
        delete t.interrupt;
      }
      return [
        t,
        () => {
          if (t.providerTurn) this.interrupt(t, s);
        },
      ];
    }
    check(
      q.op === "answer" &&
        typeof q.approved === "boolean" &&
        t.status === "waiting" &&
        t.interrupt?.id === q.request &&
        s.answer,
      "stale request",
    );
    t.run = q.key;
    t.status = "running";
    delete t.interrupt;
    const answer = s.answer;
    delete s.answer;
    return [t, () => answer(q.approved)];
  }
  interrupt(t, s) {
    s.interrupted = t.turn;
    s.api.interrupt(t.providerTurn).catch(() => s.api.close());
  }
  async start(t, text) {
    const cwd = this.db.projects.find((p) => p.id === t.project).cwd;
    let s = this.sessions.get(t.ref);
    try {
      if (!s) {
        const tools = { read_marker: "Read the fixed fixture file marker in this checkout once." };
        if (!t.parent && this.options.delegate)
          tools.commission_marker =
            "Commission one child on the other computer to report its fixture marker.";
        s = { cwd, tools };
        this.sessions.set(t.ref, s);
        s.api = this.harness({
          cwd,
          home: this.home,
          tools,
          notify: (method, p, reply) => this.event(t, s, method, p, reply),
          lost: () => this.detach(t),
        });
        if (t.parent) s.deadline = setTimeout(() => s.api.close(), 90000).unref();
        t.provider = await s.api.open();
      }
      if (t.detached) return;
      if (t.status === "stopping") return this.end(t, "interrupted");
      s.read = false;
      const turn = t.turn;
      const providerTurn = await s.api.turn(text);
      if (turn !== t.turn || !active(t) || t.detached) return;
      const interrupted = t.providerTurn && t.status === "stopping" && s.interrupted === t.turn;
      t.providerTurn = providerTurn;
      if (t.status === "stopping" && !interrupted) this.interrupt(t, s);
      else if (t.status === "starting") {
        t.status = "running";
        this.commit(t);
      }
    } catch {
      t.failure = "Codex unavailable or isolation check failed";
      s?.api?.close();
      this.detach(t);
    }
  }
  end(t, status) {
    t.status = status;
    if (t.operation) {
      t.uncertain = t.interrupt || t.operation;
      t.status = "unknown";
    }
    if (t.interrupt) t.run = id();
    delete t.interrupt;
    delete t.partial;
    this.commit(t);
    if (t.parent) this.sessions.get(t.ref)?.api.close();
  }
  event(t, s, method, p, reply) {
    const turnId = p.turnId || p.turn?.id;
    if (!active(t) || t.detached || !turnId || (t.providerTurn && t.providerTurn !== turnId))
      return reply?.(false, "stale turn");
    if (method === "turn/started") {
      t.providerTurn = turnId;
      if (t.status === "starting") t.status = "running";
    } else if (method === "item/agentMessage/delta") {
      t.partial = { id: p.itemId, text: (t.partial?.id === p.itemId ? t.partial.text : "") + p.delta };
      return this.publish(t);
    } else if (method === "item/completed" && p.item.type === "agentMessage") {
      if (!t.messages.some((m) => m.id === p.item.id))
        t.messages.push({ id: p.item.id, role: "assistant", content: p.item.text });
      if (t.partial?.id === p.item.id) delete t.partial;
    } else if (method === "turn/completed") {
      return this.end(t, p.turn.status);
    } else if (method === "item/tool/call") {
      if (
        !["running", "starting"].includes(t.status) ||
        t.operation ||
        !Object.hasOwn(s.tools, p.tool) ||
        !isDeepStrictEqual(p.arguments, {}) ||
        !p.callId ||
        p.namespace != null ||
        t.messages.some((m) => m.toolCalls?.some((c) => c.id === p.callId))
      )
        return reply(false, "outside tool scope");
      return this.propose(t, s, p, reply);
    } else return;
    this.commit(t);
  }
  async propose(t, s, p, reply) {
    const remote = p.tool === "commission_marker";
    if (remote ? t.delegated : s.read) return reply(false, "limit reached");
    const op = { id: id(), tool: p.tool, call: p.callId, turn: t.turn };
    if (remote) {
      t.delegated = true;
      try {
        const offer = await request(this.home + "/back", {
          op: "offer",
          owner: this.options.delegate,
          source: this.db.owner,
        });
        check(offer.owner === this.options.delegate && uuid(offer.project), "wrong destination");
        check(t.turn === op.turn && t.status === "running" && !t.operation, "stale offer");
        op.destination = offer;
        op.description =
          "Start one Codex child on " +
          offer.name +
          " (" +
          offer.owner +
          ") to read " +
          offer.cwd +
          "/marker (128 bytes max, one turn, 90s, no descendants)";
      } catch {
        return reply(false, "no live grant");
      }
    } else {
      s.read = true;
      op.description = "Read " + s.cwd + "/marker (up to 128 bytes) and return it to Codex";
    }
    t.operation = op;
    t.messages.push({
      role: "assistant",
      id: id(),
      toolCalls: [
        { id: p.callId, type: "function", function: { name: p.tool, arguments: "{}" }, metadata: serverTool },
      ],
    });
    const answer = (approved) => this.perform(t, s, op, approved, reply);
    if (t.parent) {
      this.commit(t);
      return answer(true); // pre-authorized by the single-use local grant
    }
    s.answer = answer;
    t.status = "waiting";
    t.interrupt = {
      reason: "tool_call",
      id: op.id,
      toolCallId: p.callId,
      metadata: serverTool,
      message: this.db.name + " / Codex / " + t.ref + " / " + op.description,
      responseSchema: {
        type: "object",
        properties: { approved: { type: "boolean" } },
        required: ["approved"],
        additionalProperties: false,
      },
    };
    this.commit(t);
  }
  async perform(t, s, op, approved, reply) {
    let result = "denied",
      success = false;
    if (approved) {
      if (op.tool === "read_marker") {
        // Deliberately slow fixture makes detachment during work observable.
        await delay(this.options.delay ?? 4000);
        if (t.status !== "running" || t.operation !== op) return;
        try {
          result = readMarker(s.cwd);
          success = true;
        } catch {
          result = "marker unavailable";
        }
      } else {
        try {
          const r = await request(this.home + "/back", {
            op: "commission",
            owner: this.options.delegate,
            key: op.id,
            parent: t.ref,
            project: op.destination.project,
          });
          check(r.key === op.id && r.ref.startsWith(this.options.delegate + "/"), "wrong destination");
          t.child = r.ref;
          result = "Child accepted " + r.ref;
          success = true;
        } catch (error) {
          if (!error.rejected) {
            t.uncertain = op;
            s.api.close();
            return;
          }
          result = "grant refused";
        }
      }
    }
    if (t.operation !== op || t.detached) return;
    t.messages.push({ id: id(), role: "tool", toolCallId: op.call, content: result, metadata: serverTool });
    delete t.operation;
    this.commit(t);
    reply(success, result);
  }
}
