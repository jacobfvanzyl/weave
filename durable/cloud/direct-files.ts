// Only the protected verifier can run through this socket. Parse exactly one
// bounded request before opening the provider session. Never forward an
// unchecked header, a controller-supplied path, or arbitrary ownership.
import { isDeepStrictEqual } from "node:util";
import { Channels, type Channel, type Bytes } from "../../compute/adapters/channel.ts";
import { policy, safe } from "../../pandofs/direct/policy.ts";

export const owner = { uid: 23456, gid: 23456 } as const;
export function requireDirect(value: unknown): asserts value {
  if (!value) throw Error("Direct Computer unavailable");
}
export const hash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const limit = 16 << 20;
type Operation = {
  pair: string;
  kind: string;
  scope: string;
  operation: string;
  expectedRoot?: string;
  base: string | null;
  stream: Bytes;
};
export async function operation(
  pair: string,
  body: Bytes,
  returning: boolean,
  assigned = true,
): Promise<Operation> {
  const it = body[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let n = 0;
  for (;;) {
    const part = await it.next();
    requireDirect(!part.done);
    const b = Buffer.from(part.value);
    n += b.length;
    requireDirect(n <= limit);
    chunks.push(b);
    const end = b.indexOf(10);
    if (end < 0) continue;
    requireDirect(end === b.length - 1);
    break;
  }
  const req = JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)),
  );
  const { kind, scope, operation, base, expectedRoot } = req;
  requireDirect(
    req.version === 1 &&
      req.side === "right" &&
      req.pair === pair &&
      hash(pair) &&
      hash(scope) &&
      hash(operation) &&
      (base === null || hash(base)) &&
      (expectedRoot === undefined || hash(expectedRoot)) &&
      req.quiescent === true &&
      req.writer === undefined &&
      req.paths === undefined &&
      req.localPaths === undefined &&
      isDeepStrictEqual(req.filter, policy),
  );
  requireDirect(
    [
      "plan",
      "verify",
      "recover",
      "status",
      "ack",
      "cancel",
      "refuse",
      "offer",
      "send",
      "receive",
      "handover",
    ].includes(kind),
  );
  for (const paths of [req.deletes, req.bases])
    if (paths !== undefined)
      requireDirect(Array.isArray(paths) && paths.every((s: unknown) => typeof s === "string" && safe(s)));
  if (kind === "handover")
    requireDirect(
      assigned &&
        !returning &&
        req.uid === owner.uid &&
        req.gid === owner.gid &&
        base &&
        expectedRoot === base,
    );
  else requireDirect(req.uid === undefined && req.gid === undefined);
  if (kind !== "receive") requireDirect((await it.next()).done);
  // Re-encode after parsing to remove duplicate JSON keys. Rust also rejects
  // unknown fields and independently validates every binary frame and path.
  async function* data() {
    yield Buffer.from(JSON.stringify(req) + "\n");
    if (kind === "receive") yield* { [Symbol.asyncIterator]: () => it };
  }
  return { kind, scope, operation, pair, base, expectedRoot, stream: data() };
}
export async function* forward(op: Operation, bytes: Bytes, receipt: (kind: string, root: string) => void) {
  if (op.kind !== "verify" && op.kind !== "handover") return yield* bytes;
  const pieces: Buffer[] = [];
  let n = 0;
  for await (const b of bytes) {
    n += b.length;
    requireDirect(n <= limit);
    pieces.push(Buffer.from(b));
  }
  const packet = Buffer.concat(pieces);
  requireDirect(packet.indexOf(10) === packet.length - 1);
  const v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(packet));
  if (
    v.version === 1 &&
    v.operation === op.operation &&
    v.state === "applied" &&
    hash(v.root) &&
    v.root === op.expectedRoot &&
    v.root === op.base &&
    (op.kind !== "handover" || (v.ownership?.uid === owner.uid && v.ownership?.gid === owner.gid))
  )
    receipt(op.kind, v.root);
  yield packet;
}

// One exchange per upgrade. The controller must observe the explicit end
// frame before treating a verifier response as complete.
export function streamFiles(current: () => boolean, serve: (abort: AbortSignal) => Channel) {
  const pair = new WebSocketPair();
  const socket = pair[1];
  socket.binaryType = "arraybuffer";
  const stop = new AbortController();
  const close = () => {
    stop.abort();
    try {
      socket.close(1000);
    } catch {}
  };
  const channels = new Channels({
    get readyState() {
      return socket.readyState;
    },
    send(data) {
      socket.send(data);
    },
    once(_event, handler) {
      socket.addEventListener("close", handler, { once: true });
    },
  });
  let opened = false;
  const timeout = setTimeout(close, 315000);
  socket.addEventListener("close", () => {
    clearTimeout(timeout);
    stop.abort();
  });
  socket.addEventListener("error", close);
  socket.addEventListener("message", ({ data }) => {
    try {
      requireDirect(typeof data !== "string" && data.byteLength <= 256 * 1024 && current());
      const frame = new Uint8Array(data);
      if (frame[0] === 1) {
        requireDirect(!opened);
        opened = true;
      }
      channels.read(data, serve(stop.signal), current);
    } catch {
      close();
    }
  });
  socket.accept();
  return new Response(null, { status: 101, webSocket: pair[0] });
}
