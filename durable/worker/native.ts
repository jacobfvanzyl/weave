import type { Frame } from "../../protocol/thread/v2.ts";
import type { Env } from "./bridge.ts";
// Native-only, separately provisioned workerd test placement. Neither the
// Host v3 grant nor a client connection selects the protocol or provider.
import { DurableObject } from "cloudflare:workers";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Thread } from "../native/thread.ts";
import { fixtures, grant } from "../native/fixture.ts";
import { authenticate, forObject, upgrade } from "./bridge.ts";
export { default } from "./bridge.ts";

// Sockets can outlive the JS instance. Keep the last sent watermark with
// each socket so the first publication after hibernation covers any gap.
function send(socket: WebSocket, frame: Frame) {
  socket.send(JSON.stringify(frame));
  if (frame.body.kind === "state") {
    const state = socket.deserializeAttachment();
    socket.serializeAttachment({ ...state, head: frame.body.head });
  }
}

export class NativeThread extends DurableObject<Env> {
  #thread!: Thread;
  #env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#env = forObject(ctx, env);
    const store = ctx.storage;
    ctx.blockConcurrencyWhile(async () => {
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
        services: fixtures,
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
  setHome(id: string | null) {
    return this.#thread.setHome(id);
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
        // This fixture has no Host operations. A collector can wait but
        // cannot submit native commands or read the journal.
        if (state === "ready" && frame.type === "pull") return socket.send(JSON.stringify({ type: "idle" }));
        return socket.close(1008, "Client grant required");
      }
      await this.#thread.receive(frame, {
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
