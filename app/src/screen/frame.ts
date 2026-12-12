// A window's encoded frame as the Host sends it on its screen stream (WVE-236; the spec's "The
// screen stream"): the kind, a flags byte, the timestamp in microseconds as a big-endian u64, then
// one access unit, its NAL units each after a big-endian u32 length, which is what
// `EncodedVideoChunk` takes beside the format's `description`.
import { HOST_PROTOCOL } from '@/host/protocol';

const STREAM = HOST_PROTOCOL.screenStream;

export type ScreenFrame = {
  /** A decoder can start at it. */
  keyframe: boolean;
  /** In microseconds, as the capture stamped it. */
  timestamp: number;
  /** The access unit, a view of the message's bytes. */
  data: Uint8Array;
};

/** The frame in a binary message, or nothing for one that isn't a frame. */
export function parseFrame(bytes: Uint8Array): ScreenFrame | undefined {
  if (bytes.length <= STREAM.frameHeader || bytes[0] !== STREAM.frame) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Two halves, as a microsecond count fits a double long after any capture ends.
  const timestamp = view.getUint32(2) * 2 ** 32 + view.getUint32(6);
  return { keyframe: (bytes[1] & STREAM.keyframe) !== 0, timestamp, data: bytes.subarray(STREAM.frameHeader) };
}
