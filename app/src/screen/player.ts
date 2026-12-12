// What a screen's Block does with its stream's frames (WVE-236), with the decoder behind a seam so
// it runs without WebCodecs: decode from a keyframe on, never queue a picture for display (of the
// frames decoded between two paints only the newest is drawn, the rest closed at once), drop to the
// next keyframe and ask for one when the decoder falls behind, and start over from the last format
// when it fails. Latency comes before smoothness.
import type { ScreenFrame } from './frame';
import type { ScreenFormat } from './stream';

/** A decoded picture: a `VideoFrame`, which holds a decoder's surface until it's closed. */
export type Picture = { readonly timestamp: number | null; close(): void };

/** A format for the decoder: the stream's, its description as bytes. */
export type DecoderFormat = { codec: string; width: number; height: number; description: Uint8Array };

/** As much of a `VideoDecoder` as the player uses. */
export type Decoder = {
  /** Throws when the format can't be decoded at all. */
  configure(format: DecoderFormat): void;
  decode(frame: ScreenFrame): void;
  /** Frames given and not yet decoded. */
  readonly queueSize: number;
  /** Drops what's queued; it needs configuring again. */
  reset(): void;
  close(): void;
};

export type DecoderFactory<P extends Picture> = (handlers: { output(picture: P): void; error(error: Error): void }) => Decoder;

/** More frames than this waiting to be decoded is falling behind. */
export const MAX_DECODE_QUEUE = 3;

/** A keyframe asked for and not come within this is asked for again, in milliseconds. */
export const KEYFRAME_PATIENCE = 1000;

/** Failures in a row, with nothing decoded between, before the player gives up. */
export const MAX_FAILURES = 3;

/** What the measurement aid shows, counted from the start. */
export type PlayerCounts = {
  received: number;
  bytes: number;
  decoded: number;
  drawn: number;
  /** Decoded and closed unseen, a newer one having come before the paint. */
  skipped: number;
  /** Dropped before decoding: waiting for a keyframe, or behind. */
  dropped: number;
  keyframesAsked: number;
  /** From a frame's arrival in the page to its paint, in milliseconds: the sum and the most, since the last `sample`. */
  latency: { total: number; count: number; max: number };
};

export type PlayerOptions<P extends Picture> = {
  decoder: DecoderFactory<P>;
  /** Draws the picture; the player closes it after. */
  draw(picture: P): void;
  /** Asks the Host for a keyframe. */
  askKeyframe(): void;
  /** The format couldn't be decoded, or decoding kept failing. */
  failed(message: string): void;
  /** The first picture drew, after opening or starting over. */
  showing?(): void;
  /** Runs `paint` before the next repaint: `requestAnimationFrame`. */
  schedule?(paint: () => void): void;
  now?(): number;
};

const fromBase64 = (text: string) => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
};

export const decoderFormat = (format: ScreenFormat): DecoderFormat => ({
  codec: format.codec,
  width: format.width,
  height: format.height,
  description: fromBase64(format.description),
});

export class ScreenPlayer<P extends Picture> {
  readonly counts: PlayerCounts = { received: 0, bytes: 0, decoded: 0, drawn: 0, skipped: 0, dropped: 0, keyframesAsked: 0, latency: { total: 0, count: 0, max: 0 } };
  #options: PlayerOptions<P>;
  #decoder: Decoder;
  #format: DecoderFormat | undefined;
  /** Frames are dropped until a keyframe. */
  #needKeyframe = true;
  /** When a keyframe was last promised, by a format or asked for; none while none is. */
  #promised: number | undefined;
  /** The newest picture decoded and not yet drawn. */
  #latest: P | undefined;
  #painting = false;
  /** When each frame still being decoded arrived, by timestamp. */
  #arrived = new Map<number, number>();
  #failures = 0;
  #shown = false;
  #ended = false;

  constructor(options: PlayerOptions<P>) {
    this.#options = options;
    this.#decoder = options.decoder({ output: (picture) => this.#output(picture), error: (error) => this.#error(error) });
  }

  get #now() {
    return this.#options.now?.() ?? performance.now();
  }

  /** Frames waiting in the decoder. */
  get queueSize() {
    return this.#ended ? 0 : this.#decoder.queueSize;
  }

  /** A format from the Host: the decoder starts over with it, and a keyframe follows. */
  format(format: ScreenFormat) {
    if (this.#ended) return;
    let next: DecoderFormat;
    try {
      next = decoderFormat(format);
    } catch {
      this.#options.failed("The Host's format for the window couldn't be read.");
      return;
    }
    this.#format = next;
    this.#promised = this.#now;
    this.#restart();
  }

  /** A frame from the Host, at its arrival. */
  frame(frame: ScreenFrame, bytes = frame.data.length) {
    if (this.#ended) return;
    const counts = this.counts;
    counts.received += 1;
    counts.bytes += bytes;
    if (!this.#format) {
      counts.dropped += 1;
      return;
    }
    if (frame.keyframe) {
      this.#needKeyframe = false;
      this.#promised = undefined;
    } else if (this.#needKeyframe) {
      counts.dropped += 1;
      this.#askKeyframe();
      return;
    }
    // Behind: what's queued would show late, so it goes, and the stream starts again at a keyframe.
    if (this.#decoder.queueSize > MAX_DECODE_QUEUE) {
      counts.dropped += this.#decoder.queueSize;
      this.#arrived.clear();
      if (!this.#restart()) return;
      if (!frame.keyframe) {
        counts.dropped += 1;
        this.#askKeyframe();
        return;
      }
      this.#needKeyframe = false;
    }
    this.#arrived.set(frame.timestamp, this.#now);
    // Frames still arriving for one dropped long ago stay few.
    if (this.#arrived.size > 64) this.#arrived.delete(this.#arrived.keys().next().value as number);
    try {
      this.#decoder.decode(frame);
    } catch (error) {
      this.#error(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Stops: what's decoded and undrawn is closed, and the decoder with it. */
  close() {
    if (this.#ended) return;
    this.#ended = true;
    this.#latest?.close();
    this.#latest = undefined;
    this.#arrived.clear();
    try {
      this.#decoder.close();
    } catch {
      // Already closed.
    }
  }

  /** The latency since the last sample, which starts again. */
  sampleLatency() {
    const { total, count, max } = this.counts.latency;
    this.counts.latency = { total: 0, count: 0, max: 0 };
    return { average: count > 0 ? total / count : undefined, max: count > 0 ? max : undefined };
  }

  /** The decoder, reset and configured with the last format, waiting for a keyframe. */
  #restart(): boolean {
    this.#needKeyframe = true;
    this.#latest?.close();
    this.#latest = undefined;
    const format = this.#format;
    if (!format) return false;
    try {
      this.#decoder.reset();
      this.#decoder.configure(format);
      return true;
    } catch (error) {
      this.#format = undefined;
      this.#options.failed(`This device can't decode the window's stream (${format.codec}): ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  #askKeyframe() {
    const now = this.#now;
    if (this.#promised !== undefined && now - this.#promised < KEYFRAME_PATIENCE) return;
    this.#promised = now;
    this.counts.keyframesAsked += 1;
    this.#options.askKeyframe();
  }

  #output(picture: P) {
    if (this.#ended) {
      picture.close();
      return;
    }
    this.#failures = 0;
    this.counts.decoded += 1;
    if (this.#latest) {
      this.#latest.close();
      this.counts.skipped += 1;
    }
    this.#latest = picture;
    if (this.#painting) return;
    this.#painting = true;
    const schedule = this.#options.schedule ?? ((paint: () => void) => requestAnimationFrame(paint));
    schedule(() => this.#paint());
  }

  #paint() {
    this.#painting = false;
    const picture = this.#latest;
    this.#latest = undefined;
    if (!picture || this.#ended) {
      picture?.close();
      return;
    }
    try {
      this.#options.draw(picture);
    } finally {
      picture.close();
    }
    const counts = this.counts;
    counts.drawn += 1;
    const arrived = picture.timestamp === null ? undefined : this.#arrived.get(picture.timestamp);
    if (arrived !== undefined) {
      // Those before it were drawn, or never will be.
      for (const [timestamp] of this.#arrived) {
        this.#arrived.delete(timestamp);
        if (timestamp === picture.timestamp) break;
      }
      const latency = this.#now - arrived;
      counts.latency.total += latency;
      counts.latency.count += 1;
      counts.latency.max = Math.max(counts.latency.max, latency);
    }
    if (!this.#shown) {
      this.#shown = true;
      this.#options.showing?.();
    }
  }

  #error(error: Error) {
    if (this.#ended) return;
    this.#failures += 1;
    if (this.#failures > MAX_FAILURES) {
      this.#options.failed(`This device couldn't decode the window's stream: ${error.message}`);
      this.close();
      return;
    }
    if (this.#restart()) this.#askKeyframe();
  }
}
