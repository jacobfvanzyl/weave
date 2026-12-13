import { describe, expect, it } from 'vitest';
import type { ScreenWindow } from '@/host/protocol';
import { decodableCodecs } from './codecs';
import { parseFrame } from './frame';
import { devicePixels, letterbox } from './letterbox';
import { describeDisplay, onOwnDisplay } from './display';
import { describeMeasured, measure, measuring } from './measure';
import { windowName, windowsInOrder } from './screens';
import { desktopBlock, screenBlock, screenOf, screenSource } from '@/session/blocks';

const frameBytes = (flags: number, timestamp: bigint, unit: number[]) => {
  const bytes = new Uint8Array(10 + unit.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x02;
  bytes[1] = flags;
  view.setBigUint64(2, timestamp);
  bytes.set(unit, 10);
  return bytes;
};

describe('a screen frame', () => {
  it('reads the kind, the keyframe flag, the timestamp and the access unit after the 10-byte header', () => {
    const key = parseFrame(frameBytes(0x01, 1_234_567_890_123n, [0, 0, 0, 2, 0x26, 0x01]));
    expect(key).toMatchObject({ keyframe: true, timestamp: 1_234_567_890_123 });
    expect([...(key?.data ?? [])]).toEqual([0, 0, 0, 2, 0x26, 0x01]);
    // Flags other than the keyframe's are left alone.
    expect(parseFrame(frameBytes(0x02, 5n, [1]))).toMatchObject({ keyframe: false, timestamp: 5 });
    // A timestamp past 32 bits.
    expect(parseFrame(frameBytes(0, 2n ** 40n + 7n, [1]))?.timestamp).toBe(2 ** 40 + 7);
  });

  it('is nothing when it is another kind, or has no access unit', () => {
    const other = frameBytes(1, 0n, [1]);
    other[0] = 0x05;
    expect(parseFrame(other)).toBeUndefined();
    expect(parseFrame(frameBytes(1, 0n, []))).toBeUndefined();
    expect(parseFrame(new Uint8Array([2, 1, 0]))).toBeUndefined();
  });

  it('reads a view into a larger buffer', () => {
    const inner = frameBytes(1, 9n, [7, 8]);
    const outer = new Uint8Array(inner.length + 4);
    outer.set(inner, 4);
    expect(parseFrame(outer.subarray(4))).toMatchObject({ keyframe: true, timestamp: 9 });
  });
});

describe('the codecs offered', () => {
  const support = (supported: Record<string, boolean | 'throws'>) => ({
    isConfigSupported: async ({ codec }: { codec: string }) => {
      const answer = supported[codec.slice(0, 4)];
      if (answer === 'throws') throw new TypeError('not a codec string it knows');
      return { supported: answer === true };
    },
  });

  it('are HEVC then H.264, as far as the web view decodes them', async () => {
    expect(await decodableCodecs(support({ hvc1: true, avc1: true }))).toEqual(['hevc', 'h264']);
    expect(await decodableCodecs(support({ hvc1: false, avc1: true }))).toEqual(['h264']);
    expect(await decodableCodecs(support({ hvc1: 'throws', avc1: true }))).toEqual(['h264']);
    expect(await decodableCodecs(support({ hvc1: true, avc1: false }))).toEqual(['hevc']);
  });

  it('are none without WebCodecs, or with neither', async () => {
    expect(await decodableCodecs(undefined)).toEqual([]);
    expect(await decodableCodecs(support({}))).toEqual([]);
  });
});

describe('the letterbox', () => {
  it('fits the picture inside the Block, aspect kept, centred', () => {
    // A wide picture in a tall box: bars above and below.
    expect(letterbox({ width: 400, height: 600 }, { width: 1600, height: 900 }, 1)).toEqual({ left: 0, top: 187.5, width: 400, height: 225 });
    // A tall picture in a wide box: bars at the sides.
    expect(letterbox({ width: 800, height: 400 }, { width: 600, height: 1200 }, 1)).toEqual({ left: 300, top: 0, width: 200, height: 400 });
  });

  it('never draws a frame pixel larger than a device pixel', () => {
    // 400x300 pixels in a 1000x1000 CSS-pixel box at 2x: 200x150 CSS pixels, centred.
    expect(letterbox({ width: 1000, height: 1000 }, { width: 400, height: 300 }, 2)).toEqual({ left: 400, top: 425, width: 200, height: 150 });
  });

  it('places nothing with nothing to place', () => {
    expect(letterbox({ width: 0, height: 100 }, { width: 10, height: 10 })).toEqual({ left: 0, top: 0, width: 0, height: 0 });
    expect(letterbox({ width: 100, height: 100 }, { width: 0, height: 10 })).toEqual({ left: 0, top: 0, width: 0, height: 0 });
  });

  it('asks for the Block in whole device pixels', () => {
    expect(devicePixels({ width: 300.4, height: 200.6 }, 2)).toEqual({ width: 601, height: 401 });
    expect(devicePixels({ width: 0, height: 0 }, 3)).toEqual({ width: 1, height: 1 });
  });
});

const window = (id: number, app: string, title: string, onScreen = true): ScreenWindow =>
  ({ id, app, title, pid: id, width: 800, height: 600, scale: 2, onScreen });

describe('the source chosen on this device', () => {
  it('requires the desktop marker, an own display and the reserved zero id together', () => {
    const block = desktopBlock('desk');
    expect(screenOf(block)).toMatchObject({ window: 0, desktop: true, ownDisplay: true });
    for (const props of [{ window: 0 }, { window: 0, ownDisplay: true }, { window: 0, desktop: true }, { window: 1, desktop: true, ownDisplay: true }]) {
      expect(screenOf({ ...block, props })).toBeUndefined();
    }
  });

  it('distinguishes a new owner even if the window has the same title and id', () => {
    const first = screenBlock(window(10, 'Safari', 'Docs'), 'docs');
    const second = screenBlock({ ...window(10, 'Safari', 'Docs'), pid: 32 }, 'docs');
    expect(screenSource('host', first)).not.toBe(screenSource('host', second));
    expect(screenSource('host', first)).not.toBe(screenSource('other', first));
  });
});

describe('the windows offered', () => {
  it('are on screen first, each group in the Host’s order', () => {
    const windows = [window(1, 'A', 'a', false), window(2, 'B', 'b'), window(3, 'C', 'c', false), window(4, 'D', 'd')];
    expect(windowsInOrder(windows).map(({ id }) => id)).toEqual([2, 4, 1, 3]);
  });

  it('are named by app and title', () => {
    expect(windowName({ app: 'Safari', title: 'Docs' })).toBe('Safari — Docs');
    expect(windowName({ app: 'Calculator', title: '' })).toBe('Calculator');
    expect(windowName({ app: 'Notes', title: 'Notes' })).toBe('Notes');
  });

  it('puts the distinguishing window title first for App Blocks on narrow tabs', () => {
    const app = { app: 'A long application name', binding: 'a'.repeat(32) };
    expect(windowName({ ...app, title: 'Plan' })).toBe('Plan · A long application name');
    expect(windowName({ ...app, title: 'Calendar' })).toBe('Calendar · A long application name');
    expect(windowName({ ...app, title: app.app })).toBe(app.app);
    expect(windowName({ ...app, title: ' ' })).toBe(app.app);
    expect(windowName({ ...app, app: '', title: 'Notes' })).toBe('Notes');
  });
});

describe('the measurement aid', () => {
  it('is off unless this device turned it on, or the address asks for it', () => {
    expect(measuring({ getItem: () => null }, '')).toBe(false);
    expect(measuring({ getItem: () => '1' }, '')).toBe(true);
    expect(measuring({ getItem: () => null }, '?mock=screens&screenStats')).toBe(true);
  });

  it('says a second’s frames, bytes, queue, keyframes and latency', () => {
    const counts = { received: 0, bytes: 0, decoded: 0, drawn: 0, skipped: 0, dropped: 0, keyframesAsked: 0, latency: { total: 0, count: 0, max: 0 } };
    const measured = measure(counts, { ...counts, received: 60, drawn: 58, bytes: 2_500_000, skipped: 2, keyframesAsked: 1 }, 1, 0, { average: 4.25, max: 9 });
    expect(measured).toEqual({ received: 60, drawn: 58, bytes: 2_500_000, queue: 0, keyframesAsked: 1, dropped: 0, skipped: 2, latency: { average: 4.25, max: 9 } });
    expect(describeMeasured(measured)).toBe('in 60 fps · drawn 58 fps · 2.5 MB/s · queue 0 · keyframes asked 1 · skipped 2 · arrival→paint 4.3 ms (max 9.0)');
  });
});

describe('a display of the window’s own', () => {
  const own = { virtual: true, id: 7, width: 1600, height: 1260, scale: 2, windowWidth: 800, windowHeight: 600, fitted: true };

  it('is described for the measurements when the window is on one, and not otherwise', () => {
    expect(describeDisplay(own)).toBe('display 1600×1260 px @2x · window 800×600 pt');
    expect(describeDisplay({ ...own, fitted: false })).toBe('display 1600×1260 px @2x · window 800×600 pt (not the size asked)');
    expect(describeDisplay({ virtual: false, reason: 'No Accessibility.' })).toBeUndefined();
    expect(describeDisplay(undefined)).toBeUndefined();
    expect(onOwnDisplay(own)).toBe(true);
    expect(onOwnDisplay({ virtual: false })).toBe(false);
    const measured = { received: 1, drawn: 1, bytes: 0, queue: 0, keyframesAsked: 0, dropped: 0, skipped: 0 };
    expect(describeMeasured(measured, describeDisplay(own))).toMatch(/arrival→paint — · display 1600×1260 px @2x · window 800×600 pt$/);
    expect(describeMeasured(measured)).toMatch(/arrival→paint —$/);
  });

  it('is asked for in the Block’s props only when true', () => {
    const block = screenBlock({ id: 4, pid: 70, title: 'Docs', app: 'Safari' });
    expect(screenOf(block)).toEqual({ window: 4, pid: 70, title: 'Docs', app: 'Safari' });
    expect(screenOf({ ...block, props: { ...block.props, ownDisplay: true } })).toEqual({ window: 4, pid: 70, title: 'Docs', app: 'Safari', ownDisplay: true });
    expect(screenOf({ ...block, props: { ...block.props, ownDisplay: 'yes' } })).toEqual({ window: 4, pid: 70, title: 'Docs', app: 'Safari' });
  });
});
