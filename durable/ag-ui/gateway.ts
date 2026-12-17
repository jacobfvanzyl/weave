import { z } from "zod";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { timingSafeEqual } from "node:crypto";
import { EventType as E, type AGUIEvent } from "@ag-ui/core";
import type { Body, Frame } from "../../protocol/thread/v2.ts";
import type { Channel, Open } from "./channel.ts";
import { control, nativeCommand, trusted, type Receipt, type Rights } from "./control.ts";
import { commandFor, parseInput, InputError } from "./input.ts";
import { failure, history, Run } from "./run.ts";
import { Transcript } from "./transcript.ts";

export type Grant = { rights: Rights; revoked?: AbortSignal };
export type Authorize = (bearer: string, threadId: string) => Grant | undefined;
type Command = Extract<Body, { kind: "command" }>;

export function singleThread(threadId: string, bearer: string): Authorize {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(bearer)) throw Error("Expected a random 32-byte gateway token");
  const expected = Buffer.from(bearer);
  return (candidate, id) => {
    const provided = Buffer.from(candidate);
    if (id === threadId && provided.length === expected.length && timingSafeEqual(provided, expected))
      return { rights: trusted };
  };
}

class HttpError extends Error {
  status: number;
  constructor(status: number) {
    super("Request rejected");
    this.status = status;
  }
}

async function read(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw new HttpError(415);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new HttpError(413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks)),
    );
  } catch {
    throw new HttpError(400);
  }
}

async function dispatch(view: Transcript, port: Channel, command: Command): Promise<Receipt> {
  const frame: Frame = { protocol: "weave.thread.v2", threadId: view.threadId, body: command };
  if (JSON.stringify(frame).length > 128 * 1024) throw new HttpError(413);
  port.send(frame);
  for (;;) {
    const f = await port.next();
    view.receive(f);
    if (f.body.kind === "accepted" || f.body.kind === "rejected") {
      if (f.body.key !== command.key) throw Error("Unexpected receipt");
      return f.body;
    }
  }
}

function json(res: ServerResponse, status: number, value: object) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

function stream(res: ServerResponse, signal: AbortSignal) {
  return async (events: AGUIEvent[]) => {
    signal.throwIfAborted();
    if (!res.headersSent)
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
    for (const event of events) {
      signal.throwIfAborted();
      if (!res.write("data: " + JSON.stringify(event) + "\n\n")) await once(res, "drain", { signal });
    }
  };
}

const routes = new Set([
  "/v1/threads",
  "/v1/clients",
  "/v1/ag-ui",
  "/v1/ag-ui/history",
  "/v1/ag-ui/follow",
  "/v1/threads/command",
]);

export type Create = (bearer: string, binding: string, key: string) => { threadId: string; key: string };
const creation = z.strictObject({ binding: z.string().max(48), key: z.string().min(1).max(256) });
export function gateway(
  open: Open,
  authorize: Authorize,
  create?: Create,
  client?: (token: string, raw: unknown) => object,
) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const lifetime = new AbortController();
    const stop = () => lifetime.abort();
    res.once("close", stop);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    let port: Channel | undefined;
    let revoked: AbortSignal | undefined;
    // Bound connection setup and command admission only. A long-running
    // turn may outlive every network request.
    const timer = setTimeout(stop, 20_000);
    try {
      if (req.method !== "POST" || !req.url || !routes.has(req.url)) throw new HttpError(404);
      const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (!token) throw new HttpError(401);
      const raw = await read(req);
      if (req.url === "/v1/clients") {
        if (!client) throw new HttpError(404);
        lifetime.signal.throwIfAborted();
        try {
          return json(res, 200, client(token, raw));
        } catch {
          throw new HttpError(403);
        }
      }
      if (req.url === "/v1/threads") {
        if (!create) throw new HttpError(404);
        const parsed = creation.safeParse(raw);
        if (!parsed.success) throw new HttpError(400);
        lifetime.signal.throwIfAborted();
        try {
          const result = create(token, parsed.data.binding, parsed.data.key);
          if (!authorize(token, result.threadId)) throw new HttpError(403);
          return json(res, 200, result);
        } catch {
          throw new HttpError(403);
        }
      }
      if (!raw || typeof raw !== "object" || !("threadId" in raw) || typeof raw.threadId !== "string")
        throw new HttpError(400);
      const threadId = raw.threadId;
      const grant = authorize(token, threadId);
      if (!grant || grant.revoked?.aborted) throw new HttpError(403);
      revoked = grant.revoked;
      revoked?.addEventListener("abort", stop, { once: true });
      const { signal } = lifetime;
      const current = () => {
        signal.throwIfAborted();
        const live = authorize(token, threadId);
        if (!live || live.revoked?.aborted) throw new HttpError(403);
        return live.rights;
      };
      const action = req.url === "/v1/threads/command" ? control.safeParse(raw) : null;
      if (action && !action.success) throw new HttpError(400);
      const input = action ? null : parseInput(raw);
      if (req.url !== "/v1/ag-ui" && input?.resume?.length) throw new HttpError(400);
      port = await open(threadId, signal);
      const view = new Transcript(threadId);
      port.send(view.attach());
      while (!view.receive(await port.next())) signal.throwIfAborted();
      const live = current();
      if (action?.success) {
        const c = nativeCommand(action.data, live);
        if (!c) throw new HttpError(403);
        const receipt = await dispatch(view, port, c);
        current();
        return json(res, 200, { ...receipt, key: action.data.key });
      }
      if (!input) throw new HttpError(400);
      const emit = stream(res, signal);
      const { runId } = input;
      const reject = async (code: string, text: string) => {
        await emit([{ type: E.RUN_STARTED, threadId, runId }, failure(code, text)]);
        res.end();
      };
      if (req.url === "/v1/ag-ui/history") {
        await emit(history(view, runId));
        return res.end();
      }
      let turnId: string;
      if (req.url === "/v1/ag-ui/follow") {
        const target: unknown = input.forwardedProps?.["weave:turn"];
        if (typeof target !== "string" || !view.known(target))
          return await reject("staleTurn", "Turn unavailable");
        turnId = target;
      } else {
        let command: Command;
        try {
          command = commandFor(view, input, live);
        } catch (err) {
          if (err instanceof InputError) return await reject("invalid", err.message);
          throw err;
        }
        const receipt = await dispatch(view, port, command);
        current();
        if (receipt.kind === "rejected") return await reject(receipt.reason, "Thread rejected this command");
        turnId = command.turnId;
        // A duplicate receipt need not produce any more broadcasts. Request
        // a state barrier so a withdrawn queued turn cannot wait forever.
        if (!view.known(turnId)) port.send(view.attach());
      }
      clearTimeout(timer);
      const run = new Run(view, runId, turnId, input.resume?.[0]?.interruptId);
      await emit(run.start());
      while (!run.done) {
        const batch = view.receive(await port.next());
        if (!batch) continue;
        current();
        if (!view.known(turnId)) {
          await emit([failure("cancelled", "Turn withdrawn")]);
          break;
        }
        await emit(run.update(batch));
      }
      res.end();
    } catch (err) {
      if (res.destroyed) return;
      if (res.headersSent) {
        // Breaking the transport preserves uncertainty. Only a committed
        // turn outcome can tell a reconnecting client that work failed.
        res.destroy();
      } else {
        const status = err instanceof HttpError ? err.status : err instanceof InputError ? 400 : 503;
        json(res, status, { error: status === 503 ? "Thread unavailable" : "Request rejected" });
      }
    } finally {
      clearTimeout(timer);
      revoked?.removeEventListener("abort", stop);
      stop();
      port?.close();
    }
  });
}
