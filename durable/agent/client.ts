import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import type { Action, Body, Frame } from "../../protocol/thread/v2.ts";
import { Transcript, type Batch } from "../ag-ui/transcript.ts";
import type { Thread } from "../native/thread.ts";
import type { Limits, account } from "./account.ts";
import { endpoint, read, write, type Request } from "./wire.ts";

type Reply = Extract<Body, { kind: "accepted" | "rejected" }>;
type Review = NonNullable<Awaited<ReturnType<Thread["reviewOperation"]>>>;
type Status = ReturnType<ReturnType<typeof account>["status"]> & { threads: number; unhealthy: string[] };
type Listing = Limits & {
  id: string;
  path: string;
  activity: string;
  updated: number;
  title: string | null;
  readOnly: boolean;
};

// The automated trial and interactive CLI both use this client. The same
// in-memory Transcript can move to a new socket, preserving its batch cursor.
export async function connect(path: string) {
  const socket = createConnection(endpoint(path));
  await once(socket, "connect");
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
  async function command(turnId: string, action: Action, key: string = randomUUID()) {
    if (!current) throw Error("Attach first");
    const generation = current.state.head.generation;
    const body: Body = { kind: "command", generation, turnId, key, action };
    const frame: Frame = { protocol: "weave.thread.v2", threadId: current.threadId, body };
    await call({ kind: "frame", frame });
    const receipt = replies.get(key);
    replies.delete(key);
    if (!receipt) throw Error("Missing command receipt");
    return receipt;
  }
  return {
    done,
    close: () => socket.destroy(),
    status: () => call<Status>({ kind: "status" }),
    list: () => call<Listing[]>({ kind: "list" }),
    usage: () => call<Awaited<ReturnType<Thread["usage"]>>>({ kind: "usage" }),
    create: (path: string, config: Partial<Limits> = {}, readOnly = false, key: string = randomUUID()) =>
      call<string>({ kind: "create", path, config, readOnly, key }),
    async attach(view: Transcript, onBatch?: (batch: Batch) => void) {
      if (current && current !== view) throw Error("One Thread per connection");
      current = view;
      update = onBatch;
      await call({ kind: "frame", frame: current.attach() });
      return current.state;
    },
    review: (requestId: string) => call<Review | null>({ kind: "review", requestId }),
    command,
    submit: (text: string, id: string = randomUUID()) =>
      command(id, { kind: "submit", prompt: [{ kind: "text", text }] }, id),
  };
}

export type Client = Awaited<ReturnType<typeof connect>>;
