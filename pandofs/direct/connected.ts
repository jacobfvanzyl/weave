// The controller and machine authenticate each other before opening a
// stream. Only the machine chooses the executable, paths and file filters.
import { isDeepStrictEqual as equal } from "node:util";
import type { AttachmentRequest as Request } from "@pandofs/contracts/attachment";
import type { Channel, Bytes } from "../../compute/adapters/channel.ts";
import {
  allowed,
  check,
  destination,
  guarded,
  helper,
  id,
  InterruptedOffer,
  packet,
  result,
  rootID,
  type Folder,
  type Peer,
  type Guard,
} from "./helper.ts";
import { policy, safe } from "./selection.ts";
export function client(channel: Channel, pair: string, current: Guard): Peer {
  async function* data(req: Request, body?: Bytes) {
    check(req.side === "right" && req.pair === pair);
    allowed(current);
    yield packet(req);
    if (body) yield* guarded(body, current);
  }
  async function* negotiate(req: Request) {
    let received = false;
    try {
      for await (const chunk of channel(pair, data(req), current)) {
        received = true;
        yield chunk;
      }
    } catch (error) {
      if (received || !current()) throw error;
      throw new InterruptedOffer("Directory negotiation interrupted");
    }
  }
  return {
    run(req, body) {
      check(req.kind !== "send");
      if (req.kind === "offer" && !body) return result(negotiate(req), req);
      return result(channel(pair, data(req, body), current), req);
    },
    send(req) {
      check(req.kind === "send");
      return channel(pair, data(req), current);
    },
  };
}
async function header(stream: AsyncIterator<Uint8Array>) {
  const pieces: Buffer[] = [];
  let n = 0;
  for (;;) {
    const part = await stream.next();
    check(!part.done);
    const b = Buffer.from(part.value);
    n += b.length;
    check(n <= 16 << 20);
    pieces.push(b);
    const end = b.indexOf(10);
    if (end < 0) continue;
    check(end === b.length - 1);
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(pieces))) as Request;
  }
}
function command(req: Request, pair: string): Request {
  check(
    req.version === 1 &&
      req.pair === pair &&
      id(req.pair) &&
      req.side === "right" &&
      id(req.operation) &&
      id(req.scope),
  );
  check(
    (req.base === null || id(req.base)) &&
      equal(req.filter, policy) &&
      req.paths === undefined &&
      req.localPaths === undefined,
  );
  const { scope, operation, base, side } = req;
  const endpoint = {
    version: 1 as const,
    scope,
    pair,
    side,
    operation,
    base,
    filter: policy,
    ...(req.writer === "live" ? { writer: "live" as const } : { quiescent: true }),
  };
  if ("expectedRoot" in req && req.expectedRoot !== undefined) check(id(req.expectedRoot));
  if ("bases" in req) check(!req.bases || req.bases.every(safe));
  if ("deletes" in req) check(req.deletes.every(safe));
  switch (req.kind) {
    case "plan":
      return { ...endpoint, kind: req.kind, negotiate: true };
    case "verify":
    case "status":
    case "recover":
      return { ...endpoint, kind: req.kind, expectedRoot: req.expectedRoot };
    case "refuse":
      return { ...endpoint, kind: "refuse", expectedRoot: req.expectedRoot, digest: req.digest };
    case "cancel":
      return { ...endpoint, kind: "cancel", expectedRoot: req.expectedRoot, receipt: req.receipt };
    case "ack":
      return { ...endpoint, kind: "ack", receipt: req.receipt };
    case "offer":
      return {
        ...endpoint,
        kind: "offer",
        expectedRoot: req.expectedRoot,
        proposal: req.proposal,
        deletes: req.deletes,
        bases: req.bases,
      };
    case "send":
    case "receive":
      return {
        ...endpoint,
        kind: req.kind,
        expectedRoot: req.expectedRoot,
        deletes: req.deletes,
        bases: req.bases,
        offer: req.offer,
        ...(req.kind === "receive" ? { choices: req.choices } : {}),
      };
    default:
      throw Error("Unsupported verifier operation");
  }
}
export function listener(home: string, binary: string) {
  const verified = new Map<string, Folder>();
  const active = new Set<string>();
  const receive: Channel = async function* (pair, bytes, current) {
    check(!active.has(pair) && id(pair));
    active.add(pair);
    verified.delete(pair);
    const stream = bytes[Symbol.asyncIterator]();
    try {
      const req = command(await header(stream), pair);
      const where = destination(home, pair);
      const local = helper(binary, where, current);
      allowed(current);
      if (req.kind !== "receive") check((await stream.next()).done);
      if (req.kind === "send") yield* local.send(req);
      else {
        const body = { [Symbol.asyncIterator]: () => stream };
        const r = await local.run(req, req.kind === "receive" ? body : undefined);
        if (
          req.kind === "verify" &&
          req.quiescent &&
          r.state === "applied" &&
          r.root === req.expectedRoot &&
          r.root === req.base
        ) {
          verified.clear();
          verified.set(pair, where);
        }
        yield packet(r);
      }
    } finally {
      active.delete(pair);
      await stream.return?.();
    }
  };
  return {
    receive,
    directory(ref: string) {
      const where = verified.get(ref);
      verified.delete(ref);
      check(where && rootID(where.root) === where.identity);
      return where.root;
    },
  };
}
