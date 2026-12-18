import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '@/app/commands';
import { blankNote, NoteWriter, type Notes, type Page } from '@/app/notes';
import * as platforms from '@/app/platform';
import { NoteLibrary, QuickNote } from './quick-note';

function setup() {
  const notes = {
    titles: vi.fn<Notes['titles']>().mockResolvedValue([]),
    save: vi.fn(async (page: Page) => page.revision + 1),
    load: vi.fn(async () => blankNote()),
    recent: vi.fn<Notes['recent']>().mockResolvedValue([]),
    finish: vi.fn<Notes['finish']>().mockResolvedValue(undefined),
  };
  vi.spyOn(platforms, 'platform').mockReturnValue({ ...platforms.platform(), notes });
  render(<NoteLibrary><QuickNote /></NoteLibrary>);
  return notes;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('device notes', () => {
  it('drains the latest edit after a delayed save with the acknowledged revision', async () => {
    const notes = setup();
    let release!: (revision: number) => void;
    notes.save.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const writer = new NoteWriter(notes, 0);
    const { page } = blankNote();
    void writer.edit(page);
    void writer.edit({ ...page, title: 'old' });
    void writer.edit({ ...page, title: 'latest' });
    expect(notes.save).toHaveBeenCalledOnce();
    release(1);
    expect(await writer.flush()).toBe(2);
    expect(notes.save).toHaveBeenLastCalledWith({ ...page, title: 'latest', revision: 1 });
  });

  it('cancels blank capture and returns to the underlying screen', async () => {
    const user = userEvent.setup();
    const notes = setup();
    await user.click(screen.getByRole('button', { name: 'New note' }));
    await user.click(await screen.findByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'New note' })).toBeTruthy();
    expect(notes.save).not.toHaveBeenCalled();
    expect(notes.finish).not.toHaveBeenCalled();
  });

  it('keeps paragraphs together and exports the latest ordered cells after a split', async () => {
    const user = userEvent.setup();
    const notes = setup();
    act(() => { runCommand('note.new'); });
    const text = await screen.findByRole('textbox', { name: 'Note text' });
    await user.type(text, 'one{Enter}{Enter}two');
    expect(screen.getAllByRole('textbox', { name: 'Note text' })).toHaveLength(1);
    const original = notes.save.mock.calls[0][0].cells[0].id;
    await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}');
    await user.click(screen.getByRole('button', { name: 'Cell actions' }));
    await user.click(await screen.findByText('Split at cursor'));
    const page = notes.save.mock.calls.at(-1)![0];
    expect(page.cells.map((c) => c.text)).toEqual(['one\n\n', 'two']);
    expect(page.cells[0].id).toBe(original);
    expect(page.cells[1].id).not.toBe(original);
    await user.click(screen.getByRole('button', { name: 'Export .cpr' }));
    expect(notes.finish).toHaveBeenCalledWith(page.id, page.revision + 1, true);
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('keeps unsaved text visible and retries before allowing dismissal', async () => {
    const user = userEvent.setup();
    const notes = setup();
    notes.save.mockRejectedValue(new Error('full'));
    act(() => { runCommand('note.new'); });
    await user.type(await screen.findByRole('textbox', { name: 'Note text' }), 'save me');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(notes.finish).not.toHaveBeenCalled();
    notes.save.mockResolvedValue(1);
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(notes.finish).toHaveBeenCalledOnce());
    expect(notes.save.mock.calls.at(-1)![0].cells[0].text).toBe('save me');
  });

  it('reopens ink with its portable fallback and edits only the caption', async () => {
    const user = userEvent.setup();
    const notes = setup();
    notes.recent.mockResolvedValue([{ id: 'a', title: 'Field notes', excerpt: 'river', updated: 1, thumbnail: 'abc' }]);
    notes.load.mockResolvedValue({ page: { id: 'a', revision: 42, title: 'Field notes', cells: [{ id: 'b', text: 'river', ink: 'c' }] }, images: { c: 'abcd' } });
    act(() => { runCommand('notes.recent'); });
    await user.click(await screen.findByText('Field notes'));
    expect((await screen.findByRole('img', { name: 'river' })).getAttribute('src')).toBe('data:image/png;base64,abcd');
    await user.type(screen.getByRole('textbox', { name: 'Ink caption' }), 's');
    expect(notes.save.mock.calls[0][0].cells).toEqual([{ id: 'b', text: 'rivers', ink: 'c' }]);
  });
});
