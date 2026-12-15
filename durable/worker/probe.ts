import type { Conversation, EntryId, TaskId } from "@earendil-works/pi-durable";
import type { Env } from "./bridge.ts";
export type Pending = { task: TaskId; name: string; args: Record<string, string> };
// Local Workers runtime with a scripted provider. No deployment configuration.
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { ask, ready, result, unknown, waitingTools } from "../waits.ts";
import { model, operation } from "./model.ts";
import { ClientThread } from "./thread.ts";
import { authenticate, forObject, upgrade } from "./bridge.ts";
export { default } from "./bridge.ts";

const heartbeat = 60_000;
const mutations = new Set([
  "turn/start",
  "turn/cancel",
  "queue/add",
  "queue/resume",
  "queue/remove",
  "pending/answer",
  "thread/close",
]);

export class ThreadProbe extends DurableObject<Env> {
  #db!: DurableObjectSqliteDatabase;
  #harness!: Harness;
  #root!: Conversation;
  #starting = 0;
  #clients?: ClientThread;
  #grant: Env;
  #tail = Promise.resolve();
  provider;
  now = () => Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#grant = env = forObject(ctx, env);
    this.provider = model(env.BUILD_HOST);
    ctx.blockConcurrencyWhile(async () => {
      // Cover eviction during recovery without postponing an existing deadline.
      const prior = await ctx.storage.getAlarm();
      await ctx.storage.setAlarm(Math.min(prior ?? Infinity, Date.now() + heartbeat));
      this.#db = new DurableObjectSqliteDatabase(ctx.storage);
      await this.#db.exec(
        "CREATE TABLE IF NOT EXISTS calls (task INTEGER PRIMARY KEY, name TEXT, args TEXT)",
      );
      const storage = await SqliteStorage.open(this.#db, { prefix: "pi_" });
      const registry = waitingTools([operation], (task, name, args) =>
        this.#db.run("INSERT OR IGNORE INTO calls VALUES (?,?,?)", task, name, JSON.stringify(args)),
      );
      this.#harness = await Harness.open(
        storage,
        {
          models: this.provider.models,
          registry,
          settings: { toolExecution: "sequential", retry: { maxRetries: 1, baseDelayMs: 30_000 } },
          now: () => this.now(),
          onWake: () => {
            // Opening the root can wake Pi before the client journal exists.
            // The explicit settle below picks up those wakes after recovery.
            if (this.#root && !this.#starting) {
              ctx.waitUntil(this.#serial(() => this.#settle()));
            }
          },
        },
        context,
      );
      this.#root = await this.#harness.root(context, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });
      if (env.CLIENT_SECRET && ctx.id.equals(env.THREADS.idFromName(env.THREAD_ID))) {
        this.#clients = new ClientThread(ctx, env.THREAD_ID, env.placement);
      }
      if (this.#clients?.state.cancel) await this.#abort();
      this.#harness.resume();
      await this.#serial(() => this.#settle());
    });
  }

  // A sleeping tool needs either its absolute deadline or an external signal.
  // While admitting work, keep a recovery alarm even before Pi reports active.
  #arm() {
    const { active, at } = this.#harness.wake();
    const recovery = active || this.#starting ? Date.now() + heartbeat : Infinity;
    const when = Math.min(recovery, at ?? Infinity);
    return Number.isFinite(when) ? this.ctx.storage.setAlarm(when) : this.ctx.storage.deleteAlarm();
  }

  // Serialize short transitions, never the lifetime of a Pi run. An alarm,
  // collector and two people can all arrive at the same sleeping task.
  #serial<T>(work: () => T | Promise<T>) {
    const done = this.#tail.then(work);
    this.#tail = done.then(
      () => {},
      () => this.ctx.abort("Could not settle Thread"),
    );
    return done;
  }

  async #settle() {
    await this.#clients?.advance({
      submit: (requestId, content) => this.#submit(requestId, content),
      answer: (task, value) => this.#deliver(task, value),
      abort: () => this.#abort(),
      status: async (id) => (await this.#harness.submission(id, context))!.status(context),
      read: (after) => this.read(after),
    });
    await this.#arm();
    if (!this.#starting && !this.#harness.wake().active) await this.#publish();
  }

  async #start<T>(operation: () => T | Promise<T>) {
    this.#starting++;
    try {
      await this.#arm();
      return await operation();
    } finally {
      this.#starting--;
      await this.#settle();
    }
  }

  async alarm() {
    await this.#serial(() => this.#start(() => this.#harness.resume()));
  }

  #submit(requestId: string, content: string) {
    return this.#root.submit({ type: "input", content, requestId, whenBusy: "followUp" }, context);
  }

  async submit(turnId: string, content: string) {
    const submission = await this.#start(() => this.#submit(turnId, content));
    return submission.id;
  }

  async cancel() {
    await this.#start(() => this.#abort());
  }

  async #abort() {
    const following = this.ctx.getWebSockets().filter((s) => s.deserializeAttachment()?.task);
    await this.#root.abort(context);
    // Release a collector following a long job so the next turn needn't wait
    // for its receipt. Aborting a turn does not kill an already accepted job.
    for (const socket of following) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, "Wait cancelled");
    }
  }

  async #pending() {
    // Only a committed sleep makes an intent eligible for collection.
    const { tasks } = await this.#harness.inspect(context);
    const pending: Pending[] = [];
    for (const { record, state } of tasks) {
      if (state.kind !== "sleeping") continue;
      const call = await this.#db.get<{ name: string; args: string }>(
        "SELECT * FROM calls WHERE task=?",
        record.id,
      );
      if (call) pending.push({ task: record.id, name: call.name, args: JSON.parse(call.args) });
    }
    return pending;
  }

  async #signal(task: TaskId, value: ReturnType<typeof result>) {
    return this.#start(() => this.#harness.signal(task, ready, "result", JSON.stringify(value), context));
  }

  async answer(task: TaskId, answer: string | null) {
    return this.#start(() => this.#deliver(task, answer));
  }

  async #deliver(task: TaskId, answer: string | null) {
    const call = (await this.#pending()).find((c) => c.task === task && c.name === ask.name);
    if (!call) return "closed";
    if (answer !== null && typeof answer !== "string") return "invalid";
    return this.#harness.signal(
      task,
      ready,
      "result",
      JSON.stringify(answer === null ? result("Question dismissed", true) : result(answer)),
      context,
    );
  }

  async complete(
    task: TaskId,
    receipt: { host: string; key: string; name: string; state: string; output?: string; truncated?: boolean },
  ) {
    const call = (await this.#pending()).find((c) => c.task === task && c.name === operation.name);
    if (!call) return "closed";
    if (receipt?.host !== call.args.host || receipt.key !== call.args.key || receipt.name !== call.args.name)
      return "invalid";
    switch (receipt.state) {
      case "unknown":
        this.#clients?.uncertain();
        return this.#signal(task, unknown("Operation outcome unknown"));
      case "refused":
        return this.#signal(task, result("Operation refused", true));
      case "succeeded":
      case "failed":
      case "cancelled": {
        if (typeof receipt.output !== "string") return "invalid";
        const text = receipt.output + (receipt.truncated ? "\n[output truncated]" : "");
        return this.#signal(
          task,
          receipt.state === "succeeded" ? result(text) : result(`Operation ${receipt.state}: ${text}`, true),
        );
      }
      default:
        return "invalid";
    }
  }

  fetch(request: Request) {
    return upgrade(this.ctx, this.#grant, request);
  }

  // One outstanding pull per authenticated socket. Register before checking
  // SQLite, so a concurrent submission cannot fall between check and sleep.
  async #publish() {
    const waiting = this.ctx.getWebSockets().filter((s) => s.deserializeAttachment() === "waiting");
    if (!waiting.length) return;
    if (this.#grant.placement && this.#clients?.state.closed) {
      for (const socket of waiting) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        socket.serializeAttachment("ready");
        socket.send(JSON.stringify({ type: "closed" }));
      }
      return;
    }
    const call = (await this.#pending()).find((c) => c.name === operation.name);
    if (!call) return;
    for (const socket of waiting) {
      if (socket.readyState !== WebSocket.OPEN || socket.deserializeAttachment() !== "waiting") continue;
      socket.serializeAttachment({ task: call.task });
      socket.send(JSON.stringify({ type: "operation", task: call.task, args: call.args }));
    }
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    let request;
    try {
      if (typeof message !== "string" || message.length > 128 * 1024) throw new Error();
      request = JSON.parse(message);
    } catch {
      return socket.close(1003, "Expected JSON");
    }
    const state = socket.deserializeAttachment();
    if (state?.nonce) return authenticate(socket, this.#grant, state, request);
    if (state?.client) {
      const handle = () => this.#clients!.message(socket, request);
      return this.#serial(() => (mutations.has(request?.method) ? this.#start(handle) : handle()));
    }
    if (state !== "ready" && !state?.task) return socket.close(1008, "Unexpected request");
    if (request?.type === "pull") {
      return this.#serial(async () => {
        socket.serializeAttachment("waiting");
        await this.#publish();
        if (socket.deserializeAttachment() === "waiting") socket.send(JSON.stringify({ type: "idle" }));
      });
    }
    if (request?.type === "complete") {
      const status = await this.#serial(() => this.complete(request.task, request.receipt));
      if (status === "delivered" || status === "closed") {
        socket.serializeAttachment("ready");
        socket.send(JSON.stringify({ type: "ack" }));
        return;
      }
    }
    socket.close(1008, "Invalid operation request");
  }

  webSocketClose(socket: WebSocket, code: number) {
    if (socket.deserializeAttachment()?.attached) this.#clients!.changed();
    if (code === 1006 || socket.readyState === WebSocket.CLOSED) return;
    if (code === 1005) socket.close();
    else socket.close(code);
  }

  // Private test observation. Never exposed on the operations route.
  collectorWaiting() {
    return this.ctx.getWebSockets().some((s) => s.deserializeAttachment() === "waiting");
  }

  // Inspect committed history, independent of the current Pi live window.
  async read(after = 0) {
    const pending = await this.#pending();
    const { items } = await this.#root.entries(
      { order: "ascending", minEntryId: (after + 1) as EntryId },
      64,
      undefined,
      context,
    );
    return { pending, entries: items.map(({ id, model }) => ({ id, model })), wake: this.#harness.wake() };
  }
}
