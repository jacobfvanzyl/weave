import { describe, expect, it } from 'vitest';
import type { ThreadEventNotification, Visual } from '@/chat/transcript-types';
import { follow, recordings } from './fixtures/recordings';
import { deriveTimelineRows, visualCaption } from './timeline';
import { findMessages } from './thread-find';
import { conversationMarkdown } from './thread-outline';

const chart: Visual = {
  handle: 'v-times', revision: 1, title: 'Minutes', text: 'B took 18 minutes.',
  height: 190, bytes: 211, sha256: 'a'.repeat(64),
};
const revision = { ...chart, revision: 2, text: 'Now C takes 21 minutes.', sha256: 'b'.repeat(64) };

function published(...insertions: [number, Visual][]) {
  const recording = structuredClone(recordings.narrate);
  recording.events = recording.events.flatMap((notification): ThreadEventNotification[] => [
    notification,
    ...insertions.filter(([seq]) => seq === notification.seq).map(([, visual]) => ({
      ...notification, event: { kind: 'visual' as const, visual },
    })),
  ]).map((notification, i) => ({ ...notification, seq: i + 1 }));
  return recording;
}

describe('a published Visual', () => {
  it('indexes and copies an adjacent matching answer once without changing its journal', () => {
    const text = 'Done: the parser reads its fixtures from tests/fixtures, and the tests pass.';
    const model = follow(published([21, { ...chart, text }]), 'replayed');
    const rows = deriveTimelineRows(model.entries, false, model);
    expect(findMessages(rows, text).count).toBe(1);
    expect(findMessages(rows, chart.title).count).toBe(1);
    expect(conversationMarkdown(rows).split(text)).toHaveLength(2);
    expect(model.entries.find(row => row.kind === 'visual')).not.toHaveProperty('adjacentReply');
    const solo = deriveTimelineRows(model.entries.filter(row => row.kind === 'visual'), false);
    expect(findMessages(solo, text).count).toBe(1);
    expect(conversationMarkdown(solo)).toBe('## ' + chart.title + '\n\n' + text);
  });

  it('hides only the selected caption that matches the reply beside the chart', () => {
    const text = 'Done: the parser reads its fixtures from tests/fixtures, and the tests pass.';
    const model = follow(published([21, { ...chart, text }], [21, revision]), 'replayed');
    const rows = deriveTimelineRows(model.entries, false, model);
    const visual = rows.find(row => row.kind === 'visual')!.entry;
    expect(visualCaption(visual, visual.revisions[0])).toBeUndefined();
    expect(visualCaption(visual)).toBe(revision.text);
    expect(conversationMarkdown(rows)).toContain(revision.text);
    expect(findMessages(rows, revision.text).count).toBe(1);
    expect(findMessages(rows, text).count).toBe(1);
  });

  it('finds and copies the latest public conclusion, without the history or storage details', () => {
    const model = follow(published([9, chart], [21, revision]), 'replayed');
    const rows = deriveTimelineRows(model.entries, false, model);
    expect(findMessages(rows, 'takes 21')).toMatchObject({ count: 1, current: { rowId: rows[2].id } });
    expect(findMessages(rows, 'B took 18').count).toBe(0);
    expect(findMessages(rows, 'v-times').count).toBe(0);
    const copy = conversationMarkdown(rows);
    expect(copy).toContain('## Minutes\n\nNow C takes 21 minutes.');
    expect(copy).not.toContain(chart.text);
    expect(copy).not.toContain(chart.handle);
    expect(copy).not.toContain(revision.sha256);
  });

  it.each(['live', 'replayed'] as const)('keeps a single original position through folds and revisions (%s)', how => {
    const journal = published([9, chart], [19, revision], [21, revision]);
    const model = follow(journal, how);
    const rows = deriveTimelineRows(model.entries, false, model);
    expect(rows.map(row => row.kind)).toEqual(['message', 'work-log', 'visual', 'work-log', 'message']);
    expect(rows[2]).toMatchObject({ entry: { revisions: [chart, revision] } });
    const live = follow(journal, how, notification => notification.seq > 10);
    const open = deriveTimelineRows(live.entries, true, live);
    expect(open.at(-1)).toMatchObject({ id: rows[2].id, kind: 'visual', entry: { revisions: [chart] } });
  });
});
