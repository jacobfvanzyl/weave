// Carry Compute's existing directory channels over one non-TTY docker exec.
// Stdio has no message boundaries. Only a channel end packet completes a
// request, even if the pipe closes exactly between packets.
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { Channels, type Channel } from "../../adapters/channel.ts";

const maxPacket = 37 + 128 * 1024;

export class DirectoryPipe extends EventEmitter {
  readonly #output: Writable;
  readonly #channels: Channels;
  readonly #input: Readable;
  #open = true;
  get readyState() {
    return this.#open ? 1 : 3;
  }
  constructor(input: Readable, output: Writable, listener?: Channel) {
    super();
    this.#input = input;
    this.#output = output;
    this.#channels = new Channels(this);
    output.on("error", () => this.close());
    output.once("close", () => this.close());
    void this.#read(listener).then(
      () => this.close(),
      () => this.close(),
    );
  }
  send(packet: Buffer) {
    // Channels bounds unacknowledged data per stream. Also cap queued
    // control frames in case the peer stops consuming its input.
    if (!this.#open || packet.length > maxPacket || this.#output.writableLength > 8 << 20) {
      this.close();
      throw Error("Directory pipe unavailable");
    }
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(packet.length);
    this.#output.write(Buffer.concat([header, packet]));
  }
  async #read(listener?: Channel) {
    const header = Buffer.allocUnsafe(4);
    let packet: Buffer | undefined;
    let offset = 0;
    for await (const chunk of this.#input) {
      for (let i = 0; i < chunk.length;) {
        const target = packet ?? header;
        const n = chunk.copy(target, offset, i);
        offset += n;
        i += n;
        if (offset !== target.length) continue;
        offset = 0;
        if (packet) {
          this.#channels.read(packet, listener);
          packet = undefined;
        } else {
          const length = header.readUInt32BE();
          if (length < 37 || length > maxPacket) throw Error("Invalid directory frame");
          packet = Buffer.allocUnsafe(length);
        }
      }
    }
  }
  request: Channel = (ref, body, current) => this.#channels.request(ref, body, current);
  close() {
    if (!this.#open) return;
    this.#open = false;
    this.emit("close");
    this.#input.destroy();
    this.#output.destroy();
  }
}
