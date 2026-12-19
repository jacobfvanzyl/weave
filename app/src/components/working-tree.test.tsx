import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { TreeAction, TreeResult } from '../../../protocol/thread/v2';
import { WorkingTreeFiles, type TreeDownload } from '@/host/working-tree';
import { WorkingTreeDialog } from './working-tree';

const base = 'a'.repeat(64),
  newer = 'b'.repeat(64),
  saved = 'c'.repeat(64);
const button = (name: string) => screen.getByRole('button', { name });
function setup(send: (action: TreeAction) => TreeResult, download?: TreeDownload) {
  const close = vi.fn();
  const files = new WorkingTreeFiles(async (req) => {
    if (req.kind !== 'tree') throw Error();
    return { kind: 'tree', result: send(req.action) };
  });
  render(<WorkingTreeDialog files={files} download={download} onClose={close} />);
  return { user: userEvent.setup(), close };
}

it('keeps large files visible and opens small siblings on a later page without reading large bodies', async () => {
  const requests: TreeAction[] = [];
  let fail = true;
  const { user } = setup((action) => {
    requests.push(action);
    if (action.kind === 'read') {
      return {
        kind: 'read', path: action.path, size: 2, executable: false,
        data: btoa('ok'), offset: 0, next: null, revision: base,
      };
    }
    if (action.kind !== 'list') throw Error();
    const page = { kind: 'list' as const, revision: base, path: action.path ?? '' };
    if (action.path) return { ...page, items: [], next: null };
    if (!action.offset)
      return { ...page, items: [{ kind: 'file', path: 'large.bin', size: 256 << 20, executable: false }], next: 1 };
    if (fail) {
      fail = false;
      return { kind: 'refused', reason: 'unavailable' };
    }
    return {
      ...page,
      items: [
        { kind: 'file', path: 'plan.md', size: 2, executable: false },
        { kind: 'directory', path: 'src' },
      ],
      next: null,
    };
  });
  const large = await screen.findByRole('button', { name: /large.bin.*256.0 MiB.*Too large to edit/ });
  expect(large).toHaveProperty('disabled', true);
  await user.click(large);
  expect(requests).toHaveLength(1);
  expect(button('Previous')).toHaveProperty('disabled', true);
  await user.click(button('Next'));
  await screen.findByRole('alert');
  expect(screen.getByText('large.bin')).toBeTruthy();
  await user.click(button('Next'));
  await screen.findByText('2–3');
  expect(screen.queryByText('large.bin')).toBeNull();
  expect(button('Next')).toHaveProperty('disabled', true);
  await user.click(screen.getByText('src'));
  await screen.findByText(/No files yet/);
  await user.click(button('Back to files'));
  await user.click(screen.getByText('plan.md'));
  expect(await screen.findByLabelText('File contents')).toHaveProperty('value', 'ok');
  await user.click(button('Back to files'));
  await screen.findByText('2–3');
  await user.click(button('Previous'));
  await screen.findByText('large.bin');
  expect(requests.slice(1)).toEqual([
    { kind: 'list', offset: 1, revision: base },
    { kind: 'list', offset: 1, revision: base },
    { kind: 'list', path: 'src', offset: 0, revision: base },
    { kind: 'read', path: 'plan.md', revision: base },
    { kind: 'list', offset: 0, revision: base },
  ]);
});

it('retains the draft and retries the exact original operation after a lost save reply', async () => {
  const writes: TreeAction[] = [];
  const { user, close } = setup((action) => {
    if (action.kind === 'list') return { kind: 'list', items: [], revision: base, path: '', next: null };
    if (action.kind !== 'write') throw Error();
    writes.push(action);
    if (writes.length === 1) throw Error('disconnected');
    return { kind: 'saved', path: action.path, key: action.key, revision: saved };
  });
  await screen.findByText(/No files yet/);
  await user.click(button('New file'));
  await user.type(screen.getByLabelText('File path'), 'a.md');
  const area = screen.getByLabelText('File contents');
  await user.type(area, 'my edit');
  await user.click(button('Back to files'));
  expect(screen.getByText('Discard your unsaved edits?')).toBeTruthy();
  await user.click(button('Cancel'));
  await user.click(button('Save'));
  await screen.findByText(/Save unconfirmed/);
  expect(area).toHaveProperty('value', 'my edit');
  expect(area).toHaveProperty('readOnly', true);
  await user.click(button('Retry save'));
  await screen.findByText('Saved');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0]).toMatchObject({ path: 'a.md', expected: base, createOnly: true, data: btoa('my edit') });
  expect(close).not.toHaveBeenCalled();
});

it('keeps the page after a confirmed overwrite and advances the parent folder to the saved revision', async () => {
  const reads: TreeAction[] = [];
  const { user } = setup((action) => {
    if (action.kind === 'write') return { kind: 'saved', path: action.path, revision: saved, key: action.key };
    if (action.kind === 'read') {
      reads.push(action);
      const text = action.revision === base ? 'a' : 'updated';
      return {
        kind: 'read', path: action.path, offset: 0, data: btoa(text), revision: action.revision ?? base,
        size: text.length, executable: false, next: null,
      };
    }
    if (action.kind !== 'list') throw Error();
    const page = { kind: 'list' as const, revision: action.revision ?? base, path: action.path ?? '' };
    const file = { kind: 'file' as const, executable: false, path: 'src/a', size: 262145 };
    if (!action.path) return { ...page, items: [{ kind: 'directory', path: 'src' }], next: null };
    return action.offset
      ? { ...page, items: [{ ...file, path: 'src/b', size: 1 }], next: null }
      : { ...page, items: [file], next: 1 };
  });
  await user.click(await screen.findByText('src'));
  await screen.findByText((262_145).toLocaleString() + ' B');
  await user.click(button('Next'));
  await user.click(await screen.findByText('b'));
  const area = await screen.findByLabelText('File contents');
  fireEvent.change(area, { target: { value: 'updated' } });
  await user.click(button('Save'));
  await screen.findByText('Saved');
  await user.click(button('Back to files'));
  await screen.findByText('7 B');
  expect(button('Previous')).toHaveProperty('disabled', false);
  await user.click(screen.getByText('b'));
  expect(await screen.findByLabelText('File contents')).toHaveProperty('value', 'updated');
  expect(reads[1]).toMatchObject({ revision: saved, path: 'src/b' });
  fireEvent.change(screen.getByLabelText('File contents'), { target: { value: 'discard me' } });
  await user.click(button('Back to files'));
  await user.click(button('Discard'));
  await screen.findByText('7 B');
  await user.click(button('Back to files'));
  await screen.findByText('src');
  expect(screen.getByTitle(saved)).toBeTruthy();
});

it('offers a separate create-only copy on a newer revision and requires deletion confirmation', async () => {
  const changes: TreeAction[] = [];
  const { user } = setup((action) => {
    if (action.kind === 'list')
      return {
        kind: 'list',
        revision: changes.length ? newer : base,
        path: '',
        next: null,
        items: [{ kind: 'file', path: 'plan.md', size: 4, executable: false }],
      };
    if (action.kind === 'read')
      return {
        kind: 'read',
        path: 'plan.md',
        size: 4,
        executable: false,
        data: btoa('plan'),
        offset: 0,
        next: null,
        revision: base,
      };
    changes.push(action);
    if (changes.length === 1) return { kind: 'refused', reason: 'conflict' };
    return { kind: 'saved', path: action.path, revision: saved, key: action.key };
  });
  await user.click(await screen.findByText('plan.md'));
  const area = await screen.findByLabelText('File contents');
  fireEvent.change(area, { target: { value: 'unsaved' } });
  await user.click(button('Save'));
  await screen.findByText(/Working Tree changed/);
  expect(area).toHaveProperty('value', 'unsaved');
  await user.click(button('Save a copy'));
  await user.type(screen.getByLabelText('Destination path'), 'duplicate.md');
  await user.click(button('Save copy'));
  await screen.findByText('Saved');
  expect(changes[1]).toMatchObject({
    kind: 'write',
    path: 'duplicate.md',
    expected: newer,
    createOnly: true,
    data: btoa('unsaved'),
  });
  await user.click(button('Delete'));
  expect(changes).toHaveLength(2);
  await user.click(button('Delete file'));
  await waitFor(() => expect(changes[2]).toMatchObject({ kind: 'remove', expected: saved, path: 'duplicate.md' }));
});

it('exports the listed revision and cancels without opening the editor or losing the page', async () => {
  const size = 9 * 1024 * 1024;
  const download = vi.fn<TreeDownload>(async (_, progress, signal) => {
    progress(12345);
    await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(Error('Cancelled'))));
  });
  const send = vi.fn(() => ({
    kind: 'list' as const, revision: base, path: '', next: null,
    items: [{ kind: 'file' as const, path: 'large.bin', size, executable: false }],
  }));
  const { user } = setup(send, download);
  const copy = await screen.findByRole('button', { name: 'Save a copy of large.bin' });
  await user.click(copy);
  expect(download.mock.calls[0][0]).toEqual({ path: 'large.bin', revision: base, size });
  expect(copy).toHaveProperty('disabled', true);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('12345');
  await user.click(button('Cancel download'));
  await waitFor(() => expect(copy).toHaveProperty('disabled', false));
  expect(download.mock.calls[0][2].aborted).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  download.mockRejectedValueOnce(Error('Integrity check failed'));
  await user.click(copy);
  expect((await screen.findByRole('alert')).textContent).toContain('Integrity check failed');
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('progressbar')).toBeNull();
});
