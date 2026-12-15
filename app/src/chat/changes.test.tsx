import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { createReviewTranscript } from '@/chat/acp-showcase';
import { changesOf, hasEdits, reportedEdits, withContext } from './changes';
import { EditView } from './edit-view';
import { ChangesSheet } from '@/review/changes-sheet';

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

  it('pairs replacements in wide changes and displays whitespace without altering copied text', async () => {
    const user = userEvent.setup();
    const edits = reportedEdits(createReviewTranscript('review', 0).entries).slice(0, 1);
    edits[0].diff = { path: 'code.ts', oldText: 'a\n\told line\nend\n', newText: 'a\n  new line\nextra\nend\n' };
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    try {
      render(<ChangesSheet edits={edits} onClose={vi.fn()} onReveal={vi.fn()} />);
      const view = screen.getByRole('region', { name: 'Line changes in code.ts' });
      expect(view.querySelectorAll('[data-change]')).toHaveLength(5);
      await user.click(screen.getByRole('button', { name: 'Diff display' }));
      await user.click(screen.getByRole('menuitemcheckbox', { name: 'Side by side on wide screens' }));
      await user.click(screen.getByRole('menuitemcheckbox', { name: 'Show whitespace' }));
      await user.click(screen.getByRole('menuitemcheckbox', { name: 'Blue and amber' }));
      await user.keyboard('{Escape}');
      const pairs = view.querySelectorAll('[data-split-row]');
      expect(pairs).toHaveLength(4);
      expect(pairs[1].textContent).toContain('\told line');
      expect(pairs[1].textContent).toContain('  new line');
      expect(pairs[1].querySelector('[data-whitespace="⇥"]')).toBeTruthy();
      expect(pairs[2].querySelector('[data-change="added"]')).toHaveTextContent('extra');
      expect(pairs[2].querySelector('[data-change="removed"]')).toBeNull();
      expect(pairs[2].querySelector('[data-change="added"]')).toHaveClass('bg-blue-500/10');
    } finally { width.mockRestore(); }
  });

  it('steps through repeated matches across loaded changes and distant folded lines, then restores context', async () => {
    const user = userEvent.setup();
    const edits = reportedEdits(createReviewTranscript('review', 0).entries);
    const tail = 'unchanged\n'.repeat(650) + 'word WORD\n';
    edits[1].diff = { path: 'first.ts', oldText: 'old\n' + tail, newText: 'new\n' + tail };
    edits[0].diff = { path: 'other.ts', oldText: '', newText: 'word here' };
    render(<ChangesSheet edits={edits} onClose={vi.fn()} onReveal={vi.fn()} />);
    const sheet = within(screen.getByRole('dialog', { name: /Thread changes/ }));
    const first = sheet.getByRole('region', { name: 'Edit to first.ts' });
    expect(first).not.toHaveTextContent('word WORD');
    await user.click(sheet.getByRole('searchbox', { name: 'Filter paths' }));
    await user.keyboard('{Meta>}f{/Meta}');
    const find = sheet.getByRole('searchbox', { name: 'Find in changes' });
    expect(find).toHaveFocus();
    await user.keyboard('word');
    expect(sheet.getByText('1 of 3')).toBeVisible();
    expect(first.querySelector('mark')).toHaveTextContent('word');
    expect(first.querySelectorAll('[data-change]').length).toBeLessThan(20);
    await user.keyboard('{Enter}');
    expect(first.querySelector('mark')).toHaveTextContent('WORD');
    await user.click(sheet.getByRole('button', { name: 'Next match' }));
    expect(first.querySelector('mark')).toBeNull();
    expect(sheet.getByRole('region', { name: 'Edit to other.ts' }).querySelector('mark')).toHaveTextContent('word');
    await user.click(sheet.getByRole('button', { name: 'Previous match' }));
    await user.clear(find);
    expect(first).not.toHaveTextContent('word WORD');
    await user.type(sheet.getByRole('searchbox', { name: 'Filter paths' }), 'other');
    expect(sheet.queryByRole('region', { name: 'Edit to first.ts' })).toBeNull();
    expect(sheet.getByRole('button', { name: /Edit 1/ })).toBeVisible();
  });
});
