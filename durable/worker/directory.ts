import { DurableObject } from "cloudflare:workers";
import type { DirectoryReply, DirectoryRequest } from "../../protocol/thread/v2.ts";
import type { Env } from "./bridge.ts";
import { authenticate, upgrade } from "./bridge.ts";
import { processPort } from "../processes/binding.ts";

export type NativeEnv = Env & {
  DIRECTORY_ID?: string;
  PROCESSES?: Fetcher;
  DIRECTORIES: DurableObjectNamespace<ThreadDirectory>;
};

export type Parent = { threadId: string; generation: string };
type Row = { id: string; parent: string; generation: string; instructions: string | null };
export const directory = (env: NativeEnv) => env.DIRECTORIES.getByName(env.DIRECTORY_ID!);

class ReservationError extends Error {}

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
    // A Bot is an immutable name and instructions on a reserved Thread.
    // No second identity, queue, timer, or copy of the conversation.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS named_threads (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id), name TEXT UNIQUE COLLATE NOCASE NOT NULL,
      instructions TEXT NOT NULL)`);
  }

  lookup(objectId: string) {
    return (
      this.ctx.storage.sql
        .exec<Row>(
          `SELECT id,parent,generation,instructions FROM threads
          LEFT JOIN named_threads ON thread_id=id WHERE object_id=?`,
          objectId,
        )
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
    return this.#reserve(key, parent?.threadId ?? "", parent?.generation ?? "");
  }

  #reserve(key: string, parent: string, scope: string) {
    if (!key.trim() || key.length > 256 || /[\u0000-\u001f]/.test(key))
      throw new ReservationError("Invalid creation key");
    const sql = this.ctx.storage.sql;
    const args = [parent, scope, key];
    const prior = sql
      .exec("SELECT id FROM threads WHERE parent=? AND generation=? AND request=?", ...args)
      .toArray()[0];
    if (prior) return String(prior.id);
    // Keep the complete inventory inside one bounded response for this placement.
    if (Number(sql.exec("SELECT COUNT(*) AS n FROM threads").one().n) >= 4096)
      throw new ReservationError("Directory full");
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

  #bot(key: string, name: string, instructions: string) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(name) || /^wt-/i.test(name))
      throw new ReservationError(
        "Use a Bot name of up to 48 letters, digits, underscores or hyphens, starting with a letter. The wt- prefix is reserved.",
      );
    if (instructions.length > 2048)
      throw new ReservationError("Bot instructions are limited to 2048 characters.");
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const threadId = this.#reserve(key, "", "bot");
      const prior = sql
        .exec("SELECT name,instructions FROM named_threads WHERE thread_id=?", threadId)
        .toArray()[0];
      if (prior) {
        if (prior.name !== name || prior.instructions !== instructions)
          throw new ReservationError("Bot creation key conflict.");
      } else {
        if (sql.exec("SELECT 1 FROM named_threads WHERE name=?", name).toArray().length)
          throw new ReservationError("Bot name already reserved.");
        sql.exec("INSERT INTO named_threads VALUES(?,?,?)", threadId, name, instructions);
      }
      return { threadId, name };
    });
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
        const owns = !!this.ctx.storage.sql
          .exec("SELECT 1 FROM threads WHERE id=?", request.threadId)
          .toArray().length;
        return socket.send(JSON.stringify({ type: "ownership", owns }));
      }
      const input: DirectoryRequest = request;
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
      if (input.kind === "list" && fields === 1) return send({ kind: "list", threadIds: this.list() });
      if (input.kind === "bots" && fields === 1) {
        const bots = this.ctx.storage.sql
          .exec<{ threadId: string; name: string }>(
            "SELECT thread_id AS threadId,name FROM named_threads ORDER BY name",
          )
          .toArray();
        return send({ kind: "bots", bots });
      }
      if (
        input.kind === "createBot" &&
        fields === 4 &&
        typeof input.key === "string" &&
        typeof input.name === "string" &&
        typeof input.instructions === "string"
      ) {
        try {
          const bot = this.#bot(input.key, input.name, input.instructions);
          return send({ kind: "bot", key: input.key, bot });
        } catch (error) {
          return send({
            kind: "error",
            message: error instanceof ReservationError ? error.message : "Cannot name Thread",
          });
        }
      }
      if (
        (input.kind === "create" || input.kind === "run") &&
        fields === 2 &&
        typeof input.key === "string"
      ) {
        try {
          return send({
            kind: "created",
            key: input.key,
            threadId: this.#reserve(input.key, "", input.kind === "run" ? "run" : ""),
          });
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
