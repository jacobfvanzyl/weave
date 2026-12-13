import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { createReviewTranscript } from '@/chat/acp-showcase';
import { changesOf, hasEdits, reportedEdits, withContext } from './changes';
import { ChangesSheet, EditView } from './edit-view';

describe('reported file edits', () => {
  it('numbers additions and removals independently and keeps the final newline meaningful', () => {
    const changes = changesOf({ path: 'lib.rs', oldText: 'a\nb\nc', newText: 'a\nB\nC\nc\n' })!;
    expect(changes.added).toBe(3);
    expect(changes.removed).toBe(2);
    expect(changes.lines.map(({ kind, before, after, noNewline }) => [kind, before, after, noNewline])).toEqual([
      ['context', 1, 1, false],
      ['removed', 2, undefined, false],
      ['removed', 3, undefined, true],
      ['added', undefined, 2, false],
      ['added', undefined, 3, false],
      ['added', undefined, 4, false],
    ]);
  });

  it('leaves a bounded amount of unchanged context, with no overlap or renumbering', () => {
    const input = Array.from({ length: 30 }, (_, index) => `L${index + 1}\n`).join('');
    const actual = changesOf({ path: 'file', oldText: input, newText: input.replace('L8\n', 'eight\n').replace('L12\n', 'twelve\n') })!;
    const rows = withContext(actual.lines);
    expect(rows[0]).toEqual({ kind: 'gap', from: 0, count: 4 });
    expect(rows.at(-1)).toEqual({ kind: 'gap', from: 17, count: 15 });
    expect(rows.filter((row) => row.kind !== 'gap' && row.text === 'L10')).toHaveLength(1);
  });

  it('keeps short line changes available if the app is suspended during the comparison', () => {
    const edit = reportedEdits(createReviewTranscript('review', 0).entries)[1];
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now += 100);
    try {
      expect(changesOf(edit.diff)).toMatchObject({ added: 1, removed: 0 });
      // More than a thousand tiny lines still need the time limit.
      expect(changesOf({ path: 'many', oldText: 'a\n'.repeat(600), newText: 'b\n'.repeat(600) })).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves new, empty, non-ASCII, CRLF and very large files', () => {
    expect(changesOf({ path: 'new', newText: '\n❄️\r\n' })?.lines.map(({ text }) => text)).toEqual(['', '❄️']);
    expect(changesOf({ path: 'new', newText: '' })?.lines).toEqual([]);
    expect(changesOf({ path: 'large', newText: 'a'.repeat(400_001) })).toBeUndefined();
    expect(changesOf({ path: 'removed', newText: '', oldText: 'a\n' })?.removed).toBe(1);
  });

  it('retains failed and successive edits to the same path as separate events', () => {
    const entries = createReviewTranscript('review', 0).entries;
    expect(hasEdits(entries)).toBe(true);
    const tool = entries.find((entry) => entry.kind === 'tool' && entry.toolKind === 'edit');
    if (tool?.kind !== 'tool') throw new Error('No recorded edit');
    const edits = reportedEdits([...entries, { ...tool, id: 'again', status: 'failed' }]);
    expect(edits).toHaveLength(3);
    expect(edits[0].diff.path).toEqual(edits[2].diff.path);
    expect(edits[2]).toMatchObject({ id: 'again/0', entryId: 'again', index: 0, status: 'failed' });
    expect(edits[0].prompt?.label).toContain('regression test');
  });

  it('reveals each section of context independently', async () => {
    const user = userEvent.setup();
    const edit = reportedEdits(createReviewTranscript('review', 0).entries)[1];
    render(<EditView diff={edit.diff} />);
    const view = screen.getByRole('region', { name: /Line changes in src\/recent.ts/ });
    const show = within(view).getAllByRole('button');
    expect(show).toHaveLength(2);
    await user.click(show[0]);
    expect(view).toHaveTextContent('import type');
    expect(within(view).getAllByRole('button')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Changes only' }));
    expect(view).not.toHaveTextContent('import type');
    expect(within(view).getAllByRole('button')).toHaveLength(2);
  });

  it('groups edits under the prompt and targets the specific tool call in the transcript', async () => {
    const user = userEvent.setup();
    const edits = reportedEdits(createReviewTranscript('review', 0).entries);
    const reveal = vi.fn();
    render(<ChangesSheet edits={edits} onClose={vi.fn()} onReveal={reveal} />);
    const sheet = screen.getByRole('dialog', { name: /Thread changes/ });
    expect(sheet).toHaveTextContent('2 edits · 2 files');
    expect(within(sheet).getAllByRole('heading', { name: /regression test/ })).toHaveLength(1);
    const file = within(sheet).getByRole('region', { name: 'Edit to src/recent.test.ts' });
    await user.click(within(file).getByRole('button', { name: 'Show in thread' }));
    expect(reveal).toHaveBeenCalledWith(edits[0]);
  });
});
