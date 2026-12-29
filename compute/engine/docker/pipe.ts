// Carry independent directory and command channels over one non-TTY docker exec.
// Stdio has no message boundaries. Only a channel end packet completes a
// request, even if the pipe closes exactly between packets.
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { Channels, type Bytes, type Channel } from "../../adapters/channel.ts";

const maxPacket = 37 + 128 * 1024;

// The high bit selects a separate stream namespace. No attachment reference
// or payload (including the all-zero reference) can route to command control.
const commandFlag = 0x80000000;
const commandRef = "0".repeat(64);
const maxRequest = 4 << 20;
export const maxReply = 512 << 10;
type Control = (request: Buffer) => Promise<Buffer>;

async function collect(body: Bytes, limit: number) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    if ((length += chunk.length) > limit) throw Error("Oversize Sandbox message");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class SandboxPipe extends EventEmitter {
  readonly #output: Writable;
  readonly #channels: Channels;
  readonly #commands: Channels;
  readonly #input: Readable;
  #open = true;
  get readyState() {
    return this.#open ? 1 : 3;
  }
  constructor(input: Readable, output: Writable, listener?: Channel, control?: Control) {
    super();
    this.#input = input;
    this.#output = output;
    const pipe = this;
    function streams(flag: number) {
      return new Channels({
        get readyState() {
          return pipe.readyState;
        },
        once: (_, fn) => pipe.once("close", fn),
        send: (data) => pipe.#send(data, flag),
      });
    }
    this.#channels = streams(0);
    this.#commands = streams(commandFlag);
    const handle: Channel | undefined =
      control &&
      async function* (ref, body, current) {
        // Never start an operation from a prefix of a disconnected request.
        const request = await collect(body, maxRequest);
        if (ref !== commandRef || !current()) throw Error("Invalid Sandbox request");
        const result = await control(request);
        if (result.length > maxReply) throw Error("Oversize Sandbox reply");
        yield result;
      };
    output.on("error", () => this.close());
    output.once("close", () => this.close());
    void this.#read(listener, handle).then(
      () => this.close(),
      () => this.close(),
    );
  }
  #send(packet: Buffer, flag: number) {
    // Channels bounds unacknowledged data per stream. Also cap queued
    // control frames in case the peer stops consuming its input.
    if (!this.#open || packet.length > maxPacket || this.#output.writableLength > 8 << 20) {
      this.close();
      throw Error("Directory pipe unavailable");
    }
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(packet.length + flag);
    this.#output.write(Buffer.concat([header, packet]));
  }
  async #read(listener?: Channel, control?: Channel) {
    const header = Buffer.allocUnsafe(4);
    let packet: Buffer | undefined;
    let offset = 0;
    let command = false;
    for await (const chunk of this.#input) {
      for (let i = 0; i < chunk.length;) {
        const target = packet ?? header;
        const n = chunk.copy(target, offset, i);
        offset += n;
        i += n;
        if (offset !== target.length) continue;
        offset = 0;
        if (packet) {
          if (command) this.#commands.read(packet, control);
          else this.#channels.read(packet, listener);
          packet = undefined;
        } else {
          const word = header.readUInt32BE();
          command = word >= commandFlag;
          const length = word & 0x7fffffff;
          if (length < 37 || length > maxPacket) throw Error("Invalid directory frame");
          packet = Buffer.allocUnsafe(length);
        }
      }
    }
  }
  request: Channel = (ref, body, current) => this.#channels.request(ref, body, current);
  async call(request: object) {
    const bytes = Buffer.from(JSON.stringify(request));
    if (bytes.length > maxRequest) throw Error("Oversize Sandbox request");
    const body = (async function* () {
      yield bytes;
    })();
    const response = this.#commands.request(commandRef, body, () => this.#open);
    return (await collect(response, maxReply)).toString().trim();
  }
  close() {
    if (!this.#open) return;
    this.#open = false;
    this.emit("close");
    this.#input.destroy();
    this.#output.destroy();
  }
}
