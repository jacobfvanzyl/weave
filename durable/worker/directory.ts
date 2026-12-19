import { DurableObject } from "cloudflare:workers";
import type { Cursor, DirectoryReply, DirectoryRequest } from "../../protocol/thread/v2.ts";
import type { OverviewUpdate } from "../native/types.ts";
import type { Env } from "./bridge.ts";
import { authenticate, upgrade } from "./bridge.ts";
import { processPort } from "../native/process-binding.ts";

export type NativeEnv = Env & {
  DIRECTORY_ID?: string;
  PROCESSES?: Fetcher;
  DIRECTORIES: DurableObjectNamespace<ThreadDirectory>;
};

import { openDirectory, type Parent } from "../native/directory.ts";
import { capabilities } from "../native/templates.ts";
import { grant } from "../native/fixture.ts";
import type { NativeThread } from "./native.ts";
export type { Parent };
export const directory = (env: NativeEnv) => env.DIRECTORIES.getByName(env.DIRECTORY_ID!);

export class ThreadDirectory extends DurableObject<NativeEnv> {
  #db: ReturnType<typeof openDirectory>;
  constructor(ctx: DurableObjectState, env: NativeEnv) {
    super(ctx, env);
    if (!env.DIRECTORY_ID || !ctx.id.equals(env.DIRECTORIES.idFromName(env.DIRECTORY_ID)))
      throw Error("Unknown directory");
    this.#db = openDirectory(
      (q, ...params) => ctx.storage.sql.exec(q, ...params).toArray(),
      (fn) => ctx.storage.transactionSync(fn),
      (id) => env.THREADS.idFromName(id).toString(),
      capabilities(
        grant().settings,
        [
          "weave_ask",
          "weave_wait_until",
          "weave_list",
          "weave_read",
          "weave_search",
          "weave_edit",
          "weave_diff",
          "weave_history",
          "weave_shell",
          "weave_api",
          "mcp_sample",
          ...(env.PROCESSES ? ["weave_terminal"] : []),
        ],
        { environment: "test", compute: "small" },
      ),
    );
  }

  lookup(id: string) {
    return this.#db.lookup(id);
  }
  report(id: string, head: Cursor, summary: OverviewUpdate) {
    this.#db.report(id, head, summary);
  }
  standing(id: string, turn: string) {
    return this.#db.standing(id, turn);
  }
  list(parent?: Parent) {
    return this.#db.list(parent);
  }
  create(key: string, parent?: Parent, template?: string) {
    return this.#db.create(key, parent, template);
  }
  resolve(id: string) {
    return this.#db.resolve(id);
  }

  fetch(request: Request) {
    return upgrade(this.ctx, this.env, request, true);
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      if (typeof message !== "string" || message.length > 16 * 1024) throw Error();
      const request = JSON.parse(message);
      const state = socket.deserializeAttachment();
      if (state?.nonce) return authenticate(socket, this.env, state, request);
      if (!state?.directory) throw Error();
      const send = (reply: DirectoryReply) => socket.send(JSON.stringify(reply));
      const fields = Object.keys(request).length;
      if (request.kind === "owns" && fields === 2 && typeof request.threadId === "string") {
        const owns = this.#db.owns(request.threadId);
        return socket.send(JSON.stringify({ type: "ownership", owns }));
      }
      const input: DirectoryRequest = request;
      if (input.kind === "turnIntoBot")
        return send(
          await this.#db.promote(input, (id) =>
            (this.env.THREADS.getByName(id) as DurableObjectStub<NativeThread>).promotionPoint(),
          ),
        );
      if (input.kind === "process" && fields === 2) {
        if (!this.env.PROCESSES) return send({ kind: "error", message: "Process service unavailable" });
        try {
          const result = await processPort(this.env.PROCESSES).person(input.action);
          return send({ kind: "process", result });
        } catch (error) {
          return send({
            kind: "error",
            message: error instanceof Error ? error.message : "Process request failed",
          });
        }
      }
      return send(this.#db.handle(input, !!this.env.PROCESSES));
    } catch {
      socket.close(1008, "Invalid directory request");
    }
  }

  webSocketClose(socket: WebSocket, code: number) {
    if (code !== 1006 && socket.readyState !== WebSocket.CLOSED) socket.close();
  }
}
