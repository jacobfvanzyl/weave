import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { Action, Body, Cursor, Frame } from "../../protocol/thread/v2.ts";
import { Transcript, type Batch } from "../ag-ui/transcript.ts";
import type { Thread } from "../native/thread.ts";
import type { Inference } from "../native/types.ts";
import type { Limits, account } from "./account.ts";
import { endpoint, read, write, type Detail, type Request } from "./wire.ts";

type Reply = Extract<Body, { kind: "accepted" | "rejected" }>;
type Review = NonNullable<Awaited<ReturnType<Thread["reviewOperation"]>>>;
type Status = ReturnType<ReturnType<typeof account>["status"]> & {
  owner: string;
  threads: number;
  unhealthy: string[];
};
export type Listing = Limits & {
  model?: string;
  id: string;
  path: string;
  activity: string;
  updated: number;
  title: string | null;
  readOnly: boolean;
  yolo: boolean;
};

// The user service may still be reopening journals immediately after start.
// Retry only the initial connection, before any command has gone on the wire.
async function dial(path: string, signal?: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    try {
      signal?.throwIfAborted();
      const socket = createConnection({ path: endpoint(path), signal });
      await once(socket, "connect");
      return socket;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 6 || (code !== "ENOENT" && code !== "ECONNREFUSED")) throw error;
      await delay(40 * 2 ** attempt, undefined, { signal });
    }
  }
}

// The automated trial and interactive CLI both use this client. The same
// in-memory Transcript can move to a new socket, preserving its batch cursor.
export async function connect(path: string, expectedOwner?: string, signal?: AbortSignal) {
  const socket = await dial(path, signal);
  const pending = new Map<number, PromiseWithResolvers<unknown>>();
  const replies = new Map<string, Reply>();
  let seq = 0,
    current: Transcript | undefined;
  let update: ((batch: Batch) => void) | undefined;
  const done = (async () => {
    try {
      for await (const message of read(socket, 8 * 1024 * 1024)) {
        if (message.frame) {
          if (!current) throw Error();
          const frame = message.frame as Frame;
          const batch = current.receive(frame);
          const body = frame.body;
          if (body.kind === "accepted" || body.kind === "rejected") replies.set(body.key, body);
          if (batch) update?.(batch);
          continue;
        }
        const result = pending.get(message.seq);
        if (!result) throw Error();
        pending.delete(message.seq);
        if (message.error) result.reject(Error(message.error));
        else result.resolve(message.value);
      }
    } catch {
      // A partial batch is not a cursor. Never resend a command on disconnect.
    } finally {
      socket.destroy();
      for (const req of pending.values())
        req.reject(Error("Lost connection. Reattach to verify the receipt."));
      pending.clear();
    }
  })();
  function call<T>(request: Request) {
    if (socket.destroyed) return Promise.reject<T>(Error("Connection closed"));
    const result = Promise.withResolvers<unknown>();
    pending.set(++seq, result);
    write(socket, { seq, request });
    return result.promise as Promise<T>;
  }
  async function command(turnId: string, action: Action, key: string = randomUUID(), queuedOnly = false) {
    if (!current) throw Error("Attach first");
    const generation = current.state.head.generation;
    const body: Body = { kind: "command", generation, turnId, key, action };
    const frame: Frame = { protocol: "weave.thread.v2", threadId: current.threadId, body };
    await call({ kind: "frame", frame, queuedOnly });
    const receipt = replies.get(key);
    replies.delete(key);
    if (!receipt) throw Error("Missing command receipt");
    return receipt;
  }
  const status = () => call<Status>({ kind: "status" });
  if (expectedOwner !== undefined) {
    const timeout = setTimeout(() => socket.destroy(), 8000);
    try {
      if (!expectedOwner || (await status()).owner !== expectedOwner)
        throw Error("Unexpected Weave Agent installation");
    } catch (e) {
      socket.destroy();
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }
  return {
    done,
    close: () => {
      socket.destroy();
    },
    status,
    list: () => call<Listing[]>({ kind: "list" }),
    usage: () => call<Awaited<ReturnType<Thread["usage"]>>>({ kind: "usage" }),
    modelOptions: () => call<Awaited<ReturnType<Thread["modelOptions"]>>>({ kind: "modelOptions" }),
    chooseModel: (generation: string, revision: number, choice: Inference) =>
      call<Awaited<ReturnType<Thread["chooseModel"]>>>({ kind: "chooseModel", generation, revision, choice }),
    chooseOutput: (generation: string, revision: number, output: number) =>
      call<Awaited<ReturnType<Thread["chooseOutput"]>>>({
        kind: "chooseOutput",
        generation,
        revision,
        output,
      }),
    create: (
      path: string,
      { review, ...config }: Partial<Limits> & { review?: boolean } = {},
      readOnly = false,
      key: string = randomUUID(),
    ) => call<string>({ kind: "create", path, config, readOnly, review, key }),
    async attach(view: Transcript, onBatch?: (batch: Batch) => void) {
      if (current && current !== view) throw Error("One Thread per connection");
      current = view;
      update = onBatch;
      await call({ kind: "frame", frame: current.attach() });
      return current.state;
    },
    review: (requestId: string) => call<Review | null>({ kind: "review", requestId }),
    inspect: (cursor: Cursor) => call<Detail | null>({ kind: "inspect", cursor }),
    receipt: (generation: string, key: string, hash: string) =>
      call<Awaited<ReturnType<Thread["receipt"]>>>({ kind: "receipt", generation, key, hash }),
    command,
    submit: (text: string, id: string = randomUUID()) =>
      command(id, { kind: "submit", prompt: [{ kind: "text", text }] }, id),
  };
}

export type Client = Awaited<ReturnType<typeof connect>>;
