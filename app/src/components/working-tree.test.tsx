import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { TreeAction, TreeResult } from '../../../protocol/thread/v2';
import { WorkingTreeFiles } from '@/host/working-tree';
import { WorkingTreeDialog } from './working-tree';

const base = 'a'.repeat(64),
  newer = 'b'.repeat(64),
  saved = 'c'.repeat(64);
const button = (name: string) => screen.getByRole('button', { name });
function setup(send: (action: TreeAction) => TreeResult) {
  const close = vi.fn();
  const files = new WorkingTreeFiles(async (req) => {
    if (req.kind !== 'tree') throw Error();
    return { kind: 'tree', result: send(req.action) };
  });
  render(<WorkingTreeDialog files={files} onClose={close} />);
  return { user: userEvent.setup(), close };
}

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
