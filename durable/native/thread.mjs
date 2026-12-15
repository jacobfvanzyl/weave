import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { ready, result, waitingTools } from "../waits.mjs";
import { Journal } from "./journal.mjs";
import { configure } from "./model.mjs";
import { catalog, finish, propose } from "./tools.mjs";

const heartbeat = 60_000;

// Exactly one live writer per Thread. The adapters supply SQLite, a recovery
// alarm and an authenticated view transport. They own no queue or agent.
export class Thread {
  #tail = Promise.resolve();
  #busy = false;
  #stopping = false;

  static async open(options) {
    const thread = new Thread();
    const { storage, grant, placement, services, sql, alarm, background } = options;
    const model = configure(grant, placement);
    const tools = services(sql, options.atomic);
    const journal = new Journal({ ...options, settings: model.binding });
    Object.assign(thread, { journal, services: tools, alarm, background });
    const registry = waitingTools(catalog(tools), (task, name, args) => {
      sql("INSERT OR IGNORE INTO intents VALUES (?,?,?)", task, name, JSON.stringify(args));
    });
    thread.pi = await Harness.open(
      storage,
      {
        models: model.install(journal),
        registry,
        settings: { toolExecution: "sequential", steeringMode: "all", retry: { enabled: false } },
        onWake: () => {
          if (thread.root && !thread.#stopping) background(thread.#serial(() => thread.#advance()));
        },
      },
      context,
    );
    thread.root = await thread.pi.root(context, { agent: model.agent });
    thread.watch = await thread.root.watch(context);
    thread.watch.start((call) => {
      if (call.kind === "value" && call.value.docs["pi.live"]?.generation?.message && !thread.#stopping) {
        background(thread.#serial(() => journal.partial(call.value)));
      }
    });
    await thread.wake();
    return thread;
  }

  #serial(fn) {
    const value = this.#tail.then(fn);
    this.#tail = value.catch(() => {});
    return value;
  }

  wake() {
    return this.#serial(async () => {
      await this.alarm(Date.now() + heartbeat);
      this.pi.resume();
      await this.#advance();
    });
  }

  receive(frame, view) {
    return this.#serial(async () => {
      if (frame?.body?.kind === "attach") return this.journal.receive(frame, view);
      await this.alarm(Date.now() + heartbeat);
      this.journal.receive(frame, view);
      await this.#advance();
    });
  }

  // Management calls are private to the owning runtime. A viewing client
  // cannot confer a Session's grants by attaching or sending a prompt.
  setHome(home) {
    return this.#serial(() =>
      this.journal.commit((s) => {
        if (s.closed || (home !== null && !this.services.session(home))) throw Error("Unavailable Session");
        s.home = home;
      }),
    );
  }

  grantTree(tree) {
    return this.#serial(() =>
      this.journal.commit((s) => {
        if (s.closed) throw Error("Thread closed");
        s.tree = tree;
      }),
    );
  }

  sessionEnded(id) {
    return this.#serial(() =>
      this.journal.commit((s) => {
        if (s.home === id) s.home = null;
      }),
    );
  }

  closeThread() {
    return this.#serial(async () => {
      await this.alarm(Date.now() + heartbeat);
      this.journal.commit((s, append) => {
        if (s.closed) return;
        for (const { id } of this.journal
          .sql("SELECT id FROM turns WHERE queued IS NOT NULL")
          .concat(s.turn && !s.turn.cancel ? [{ id: s.turn.id }] : [])) {
          this.journal.admit(s, append, {
            key: crypto.randomUUID(),
            journal: s.journal,
            turnId: id,
            action: { kind: "cancel" },
          });
        }
        s.closed = true;
      });
      await this.#advance();
    });
  }

  // Process shutdown is not Close Thread. Sleeping tasks and pending
  // decisions stay on disk for the next writer.
  async shutdown() {
    this.#stopping = true;
    await this.watch.stop();
    await this.#tail;
    await this.pi.close(context);
  }

  async #advance() {
    if (this.#stopping) return;
    const j = this.journal;
    for (;;) {
      const t = j.state.turn ?? j.next();
      if (!t) break;
      if (t.submission == null) {
        const submission = await this.root.submit(
          {
            type: "input",
            requestId: String(t.input),
            content: j.input(t.input),
            whenBusy: "reject",
          },
          context,
        );
        t.submission = submission.id;
        j.commit((s) => {
          s.turn.submission = t.submission;
        });
      }
      if (t.cancel) {
        if (t.call?.started && !t.call.reply) {
          this.#dispatch(t.call);
          break;
        }
        await this.root.abort(context);
      } else {
        for (const seq of t.steers) {
          try {
            await this.root.submit(
              {
                type: "input",
                requestId: String(seq),
                content: j.input(seq),
                whenBusy: "steer",
                whenIdle: "reject",
                entry: { kind: "weave.steer", data: { seq } },
              },
              context,
            );
          } catch (e) {
            if (e.name !== "ConversationIdle") throw e;
            j.commit((s) => {
              s.turn.missedSteer = true;
            });
          }
          j.commit((s) => {
            s.turn.steers.shift();
          });
        }
      }
      const sub = await this.pi.submission(t.submission, context);
      const status = await sub.status(context);
      for (;;) {
        const { items, next } = await this.root.entries(
          { order: "ascending", minEntryId: j.state.cursor + 1 },
          64,
          undefined,
          context,
        );
        j.project(items);
        if (!next) break;
      }
      if (status.status === "placed" || status.status === "queued") {
        if (!t.cancel) {
          j.partial(this.watch.value);
          await this.#tools();
        }
        break;
      }
      j.commit((s, append) => {
        const turn = s.turn;
        if (turn.partial) append({ kind: "textEnded", partId: turn.partial.partId });
        const outcome = terminal(turn, status, s.settings);
        append({ kind: "turnEnded", outcome });
        delete s.turn;
        j.sql("DELETE FROM intents");
      });
    }
    const { active, at } = this.pi.wake();
    const c = j.state.turn?.call;
    const when = Math.min(
      active || this.#busy ? Date.now() + heartbeat : Infinity,
      at ?? Infinity,
      this.#busy ? Infinity : (c?.retry ?? Infinity),
    );
    await this.alarm(Number.isFinite(when) ? when : null);
  }

  async #tools() {
    const j = this.journal;
    let c = j.state.turn.call;
    if (!c) {
      // Intent alone is insufficient. Pi must have committed its sleep.
      const { tasks } = await this.pi.inspect(context);
      for (const { record, state } of tasks) {
        if (state.kind !== "sleeping") continue;
        const row = j.sql("SELECT * FROM intents WHERE task=?", record.id)[0];
        if (!row) continue;
        j.commit((s, append) => propose(s, append, row, this.services));
        c = j.state.turn.call;
        break;
      }
    }
    if (!c || (c.requestId && !c.answer)) return;
    if (!c.reply && c.answer?.kind === "text") c.reply = result(c.answer.text);
    if (!c.reply && c.answer?.allow === false) c.reply = result("Permission denied", true);
    if (!c.reply) return this.#dispatch(c);
    await this.pi.signal(c.task, ready, "result", JSON.stringify(c.reply), context);
    j.commit((s) => {
      j.sql("DELETE FROM intents WHERE task=?", c.task);
      delete s.turn.call;
    });
  }

  // Never hold the command queue across provider I/O. Persist start before
  // dispatch and a command receipt before publishing its changes. After
  // eviction only reconciliation or publication can run, never start again.
  #dispatch(c) {
    if (this.#busy || c.retry > Date.now()) return;
    const service = this.services[c.service];
    const phase = c.publication ? "publish" : c.started ? "reconcile" : "start";
    if (!c.started) {
      this.journal.commit((s, append) => {
        s.turn.call.started = true;
        append({ kind: "toolStarted", callId: c.callId });
      });
    }
    this.#busy = true;
    const work = async () => {
      let receipt;
      try {
        if (phase === "start" && (await service?.authorized(c)) !== true)
          receipt = { state: "failed", text: "Original grant unavailable" };
        else receipt = await service?.[phase]?.(c);
      } catch {
        if (phase === "publish") receipt = { state: "retry" };
      }
      await this.#serial(async () => {
        this.#busy = false;
        if (this.#stopping) return;
        this.journal.commit((s, append) => {
          if (receipt?.state === "retry") {
            s.turn.call.retry = Date.now() + 1000;
            return;
          }
          delete s.turn.call.retry;
          finish(s, append, receipt);
        });
        await this.#advance();
      });
    };
    this.background(work());
  }
}

function terminal(turn, status, settings) {
  if (turn.cancel) return { kind: "cancelled" };
  const failed = (message) => ({ kind: "failed", message });
  if (turn.uncertain) return failed("Operation outcome unknown. Check the original receipt.");
  if (turn.changedOutput || turn.partial) return failed("Model revised streamed output.");
  if (turn.missedSteer) return failed("Turn finished before steering input reached the model.");
  if (turn.truncated) return failed("Model output limit reached.");
  if (status.status === "done") return { kind: "completed" };
  return failed(turn.spent >= settings.requests ? "Request limit reached." : "Model turn failed.");
}
