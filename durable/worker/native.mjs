// Native-only, separately provisioned workerd test placement. Neither the
// Host v3 grant nor a client connection selects the protocol or provider.
import { DurableObject } from "cloudflare:workers";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Thread } from "../native/thread.mjs";
import { fixtures, grant } from "../native/fixture.mjs";
import { authenticate, forObject, upgrade } from "./bridge.mjs";
export { default } from "./bridge.mjs";

export class NativeThread extends DurableObject {
  #thread;
  #env;

  constructor(ctx, env) {
    super(ctx, env);
    this.#env = forObject(ctx, env);
    const store = ctx.storage;
    ctx.blockConcurrencyWhile(async () => {
      if (!ctx.id.equals(env.THREADS.idFromName(this.#env.THREAD_ID))) throw Error("Unknown Thread");
      const prior = await store.getAlarm();
      await store.setAlarm(Math.min(prior ?? Infinity, Date.now() + 60000));
      const storage = await openDurableObjectSqliteStorage(store, { prefix: "native_pi_" });
      this.#thread = await Thread.open({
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
                socket.send(JSON.stringify(frame));
              } catch {
                socket.close(1011, "Reattach");
              }
            }
          }
        },
      });
    });
  }

  fetch(request) {
    return upgrade(this.ctx, this.#env, request);
  }
  alarm() {
    return this.#thread.wake();
  }
  setHome(id) {
    return this.#thread.setHome(id);
  }
  grantTree(id) {
    return this.#thread.grantTree(id);
  }
  sessionEnded(id) {
    return this.#thread.sessionEnded(id);
  }
  closeThread() {
    return this.#thread.closeThread();
  }

  async webSocketMessage(socket, message) {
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
        attach: (attached) => socket.serializeAttachment({ client: true, attached }),
        send: (f) => socket.send(JSON.stringify(f)),
      });
    } catch {
      socket.close(1008, "Invalid Thread request");
    }
  }

  webSocketClose(socket, code) {
    if (code === 1006 || socket.readyState === WebSocket.CLOSED) return;
    if (code === 1005) socket.close();
    else socket.close(code);
  }
}
