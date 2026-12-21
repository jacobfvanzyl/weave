import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { Comparison, LocalSync, SyncPair, SyncPreview, SyncStatus } from '@/host/project-sync';
import { ProjectSync } from './project-sync';

const project = 'p-' + 'd'.repeat(20);
const attachment = 'a'.repeat(64);
const version = { size: 12, id: 'f'.repeat(64), executable: false };
const base = { revision: 8, revisionId: 'b'.repeat(64) };
const preview: SyncPreview = {
  kind: 'preview',
  project,
  approval: attachment,
  folder: '/Mac/Fieldwork',
  git: true,
  mode: 'match',
  automatic: true,
  base,
  head: base,
  bytes: 128,
  files: 2,
  excluded: 3,
  examples: ['.env', '.git', 'personal'],
  untracked: 1,
  includeUntracked: false,
  notice: '',
};
const snapshot = {
  state: 'clean' as const,
  files: 2,
  bytes: 128,
  base,
  head: base,
  pending: false,
  dirty: false,
  installing: false,
  retained: 0,
  conflicts: [],
  blocked: [],
  conflictsCount: 0,
  blockedCount: 0,
};
const pair: SyncPair = {
  attachment,
  folder: preview.folder,
  stateFolder: '/Mac/.weave-sync-id',
  project,
  automatic: true,
  paused: false,
  detached: false,
  initialized: true,
  running: false,
  retryAt: null,
  observedAt: 1,
  lastSync: 1,
  error: null,
  rescued: null,
  snapshot,
};
const conflict = { path: 'src/draft.md', id: '5'.repeat(64), local: null, remote: version };
const detail: Comparison = {
  kind: 'comparison',
  attachment,
  project,
  conflict,
  macText: null,
  projectText: 'Kept remotely',
  base,
};
const status = (...attachments: SyncPair[]): SyncStatus => ({ kind: 'status', project, attachments });
const button = (name: string) => screen.findByRole('button', { name });
function view(send: LocalSync) {
  render(<ProjectSync project={project} send={send} onFiles={vi.fn()} />);
  const user = userEvent.setup();
  return async (name: string) => user.click(await button(name));
}

it('chooses a native folder and requires the exact preview before installing a login item', async () => {
  let current = status();
  const send = vi.fn<LocalSync>(async (_project, action) => {
    if (action.kind === 'chooseSync') return preview;
    if (action.kind === 'sync' && action.command.kind === 'attach') current = status(pair);
    return current;
  });
  const click = view(send);
  await click('Choose folder');
  await screen.findByText('Review folder sync');
  expect(send.mock.calls.some(([, a]) => a.kind === 'sync' && a.command.kind === 'attach')).toBe(false);
  await click('Start two-way sync');
  await screen.findByText('Up to date');
  expect(send).toHaveBeenCalledWith(project, {
    kind: 'sync',
    command: { kind: 'attach', approval: attachment },
  });
  expect(screen.getByText(preview.folder)).toBeTruthy();
});
it('previews a deletion, then compares and confirms the exact version before changing either copy', async () => {
  let current = status({
    ...pair,
    snapshot: { ...snapshot, state: 'conflict', conflicts: [conflict], conflictsCount: 1 },
  });
  const send = vi.fn<LocalSync>(async (_, action) => {
    if (action.kind === 'sync' && action.command.kind === 'compare') return detail;
    if (action.kind === 'sync' && action.command.kind === 'control') current = status(pair);
    return current;
  });
  const click = view(send);
  await click('Compare');
  expect((await screen.findByLabelText('Changes from Mac to Working Tree')).textContent).toContain(
    'Kept remotely',
  );
  await userEvent.click(screen.getByRole('button', { name: /Mac Deleted/ }));
  expect(screen.getByText(/deletes the file on both sides/)).toBeTruthy();
  expect(send.mock.calls.some(([, a]) => a.kind === 'sync' && a.command.kind === 'control')).toBe(false);
  await click('Confirm deletion');
  await screen.findByText('Up to date');
  expect(send).toHaveBeenCalledWith(project, {
    kind: 'sync',
    command: {
      kind: 'control',
      attachment,
      step: { kind: 'resolve', conflict: conflict.id, choice: 'local' },
    },
  });
});
it('preserves a late save only after stopping its editor and blocks incomplete detach', async () => {
  const blocked = { ...conflict, current: version, original: version };
  let current = status({
    ...pair,
    snapshot: { ...snapshot, state: 'blocked', blockedCount: 1, blocked: [blocked] },
  });
  const send = vi.fn<LocalSync>(async (_, action) => {
    if (action.kind === 'sync' && action.command.kind === 'control')
      current = status({
        ...pair,
        rescued: '/Mac/recovered',
        snapshot: { ...snapshot, pending: true, state: 'pending' },
      });
    return current;
  });
  const click = view(send);
  await click('Recover late save');
  await click('Editor stopped · Save copy');
  await screen.findByText('/Mac/recovered');
  expect(send).toHaveBeenCalledWith(project, {
    kind: 'sync',
    command: { kind: 'control', attachment, step: { kind: 'preserve', version: blocked.id } },
  });
  expect((await button('Detach')).hasAttribute('disabled')).toBe(true);
});
it('shows a retained job after losing the attach reply and never automatically resends the approval', async () => {
  let current = status();
  const send = vi.fn<LocalSync>(async (_, action) => {
    if (action.kind === 'chooseSync') return preview;
    if (action.kind === 'sync' && action.command.kind === 'attach') {
      current = status({ ...pair, paused: true });
      throw Error('Connection interrupted');
    }
    return current;
  });
  const click = view(send);
  await click('Choose folder');
  await click('Start two-way sync');
  await screen.findByText('Paused');
  await waitFor(() =>
    expect(send.mock.calls.filter(([, a]) => a.kind === 'sync' && a.command.kind === 'attach')).toHaveLength(
      1,
    ),
  );
  expect(screen.queryByText('Start two-way sync')).toBeNull();
});
