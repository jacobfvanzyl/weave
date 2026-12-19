import type { Frame } from "../../protocol/thread/v2.ts";
import type { Env } from "./bridge.ts";
// Native-only, separately provisioned workerd test placement. Neither the
// Host v3 grant nor a client connection selects the protocol or provider.
import { DurableObject } from "cloudflare:workers";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Thread } from "../native/thread.ts";
import { connectedFixtures, grant } from "../native/fixture.ts";
import { filesOnly } from "../native/selection.ts";
import bridge, { authenticate, forObject, upgrade } from "./bridge.ts";
import { children } from "./children.ts";
import { processPort } from "../native/process-binding.ts";
import { processTools } from "../native/processes.ts";
import { control, unavailable, type ChildOperation } from "../native/children.ts";
import { directory, type NativeEnv, type Parent } from "./directory.ts";
import { botOptions } from "../native/directory.ts";
export { ThreadDirectory } from "./directory.ts";

export default {
  async fetch(request: Request, env: NativeEnv) {
    if (!env.DIRECTORY_ID) return bridge.fetch(request, env);
    const url = new URL(request.url);
    const missing = () => new Response(null, { status: 404 });
    if (request.method !== "GET" || url.search || env.PLACEMENTS || env.DIRECTORY_ID !== env.THREAD_ID)
      return missing();
    if (url.pathname === `/v1/threads/${env.DIRECTORY_ID}/directory`) return directory(env).fetch(request);
    const id = /^\/v1\/threads\/(wt-d_[A-Za-z0-9_-]{20})\/client$/.exec(url.pathname)?.[1];
    if (!id || !(await directory(env).lookup(env.THREADS.idFromName(id).toString()))) return missing();
    return env.THREADS.getByName(id).fetch(request);
  },
};

// Sockets can outlive the JS instance. Keep the last sent watermark with
// each socket so the first publication after hibernation covers any gap.
function send(socket: WebSocket, frame: Frame) {
  socket.send(JSON.stringify(frame));
  if (frame.body.kind === "state") {
    const state = socket.deserializeAttachment();
    socket.serializeAttachment({ ...state, head: frame.body.head });
  }
}

export class NativeThread extends DurableObject<NativeEnv> {
  #thread!: Thread;
  #parent?: Parent;
  #env: Env;

  constructor(ctx: DurableObjectState, env: NativeEnv) {
    super(ctx, env);
    this.#env = forObject(ctx, env);
    const store = ctx.storage;
    ctx.blockConcurrencyWhile(async () => {
      const row = env.DIRECTORY_ID ? await directory(env).lookup(ctx.id.toString()) : null;
      if (env.DIRECTORY_ID) {
        if (!row) throw Error("Unreserved Thread");
        this.#env = { ...env, THREAD_ID: row.id };
        if (row.parent) this.#parent = { threadId: row.parent, generation: row.generation };
      }
      if (!ctx.id.equals(env.THREADS.idFromName(this.#env.THREAD_ID))) throw Error("Unknown Thread");
      if (store.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native'").toArray().length)
        throw Error("Thread v1 is read-only. Provision a new object for v2.");
      const prior = await store.getAlarm();
      await store.setAlarm(Math.min(prior ?? Infinity, Date.now() + 60000));
      const storage = await openDurableObjectSqliteStorage(store, { prefix: "native_pi_" });
      const heads = ctx
        .getWebSockets()
        .map((socket) => socket.deserializeAttachment())
        .filter((s) => s?.attached && s.head)
        .map((s) => s.head);
      this.#thread = await Thread.open({
        resumeAfter: heads.sort((a, b) => a.entryId - b.entryId)[0],
        storage,
        placement: "worker",
        threadId: this.#env.THREAD_ID,
        grant: grant(),
        ...(row ? botOptions(row, (turn) => directory(env).standing(row.id, turn)) : {}),
        report: row ? (head, summary) => directory(env).report(row.id, head, summary) : undefined,
        resources: { environment: "test", compute: "small" },
        initialTemplate: row?.template,
        resolveTemplate: row ? (id) => directory(env).resolve(id) : undefined,
        related: row
          ? async (generation) => ({
              parent: row.parent || null,
              children: await directory(env).list({ threadId: row.id, generation }),
            })
          : undefined,
        services: async (sql, atomic, caller) => ({
          ...(await connectedFixtures(sql, atomic, caller)),
          // The optional machine Process fixture has its own unrelated tree.
          ...(env.PROCESSES
            ? {
                resources: () =>
                  ["a", "b"].map((tree) => filesOnly(tree, tree, "Project " + tree.toUpperCase(), "src")),
              }
            : {}),
          children: row && !row.parent ? children(env, row.id) : undefined,
          processes: row && env.PROCESSES ? processTools(processPort(env.PROCESSES), row.id) : undefined,
        }),
        sql: (query, ...args) => store.sql.exec(query, ...args).toArray(),
        atomic: (fn) => store.transactionSync(fn),
        alarm: (at) => (at === null ? store.deleteAlarm() : store.setAlarm(at)),
        background: (work) => ctx.waitUntil(work.catch(() => ctx.abort("Thread recovery required"))),
        broadcast: (frame) => {
          for (const socket of ctx.getWebSockets()) {
            if (socket.deserializeAttachment()?.attached && socket.readyState === WebSocket.OPEN) {
              try {
                send(socket, frame);
              } catch {
                socket.close(1011, "Reattach");
              }
            }
          }
        },
      });
    });
  }

  fetch(request: Request) {
    return upgrade(this.ctx, this.#env, request);
  }
  alarm() {
    return this.#thread.wake();
  }
  controlChild(parent: Parent, call: ChildOperation) {
    if (
      !this.#parent ||
      this.#parent.threadId !== parent.threadId ||
      this.#parent.generation !== parent.generation ||
      call.args.threadId !== this.#env.THREAD_ID
    )
      return unavailable();
    return control(this.#thread, call);
  }
  setHome(id: string | null) {
    return this.#thread.setHome(id);
  }
  promotionPoint() {
    return this.#thread.promotionPoint();
  }
  grantTree(id: string | null) {
    return this.#thread.grantTree(id);
  }
  sessionEnded(id: string) {
    return this.#thread.sessionEnded(id);
  }
  closeThread() {
    return this.#thread.closeThread();
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      if (typeof message !== "string" || message.length > 128 * 1024) throw Error();
      const frame = JSON.parse(message);
      const state = socket.deserializeAttachment();
      if (state?.nonce) return authenticate(socket, this.#env, state, frame);
      if (!state?.client) {
        return socket.close(1008, "Client grant required");
      }
      await this.#thread.receive(frame, {
        connection: socket,
        owner: !!this.env.DIRECTORY_ID,
        get attached() {
          return socket.deserializeAttachment()?.attached;
        },
        attach: (attached) => socket.serializeAttachment({ ...socket.deserializeAttachment(), attached }),
        send: (f) => send(socket, f),
      });
    } catch {
      socket.close(1008, "Invalid Thread request");
    }
  }

  webSocketClose(socket: WebSocket, code: number) {
    if (code === 1006 || socket.readyState === WebSocket.CLOSED) return;
    if (code === 1005) socket.close();
    else socket.close(code);
  }
}
