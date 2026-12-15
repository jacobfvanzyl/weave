import { DurableObject } from "cloudflare:workers";
import type { DirectoryReply, DirectoryRequest } from "../../protocol/thread/v2.ts";
import type { Env } from "./bridge.ts";
import { authenticate, upgrade } from "./bridge.ts";

export type NativeEnv = Env & {
  DIRECTORY_ID?: string;
  DIRECTORIES: DurableObjectNamespace<ThreadDirectory>;
};

export type Parent = { threadId: string; generation: string };
type Row = { id: string; parent: string; generation: string };
export const directory = (env: NativeEnv) => env.DIRECTORIES.getByName(env.DIRECTORY_ID!);

// A reservation, including its creator's scope, is the creation receipt.
// Only the Thread itself keeps a journal. Never recycle a closed ID.
export class ThreadDirectory extends DurableObject<NativeEnv> {
  constructor(ctx: DurableObjectState, env: NativeEnv) {
    super(ctx, env);
    if (!env.DIRECTORY_ID || !ctx.id.equals(env.DIRECTORIES.idFromName(env.DIRECTORY_ID)))
      throw Error("Unknown directory");
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY, object_id TEXT UNIQUE NOT NULL, parent TEXT NOT NULL,
      generation TEXT NOT NULL, request TEXT NOT NULL, UNIQUE(parent,generation,request))`);
  }

  lookup(objectId: string) {
    return (
      this.ctx.storage.sql
        .exec<Row>("SELECT id,parent,generation FROM threads WHERE object_id=?", objectId)
        .toArray()[0] ?? null
    );
  }

  list(parent?: Parent) {
    const sql = this.ctx.storage.sql;
    const rows = parent
      ? sql.exec(
          "SELECT id FROM threads WHERE parent=? AND generation=? ORDER BY rowid",
          parent.threadId,
          parent.generation,
        )
      : sql.exec("SELECT id FROM threads ORDER BY rowid");
    return rows.toArray().map((row) => String(row.id));
  }

  create(key: string, parent?: Parent) {
    if (!key.trim() || key.length > 256 || /[\u0000-\u001f]/.test(key)) throw Error("Invalid creation key");
    const sql = this.ctx.storage.sql;
    const args = [parent?.threadId ?? "", parent?.generation ?? "", key];
    const prior = sql
      .exec("SELECT id FROM threads WHERE parent=? AND generation=? AND request=?", ...args)
      .toArray()[0];
    if (prior) return String(prior.id);
    // Keep the complete inventory inside one bounded response for this placement.
    if (Number(sql.exec("SELECT COUNT(*) AS n FROM threads").one().n) >= 4096) throw Error("Directory full");
    const suffix = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(15))))
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    const id = "wt-d_" + suffix;
    sql.exec(
      "INSERT INTO threads VALUES(?,?,?,?,?)",
      id,
      this.env.THREADS.idFromName(id).toString(),
      ...args,
    );
    return id;
  }

  fetch(request: Request) {
    return upgrade(this.ctx, this.env, request, true);
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      if (typeof message !== "string" || message.length > 4096) throw Error();
      const request = JSON.parse(message);
      const state = socket.deserializeAttachment();
      if (state?.nonce) return authenticate(socket, this.env, state, request);
      if (!state?.directory) throw Error();
      const send = (reply: DirectoryReply) => socket.send(JSON.stringify(reply));
      const fields = Object.keys(request).length;
      if (request.kind === "owns" && fields === 2 && typeof request.threadId === "string") {
        const owns = !!this.ctx.storage.sql
          .exec("SELECT 1 FROM threads WHERE id=?", request.threadId)
          .toArray().length;
        return socket.send(JSON.stringify({ type: "ownership", owns }));
      }
      const input: DirectoryRequest = request;
      if (input.kind === "list" && fields === 1) return send({ kind: "list", threadIds: this.list() });
      if (input.kind === "create" && fields === 2 && typeof input.key === "string") {
        try {
          return send({ kind: "created", key: input.key, threadId: this.create(input.key) });
        } catch {
          return send({
            kind: "error",
            message: "Cannot reserve Thread. Check the creation key and directory capacity.",
          });
        }
      }
      throw Error();
    } catch {
      socket.close(1008, "Invalid directory request");
    }
  }

  webSocketClose(socket: WebSocket, code: number) {
    if (code !== 1006 && socket.readyState !== WebSocket.CLOSED) socket.close();
  }
}
