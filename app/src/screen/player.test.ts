import { describe, expect, it } from 'vitest';
import type { ScreenFrame } from './frame';
import { type Decoder, type DecoderFormat, KEYFRAME_PATIENCE, MAX_DECODE_QUEUE, MAX_FAILURES, type Picture, ScreenPlayer } from './player';

type Fake = Picture & { closed: boolean; timestamp: number };

/** A decoder that decodes when told: what it was given waits in its queue until `flush`. */
type FakeDecoder = {
  configured: DecoderFormat[];
  resets: number;
  closed: boolean;
  queue: ScreenFrame[];
  output(picture: Fake): void;
  error(error: Error): void;
  refuse: boolean;
  flush(count?: number): Fake[];
};

function fakeDecoder() {
  const fake: FakeDecoder = {
    configured: [] as DecoderFormat[],
    resets: 0,
    closed: false,
    queue: [] as ScreenFrame[],
    output: (_: Fake) => {},
    error: (_: Error) => {},
    refuse: false,
    flush(count?: number) {
      const done = fake.queue.splice(0, count ?? fake.queue.length);
      const pictures = done.map((frame): Fake => ({ timestamp: frame.timestamp, closed: false, close() { this.closed = true; } }));
      for (const picture of pictures) fake.output(picture);
      return pictures;
    },
  };
  const decoder: Decoder = {
    configure(format) {
      if (fake.refuse) throw new Error('unsupported codec');
      fake.configured.push(format);
    },
    decode(frame) { fake.queue.push(frame); },
    get queueSize() { return fake.queue.length; },
    reset() { fake.resets += 1; fake.queue = []; },
    close() { fake.closed = true; },
  };
  return { fake, factory: ({ output, error }: { output(picture: Fake): void; error(error: Error): void }) => {
    fake.output = output;
    fake.error = error;
    return decoder;
  } };
}

const FORMAT = { codec: 'hvc1.1.6.L120.B0', width: 1600, height: 1000, description: btoa('\x01\x02\x03') };
const frame = (timestamp: number, keyframe = false): ScreenFrame => ({ keyframe, timestamp, data: new Uint8Array([0, 0, 0, 1, 9]) });

function setup() {
  const { fake, factory } = decoder();
  const drawn: number[] = [];
  const asked: number[] = [];
  const failures: string[] = [];
  const paints: (() => void)[] = [];
  let now = 0;
  let showing = 0;
  const player = new ScreenPlayer<Fake>({
    decoder: factory,
    draw: (picture) => drawn.push(picture.timestamp),
    askKeyframe: () => asked.push(now),
    failed: (message) => failures.push(message),
    showing: () => { showing += 1; },
    schedule: (paint) => paints.push(paint),
    now: () => now,
  });
  const paint = () => paints.splice(0).forEach((run) => run());
  return { player, fake, drawn, asked, failures, paint, advance: (by: number) => { now += by; }, showings: () => showing };
}
const decoder = fakeDecoder;

describe('the screen player', () => {
  it('configures from the format, with its description as bytes, and decodes from the keyframe that follows', () => {
    const { player, fake, drawn, asked, paint, showings } = setup();
    // A frame before any format has nothing to decode with.
    player.frame(frame(0, true));
    expect(fake.queue).toHaveLength(0);
    player.format(FORMAT);
    expect(fake.configured).toEqual([{ codec: FORMAT.codec, width: 1600, height: 1000, description: new Uint8Array([1, 2, 3]) }]);
    player.frame(frame(1, true));
    player.frame(frame(2));
    fake.flush();
    paint();
    // Two decoded before the paint: the newest drawn.
    expect(drawn).toEqual([2]);
    expect(player.counts).toMatchObject({ received: 3, decoded: 2, drawn: 1, skipped: 1 });
    // The format promised the keyframe, so none was asked for.
    expect(asked).toEqual([]);
    expect(showings()).toBe(1);
  });

  it('closes every picture: the ones overtaken before the paint at once, the drawn one after drawing', () => {
    const { player, fake, paint } = setup();
    player.format(FORMAT);
    player.frame(frame(1, true));
    player.frame(frame(2));
    player.frame(frame(3));
    const pictures = fake.flush();
    expect(pictures.map(({ closed }) => closed)).toEqual([true, true, false]);
    paint();
    expect(pictures.every(({ closed }) => closed)).toBe(true);
  });

  it('drops deltas until a keyframe, asking for one when none is promised, and again only once it is overdue', () => {
    const { player, fake, asked, advance } = setup();
    player.format(FORMAT);
    player.frame(frame(1, true));
    fake.error(new Error('a bad frame'));
    // Started over from the format, a keyframe asked for.
    expect(fake.resets).toBe(2);
    expect(fake.configured).toHaveLength(2);
    expect(asked).toHaveLength(1);
    player.frame(frame(2));
    player.frame(frame(3));
    expect(fake.queue).toHaveLength(0);
    expect(asked).toHaveLength(1);
    advance(KEYFRAME_PATIENCE + 1);
    player.frame(frame(4));
    expect(asked).toHaveLength(2);
    player.frame(frame(5, true));
    expect(fake.queue.map(({ timestamp }) => timestamp)).toEqual([5]);
    expect(player.counts.keyframesAsked).toBe(2);
  });

  it('a joining stream’s deltas before its first keyframe are dropped, the format having promised one', () => {
    const { player, fake, asked } = setup();
    player.format(FORMAT);
    player.frame(frame(1));
    player.frame(frame(2));
    expect(fake.queue).toHaveLength(0);
    expect(asked).toEqual([]);
    expect(player.counts.dropped).toBe(2);
  });

  it('falls behind no further: what the decoder holds goes, and it waits for a keyframe it asks for', () => {
    const { player, fake, asked } = setup();
    player.format(FORMAT);
    player.frame(frame(0, true));
    for (let at = 1; at <= MAX_DECODE_QUEUE; at += 1) player.frame(frame(at));
    expect(fake.queue).toHaveLength(MAX_DECODE_QUEUE + 1);
    player.frame(frame(10));
    expect(fake.queue).toHaveLength(0);
    expect(fake.resets).toBe(2);
    expect(asked).toHaveLength(1);
    player.frame(frame(11));
    expect(fake.queue).toHaveLength(0);
    player.frame(frame(12, true));
    expect(fake.queue.map(({ timestamp }) => timestamp)).toEqual([12]);
  });

  it('behind at a keyframe, starts over at it without asking', () => {
    const { player, fake, asked } = setup();
    player.format(FORMAT);
    player.frame(frame(0, true));
    for (let at = 1; at <= MAX_DECODE_QUEUE; at += 1) player.frame(frame(at));
    player.frame(frame(20, true));
    expect(fake.queue.map(({ timestamp }) => timestamp)).toEqual([20]);
    expect(asked).toEqual([]);
  });

  it('starts over at a new format, dropping what was decoded and not drawn', () => {
    const { player, fake, drawn, paint } = setup();
    player.format(FORMAT);
    player.frame(frame(1, true));
    const [old] = fake.flush();
    player.format({ ...FORMAT, width: 800, height: 500 });
    expect(old.closed).toBe(true);
    paint();
    expect(drawn).toEqual([]);
    expect(fake.configured.at(-1)).toMatchObject({ width: 800, height: 500 });
    player.frame(frame(2));
    expect(fake.queue).toHaveLength(0);
    player.frame(frame(3, true));
    fake.flush();
    paint();
    expect(drawn).toEqual([3]);
  });

  it('measures from a frame’s arrival to its paint', () => {
    const { player, fake, paint, advance } = setup();
    player.format(FORMAT);
    player.frame(frame(1, true));
    advance(5);
    fake.flush();
    advance(3);
    paint();
    expect(player.sampleLatency()).toEqual({ average: 8, max: 8 });
    expect(player.sampleLatency()).toEqual({ average: undefined, max: undefined });
  });

  it('gives up on a format it can’t decode, or decoding that keeps failing', () => {
    const refused = setup();
    refused.fake.refuse = true;
    refused.player.format(FORMAT);
    expect(refused.failures).toEqual(["This device can't decode the window's stream (hvc1.1.6.L120.B0): unsupported codec"]);

    const failing = setup();
    failing.player.format(FORMAT);
    for (let at = 0; at <= MAX_FAILURES; at += 1) failing.fake.error(new Error('decode error'));
    expect(failing.failures).toEqual(["This device couldn't decode the window's stream: decode error"]);
    expect(failing.fake.closed).toBe(true);
  });

  it('closes what it holds when it stops, and pictures that arrive after', () => {
    const { player, fake, paint, drawn } = setup();
    player.format(FORMAT);
    player.frame(frame(1, true));
    const [held] = fake.flush();
    player.close();
    expect(held.closed).toBe(true);
    expect(fake.closed).toBe(true);
    paint();
    expect(drawn).toEqual([]);
    const late: Fake = { timestamp: 2, closed: false, close() { this.closed = true; } };
    fake.output(late);
    expect(late.closed).toBe(true);
  });
});
