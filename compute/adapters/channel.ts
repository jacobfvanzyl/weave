// One authenticated, flow-controlled opaque stream in each direction. This
// carries verifier bytes, never credentials, paths or runnable commands in
// the control header. EOF is explicit. A disconnect is never an EOF.
import type { RawData } from "ws";
// Both Node and a Worker can carry the same bounded verifier stream.
export interface ChannelSocket {
  readonly readyState: number;
  send(data: Buffer): void;
  once(kind: "close", handler: () => void): void;
}
export type Bytes = AsyncIterable<Uint8Array>;
export type Channel = (ref: string, data: Bytes, current: () => boolean, key?: string) => Bytes;

const open = 1,
  data = 2,
  ack = 3,
  end = 4,
  fail = 5;
const size = 128 * 1024,
  window = 8,
  maxStreams = 4;
function requireValue(ok: unknown): asserts ok {
  if (!ok) throw Error("Directory transport interrupted");
}
function valid(ref: string) {
  requireValue(/^[a-f0-9]{64}$/.test(ref));
}
class Stream {
  readonly queue: Buffer[] = [];
  readonly #ws: ChannelSocket;
  readonly #id: string;
  readonly #current: () => boolean;
  #wake = Promise.withResolvers<void>();
  #error = false;
  #done = false;
  #pending = 0;
  #timer?: NodeJS.Timeout;
  constructor(ws: ChannelSocket, id: string, current: () => boolean) {
    this.#ws = ws;
    this.#id = id;
    this.#current = current;
    this.touch();
  }
  touch() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.abort(), 120000);
    this.#wake.resolve();
    this.#wake = Promise.withResolvers();
  }
  dispose() {
    clearTimeout(this.#timer);
    this.#wake.resolve();
  }
  valid() {
    return !this.#error && this.#ws.readyState === 1 && this.#current();
  }
  put(kind: number, content: Uint8Array = Buffer.alloc(0)) {
    requireValue(this.valid());
    this.#ws.send(Buffer.concat([Buffer.from([kind]), Buffer.from(this.#id), content]));
  }
  abort(signal = true) {
    if (this.#error) return;
    if (signal)
      try {
        this.put(fail);
      } catch {}
    this.#error = true;
    this.dispose();
  }
  push(kind: number, b: Buffer) {
    if (kind === fail) return this.abort(false);
    requireValue(this.valid());
    if (kind === ack) {
      requireValue(!b.length && this.#pending > 0);
      this.#pending--;
    } else if (kind === end) {
      requireValue(!b.length && !this.#done);
      this.#done = true;
    } else {
      requireValue(
        kind === data && !this.#done && b.length && b.length <= size && this.queue.length < window,
      );
      this.queue.push(b);
    }
    this.touch();
  }
  async send(bytes: Bytes) {
    for await (const b of bytes) {
      for (let start = 0; start < b.length; start += size) {
        while (this.#pending >= window) {
          requireValue(this.valid());
          await this.#wake.promise;
        }
        this.put(data, b.subarray(start, start + size));
        this.#pending++;
      }
    }
    this.put(end);
  }
  async *receive() {
    for (;;) {
      requireValue(this.valid());
      const b = this.queue.shift();
      if (b) {
        yield b;
        this.put(ack);
      } else if (this.#done) return;
      else await this.#wake.promise;
    }
  }
}
export class Channels {
  readonly #open = new Map<string, Stream>();
  readonly #socket: ChannelSocket;
  constructor(socket: ChannelSocket) {
    this.#socket = socket;
    socket.once("close", () => {
      for (const s of this.#open.values()) s.abort(false);
      this.#open.clear();
    });
  }
  #stream(id: string, current: () => boolean) {
    requireValue(this.#open.size < maxStreams && !this.#open.has(id));
    const s = new Stream(this.#socket, id, current);
    this.#open.set(id, s);
    return s;
  }
  #remove(id: string, s: Stream) {
    this.#open.delete(id);
    s.dispose();
  }
  async *request(ref: string, body: Bytes, current: () => boolean) {
    valid(ref);
    const id = crypto.randomUUID();
    const s = this.#stream(id, current);
    let ok = false;
    try {
      s.put(open, Buffer.from(ref));
      const sent = s.send(body);
      void sent.catch(() => s.abort());
      yield* s.receive();
      await sent;
      ok = true;
    } finally {
      if (!ok) s.abort();
      this.#remove(id, s);
    }
  }
  read(raw: RawData, listener?: Channel, current = () => true) {
    const packet = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
    requireValue(packet.length >= 37);
    const kind = packet[0],
      id = packet.toString("utf8", 1, 37),
      b = packet.subarray(37);
    requireValue(/^[a-f0-9-]{36}$/.test(id));
    if (kind !== open) {
      // A final acknowledgement may already be in flight after closure.
      this.#open.get(id)?.push(kind, b);
      return;
    }
    requireValue(listener && current());
    const ref = b.toString("utf8");
    valid(ref);
    const s = this.#stream(id, current);
    const handle = async () => {
      try {
        await s.send(listener(ref, s.receive(), () => s.valid()));
      } catch {
        s.abort();
      } finally {
        this.#remove(id, s);
      }
    };
    void handle();
  }
}
