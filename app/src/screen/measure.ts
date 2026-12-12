// The screen's measurement aid (WVE-236): a developer's switch, off by default, kept by this device
// (`weave.screenStats` in its storage, or `?screenStats` in the page's address), and turned on and
// off from a screen Block's menu. While it's on, each screen's Block shows the second just gone:
// frames received and drawn, bytes, the decoder's queue, keyframes asked for, and how long a frame
// took from arriving in the page to being painted.
import type { PlayerCounts } from './player';

const KEY = 'weave.screenStats';

const listeners = new Set<() => void>();

export function measuring(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage, search = globalThis.location?.search ?? ''): boolean {
  try {
    if (new URLSearchParams(search).has('screenStats')) return true;
    return storage?.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function setMeasuring(on: boolean, storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = globalThis.localStorage) {
  try {
    if (on) storage?.setItem(KEY, '1');
    else storage?.removeItem(KEY);
  } catch {
    // Unavailable: nothing changes.
  }
  for (const listener of listeners) listener();
}

export const onMeasuring = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** One second's measurements. */
export type Measured = {
  received: number;
  drawn: number;
  bytes: number;
  queue: number;
  keyframesAsked: number;
  dropped: number;
  skipped: number;
  /** In milliseconds; none when nothing was painted. */
  latency?: { average: number; max: number };
  /** The core drew the window from its surfaces (the local path): `latency` is from capture to the layer. */
  local?: boolean;
};

/** What the core's layer said of the second just gone (the local path): no bytes, no decoder. */
export const layerMeasured = ({ frames, missed, latencyMs }: { frames: number; missed: number; latencyMs: number }): Measured => ({
  received: frames,
  drawn: frames,
  bytes: 0,
  queue: 0,
  keyframesAsked: 0,
  dropped: missed,
  skipped: 0,
  latency: { average: latencyMs, max: latencyMs },
  local: true,
});

/** What changed between two readings of the counts, over `seconds`. */
export function measure(before: PlayerCounts, after: PlayerCounts, seconds: number, queue: number, latency: { average?: number; max?: number }): Measured {
  const per = (value: number) => Math.round(value / Math.max(seconds, 0.001));
  return {
    received: per(after.received - before.received),
    drawn: per(after.drawn - before.drawn),
    bytes: per(after.bytes - before.bytes),
    queue,
    keyframesAsked: after.keyframesAsked,
    dropped: after.dropped - before.dropped,
    skipped: after.skipped - before.skipped,
    ...(latency.average !== undefined && latency.max !== undefined ? { latency: { average: latency.average, max: latency.max } } : {}),
  };
}

const rate = (bytes: number) => bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB/s` : `${Math.round(bytes / 1000)} kB/s`;

/** The measurements as a line of text, and the display the window is on, when it has one of its own. */
export const describeMeasured = (measured: Measured, display?: string) => measured.local ? [
  'surfaces, no codec',
  `drawn ${measured.drawn} fps`,
  ...(measured.dropped ? [`missed ${measured.dropped}`] : []),
  measured.latency ? `capture→layer ${measured.latency.average.toFixed(1)} ms` : 'capture→layer —',
  ...(display ? [display] : []),
].join(' · ') : [
  `in ${measured.received} fps`,
  `drawn ${measured.drawn} fps`,
  rate(measured.bytes),
  `queue ${measured.queue}`,
  `keyframes asked ${measured.keyframesAsked}`,
  ...(measured.dropped ? [`dropped ${measured.dropped}`] : []),
  ...(measured.skipped ? [`skipped ${measured.skipped}`] : []),
  measured.latency ? `arrival→paint ${measured.latency.average.toFixed(1)} ms (max ${measured.latency.max.toFixed(1)})` : 'arrival→paint —',
  ...(display ? [display] : []),
].join(' · ');
