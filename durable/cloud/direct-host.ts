// A registered Computer always dials out. Reuse its authenticated, generation-
// pinned connection. Only the Host chooses paths and the verifier executable.
import { Buffer } from "node:buffer";
import type { Channel } from "../../compute/engine/machine.ts";
import type { Bytes } from "../../compute/adapters/channel.ts";
import { requireDirect as check } from "./direct-files.ts";

const block = 1024 * 1024;
type Frame = { done: boolean; data: string };

export async function* exchangeHost(
  channel: Channel,
  folder: string,
  bytes: Bytes,
  current: () => boolean,
  signal: AbortSignal,
) {
  const id = crypto.randomUUID();
  const valid = () => !signal.aborted && !channel.closed && current();
  let sequence = 0;
  let complete = false;
  const send = async (data?: Buffer, end = false) => {
    check(valid());
    const response = await channel.call<Frame>("direct", id, {
      folder,
      sequence: sequence++,
      ...(data && { data: data.toString("base64"), end }),
    });
    check(valid() && typeof response.done === "boolean" && typeof response.data === "string");
    const part = Buffer.from(response.data, "base64");
    check(part.length <= block && part.toString("base64") === response.data);
    if (data && !end) check(!response.done && !part.length);
    return { done: response.done, part };
  };
  try {
    // Coalesce small stream frames. The final frame, including an empty
    // one for exact multiples, is the only successful end of input.
    let pending: Buffer[] = [],
      length = 0;
    for await (const chunk of bytes) {
      check(valid());
      const b = Buffer.from(chunk);
      for (let offset = 0; offset < b.length;) {
        const size = Math.min(block - length, b.length - offset);
        pending.push(b.subarray(offset, offset + size));
        length += size;
        offset += size;
        if (length === block) {
          await send(Buffer.concat(pending));
          pending = [];
          length = 0;
        }
      }
    }
    let frame = await send(Buffer.concat(pending), true);
    for (;;) {
      if (frame.part.length) yield frame.part;
      if (frame.done) break;
      check(frame.part.length);
      frame = await send();
    }
    complete = true;
  } finally {
    if (!complete && sequence && !channel.closed)
      await channel.call("abortDirect", id, { folder }).catch(() => {});
  }
}
