// bun scripts/measure-thread.ts
// Compare the same public frames through both app adapters. No WebView,
// network, credentials or model. Measure receive through store publication.
import assert from 'node:assert/strict';
import type { Body, Frame } from '../../protocol/thread/v2';
import { NativeView } from '../src/host/native-threads';

const id = 'wt-0123456789012345678901';
const cursor = (entryId: number) => ({ generation: 'fixture', entryId });
const frame = (body: Body) => JSON.stringify({ protocol: 'weave.thread.v2', threadId: id, body } satisfies Frame);
const state = (head: number, active: string | null, partial = '') => frame({
  kind: 'state', head: cursor(head), active, partial, closed: false, home: null, pending: null, queued: [],
});
const history: string[] = [];
const turns = 250;
for (let i = 0; i < turns; i++) {
  const entry = i * 4;
  history.push(
    frame({ kind: 'entry', cursor: cursor(entry + 1), item: { kind: 'input', turnId: String(i), text: 'Read a sample' } }),
    frame({ kind: 'entry', cursor: cursor(entry + 3), item: { kind: 'assistant', text: 'A short answer. '.repeat(16) } }),
    frame({ kind: 'entry', cursor: cursor(entry + 4), item: { kind: 'turnEnded', turnId: String(i), outcome: { kind: 'completed' } } }),
  );
}
history.push(state(turns * 4, 'active'));
const partials = Array.from({ length: 100 }, (_, i) => state(turns * 4, 'active', 'draft '.repeat(i + 1)));

async function measure(agUI: boolean) {
  let receive!: (s: string) => void;
  const view = new NativeView(id, async (events) => {
    receive = events.message;
    return { send() {}, close() {} };
  }, agUI);
  const release = view.subscribe(() => {});
  await Promise.resolve();
  try {
    const start = performance.now();
    history.forEach(receive);
    const live = performance.now();
    partials.forEach(receive);
    const end = performance.now();
    assert.equal(view.snapshot().entries.length, turns * 3);
    assert.equal(view.snapshot().state?.partial, 'draft '.repeat(100));
    if (agUI) assert.equal(view.snapshot().entries[1].message?.role, 'assistant');
    return { history: live - start, drafts: end - live };
  } finally { release(); }
}

const samples = { native: [] as number[][], paired: [] as number[][] };
for (let i = 0; i < 60; i++) {
  for (const flag of [i % 2 === 0, i % 2 === 1]) {
    const { history, drafts } = await measure(flag);
    if (i >= 10) samples[flag ? 'paired' : 'native'].push([history, drafts]);
  }
}
for (const [path, rows] of Object.entries(samples)) {
  const timing = (index: number) => {
    const ms = rows.map((row) => row[index]).sort((a, b) => a - b);
    return { medianMs: ms[24], p95Ms: ms[47] };
  };
  console.log({ path, samples: rows.length, replay750: timing(0), drafts100: timing(1) });
}
