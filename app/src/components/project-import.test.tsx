import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { FolderReview, LocalFolder } from '@/host/project-folder';
import { FolderImport } from './project-import';

const project = { id: 'p-' + 'a'.repeat(20), name: 'Blue', createdAt: 1 };
const review: FolderReview = {
  project: project.id,
  base: { revision: 9, revisionId: 'b'.repeat(64) },
  git: true,
  head: 'c'.repeat(40),
  files: [{ path: 'src/read.ts', action: 'replace', size: 22, executable: false }],
  includeUntracked: false,
  kept: ['other.md'],
  missing: ['deleted'],
  ignored: ['.env', 'node_modules'],
  untracked: ['untracked'],
  approval: 'd'.repeat(64),
  folder: '/fixture',
  bytes: 22,
  additions: 0,
  replacements: 1,
};
const button = (name: string) => screen.getByRole('button', { name });
function setup(send: LocalFolder) {
  const files = vi.fn();
  function View() {
    const [busy, wait] = useState(false);
    return (
      <FolderImport project={project} send={send} busy={busy} wait={wait} onDone={vi.fn()} onFiles={files} />
    );
  }
  render(<View />);
  return { files, user: userEvent.setup() };
}
it('requires a new review for untracked data and retries the exact selected receipt', async () => {
  const approval = 'f'.repeat(64);
  const send = vi
    .fn<LocalFolder>()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(review)
    .mockResolvedValueOnce({
      ...review,
      approval,
      includeUntracked: true,
      additions: 1,
      files: [...review.files, { path: 'untracked', action: 'add', size: 4222, executable: true }],
    })
    .mockRejectedValueOnce(Error('Upload interrupted'))
    .mockResolvedValueOnce({
      project: project.id,
      changes: 2,
      operation: 'import-' + approval,
      published: { revision: 10, revisionId: 'd'.repeat(64) },
    });
  const { files, user } = setup(send);
  await user.click(button('Choose folder'));
  expect(screen.queryByText('Review import')).toBeNull();
  await user.click(button('Choose folder'));
  expect(screen.getByText('src/read.ts')).toBeVisible();
  expect(screen.getByText('.env')).toBeVisible();
  expect(screen.getByText('Keep in Working Tree')).toBeVisible();
  await user.click(screen.getByRole('checkbox'));
  expect(send).toHaveBeenLastCalledWith(project.id, {
    kind: 'review',
    approval: review.approval,
    include: true,
  });
  expect(screen.getByText('exec')).toBeVisible();
  await user.click(button('Import and replace 1'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Upload interrupted');
  await user.click(button('Import and replace 1'));
  expect(send.mock.calls.slice(-2)).toEqual(Array(2).fill([project.id, { kind: 'import', approval }]));
  await user.click(button('Open files'));
  expect(files).toHaveBeenCalledOnce();
});

it('can inspect a large selection without rendering every row and rejects the wrong Working Tree', async () => {
  const send = vi
    .fn<LocalFolder>()
    .mockResolvedValueOnce({
      ...review,
      files: Array.from({ length: 1001 }, (_, i) => ({ ...review.files[0], path: 'item-' + i })),
    })
    .mockResolvedValueOnce({ ...review, project: 'other' });
  const { user } = setup(send);
  await user.click(button('Choose folder'));
  expect(screen.queryByText('item-1000')).toBeNull();
  await user.type(screen.getByLabelText('Find a reviewed path'), '1000');
  expect(screen.getByText('item-1000')).toBeVisible();
  await user.click(button('Refresh preview'));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('a different Working Tree'));
});
