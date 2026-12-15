// Test-only object. No public Worker route or deployment configuration.
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { ask, ready, result, unknown, waitingTools } from "../waits.mjs";
import { model, operation } from "./model.mjs";

const heartbeat = 60_000;

export class ThreadProbe extends DurableObject {
  #db;
  #harness;
  #root;
  #starting = 0;
  provider = model();
  now = () => Date.now();

  constructor(ctx, env) {
    super(ctx, env);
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
            if (this.#harness && !this.#starting) {
              ctx.waitUntil(this.#arm().catch(() => ctx.abort("Could not arm recovery")));
            }
          },
        },
        context,
      );
      this.#root = await this.#harness.root(context, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });
      this.#harness.resume();
      await this.#arm();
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

  async #start(operation) {
    this.#starting++;
    try {
      await this.#arm();
      return await operation();
    } finally {
      this.#starting--;
      await this.#arm();
    }
  }

  async alarm() {
    await this.#start(() => this.#harness.resume());
  }

  async submit(turnId, content) {
    const submission = await this.#start(() =>
      this.#root.submit({ type: "input", content, requestId: turnId, whenBusy: "followUp" }, context),
    );
    return submission.id;
  }

  async cancel() {
    await this.#start(() => this.#root.abort(context));
  }

  async #pending() {
    // Only a committed sleep makes an intent eligible for collection.
    const { tasks } = await this.#harness.inspect(context);
    const pending = [];
    for (const { record, state } of tasks) {
      if (state.kind !== "sleeping") continue;
      const call = await this.#db.get("SELECT * FROM calls WHERE task=?", record.id);
      if (call) pending.push({ ...call, args: JSON.parse(call.args) });
    }
    return pending;
  }

  async #signal(task, value) {
    return this.#start(() => this.#harness.signal(task, ready, "result", JSON.stringify(value), context));
  }

  async answer(task, answer) {
    const call = (await this.#pending()).find((c) => c.task === task && c.name === ask.name);
    if (!call) return "closed";
    if (typeof answer !== "string") return "invalid";
    return this.#signal(task, result(answer));
  }

  async complete(task, receipt) {
    const call = (await this.#pending()).find((c) => c.task === task && c.name === operation.name);
    if (!call) return "closed";
    if (receipt?.host !== call.args.host || receipt.key !== call.args.key) return "invalid";
    if (receipt.state === "unknown") return this.#signal(task, unknown("Operation outcome unknown"));
    if (receipt.state !== "succeeded" || typeof receipt.output !== "string") return "invalid";
    return this.#signal(task, result(receipt.output));
  }

  // A simulated Dispatcher dials the stub directly. Only Vitest sets this
  // ephemeral token. The socket cannot read the transcript or answer a person.
  fetch(request) {
    const token = this.env.PROBE_TOKEN;
    if (!token || request.headers.get("Authorization") !== "Bearer " + token) {
      return new Response(null, { status: 403 });
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response(null, { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    let request;
    try {
      request = JSON.parse(message);
    } catch {
      socket.close(1003, "Expected JSON");
      return;
    }
    if (request?.type === "pull") {
      const calls = (await this.#pending()).filter((c) => c.name === operation.name);
      socket.send(JSON.stringify(calls));
    } else if (request?.type === "complete") {
      socket.send(JSON.stringify(await this.complete(request.task, request.receipt)));
    } else {
      socket.send(JSON.stringify("invalid"));
    }
  }

  webSocketClose(socket, code) {
    if (code === 1006 || socket.readyState === WebSocket.CLOSED) return;
    if (code === 1005) socket.close();
    else socket.close(code);
  }

  // Inspect committed history, independent of the current Pi live window.
  async read(after = 0) {
    const pending = await this.#pending();
    const { items } = await this.#root.entries(
      { order: "ascending", minEntryId: after + 1 },
      64,
      undefined,
      context,
    );
    return { pending, entries: items.map(({ id, model }) => ({ id, model })), wake: this.#harness.wake() };
  }
}
