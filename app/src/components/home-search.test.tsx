import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCommand } from '@/app/commands';
import type { Notes } from '@/app/notes';
import { useMockController } from '@/app/use-mock-controller';
import type { NativeThreads } from '@/host/native-threads';
import { nativeFixture } from '@/host/testing/native-fixture';
import { noteFixture } from '@/host/testing/note-fixture';
import { AppShell } from './app-shell';

function Empty({ client, notes }: { client?: NativeThreads; notes?: Notes }) {
  const controller = useMockController(client ? 'empty' : 'unpaired');
  return <AppShell controller={{ ...controller, model: { ...controller.model, native: client } }} notes={notes} />;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  delete document.documentElement.dataset.deviceIdiom;
  localStorage.clear();
  vi.restoreAllMocks();
});

function find(query: string) {
  act(() => runCommand('palette.open'));
  const input = screen.getByRole('combobox', { name: 'Search work and commands' });
  fireEvent.change(input, { target: { value: query } });
  return input;
}

it('keeps Projects visible without offering to start a Session on a disconnected Host', async () => {
  function Disconnected() {
    const app = useMockController('empty');
    return <AppShell controller={{ ...app, model: {
      ...app.model, projects: [{ id: 'kit', name: 'Field notes', locations: [{ hostId: 'mac', path: '/kit' }] }],
    } }} />;
  }
  render(<Disconnected />);
  const input = find('type:project');
  expect(screen.getByRole('option')).toHaveTextContent('No connected location');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByRole('dialog', { name: 'Connections' })).toBeVisible();
  expect(screen.queryByRole('dialog', { name: 'New Session' })).toBeNull();
});

it('shows a waiting Thread and running terminal with no Hosts and no Sessions on a phone', async () => {
  document.documentElement.dataset.deviceIdiom = 'phone';
  const client = nativeFixture();
  const attach = vi.spyOn(client, 'view');
  render(<Empty client={client} />);
  fireEvent.click(await screen.findByRole('tab', { name: 'Home' }));
  const needs = await screen.findByRole('region', { name: 'Needs you' });
  expect(needs).toHaveTextContent('Approval required');
  const input = find('type:terminal is:running');
  const option = await screen.findByRole('option');
  expect(option).toHaveTextContent('Preview server');
  expect(attach).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'type:process check types' } });
  expect(screen.getByRole('option')).toHaveTextContent('Publication blocked');
  expect(screen.queryByText(/Working directory retained/)).toBeNull();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByText(/Working directory retained/)).toBeVisible();
});

it('opens linked clients from Home and surfaces pending external commands without deciding', async () => {
  const client = nativeFixture(true);
  const decide = vi.spyOn(client, 'decideCompute');
  render(<Empty client={client} />);
  const queue = await screen.findByRole('region', {name:'External commands'});
  expect(queue).toHaveTextContent('Awaiting your approval');
  fireEvent.click(await screen.findByRole('button', {name:'Linked clients'}));
  const dialog = await screen.findByRole('dialog', {name:'Linked clients'});
  expect(await within(dialog).findByText('No linked clients yet.')).toBeVisible();
  expect(decide).not.toHaveBeenCalled();
});

it('opens the original native request and never decides on the person’s behalf', async () => {
  const client = nativeFixture();
  render(<Empty client={client} />);
  await screen.findByRole('region', { name: 'Needs you' });
  const input = find('type:thread is:waiting reconnect');
  expect(screen.getByRole('option')).toHaveTextContent('Approval required');
  fireEvent.keyDown(input, { key: 'Enter' });
  const request = await screen.findByRole('region', { name: 'Approval required' });
  expect(request).toHaveTextContent('Edit src/host/reconnect.test.ts');
  expect(within(request).getByRole('button', { name: 'Allow' })).toBeEnabled();
  expect(within(request).getByRole('button', { name: 'Deny' })).toBeEnabled();
});

it('checks an old Home entry against a fresh attachment after a decision on a second device', async () => {
  const client = nativeFixture();
  render(<Empty client={client} />);
  const region = await screen.findByRole('region', { name: 'Needs you' });
  const other = client.view(client.ids()![0], false);
  const done = other.subscribe(() => {});
  try {
    await waitFor(() => expect(other.snapshot().state?.pending).toBe('permit'));
    other.command({ kind: 'answer', requestId: 'permit', answer: { kind: 'decision', allow: false } }, 'test');
    await waitFor(() => expect(other.snapshot().state?.pending).toBeNull());
  } finally { done(); }

  fireEvent.click(within(region).getByRole('button', { name: /Open Thread Fix the reconnect test/ }));
  expect(await screen.findByText('That request is no longer current.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'View current Thread' }));
  expect(screen.queryByText('That request is no longer current.')).toBeNull();
});

it('searches only local titles before pairing, opens by ID on iPad and fetches previews only in Recent', async () => {
  document.documentElement.dataset.deviceIdiom = 'pad';
  const pencil = vi.fn(async () => {});
  const notes = { ...noteFixture(), pencil };
  const load = vi.spyOn(notes, 'load');
  const recent = vi.spyOn(notes, 'recent');
  render(<Empty notes={notes} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Find a note' }));
  const input = screen.getByRole('combobox', { name: 'Search note titles' });
  expect(await screen.findByRole('option', { name: /Untitled note/ })).toBeVisible();
  expect(screen.queryByText(/Private sketch/)).toBeNull();
  for (const value of ['private sketch', 'shelf heights', 'this device', '> settings']) {
    fireEvent.change(input, { target: { value } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  }
  fireEvent.change(input, { target: { value: 'studio' } });
  expect(screen.getByRole('option')).toHaveTextContent('Sketches for the studio');
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(pencil).toHaveBeenCalledWith('b'));
  expect(load).not.toHaveBeenCalled();
  expect(recent).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Recent notes' }));
  expect(await screen.findByText('Private sketch caption')).toBeVisible();
  expect(recent).toHaveBeenCalledOnce();
});

it('recovers note titles separately and keeps the process list available during a local failure', async () => {
  const client = nativeFixture();
  const notes = noteFixture();
  const titles = vi.spyOn(notes, 'titles').mockRejectedValue(new Error('unavailable'));
  const recent = vi.spyOn(notes, 'recent');
  render(<Empty client={client} notes={notes} />);
  await screen.findByRole('region', { name: 'Needs you' });
  const input = find('type:process is:running');
  expect(await screen.findByRole('option')).toHaveTextContent('Preview server');
  fireEvent.change(input, { target: { value: 'type:note' } });
  const palette = within(screen.getByRole('dialog'));
  expect(palette.queryByText(/No matching notes/)).toBeNull();
  titles.mockResolvedValue([{ id: 'b', title: 'Recovered title', updated: Date.now() }]);
  fireEvent.click(palette.getByRole('button', { name: 'Retry' }));
  expect(await palette.findByRole('option')).toHaveTextContent('Recovered title');
  expect(recent).not.toHaveBeenCalled();
});

it('pins only a local ID, then shows the current title when Pencil finishes without a focus event', async () => {
  const user = userEvent.setup();
  const notes = noteFixture();
  const stop = vi.fn();
  let changed: () => void;
  notes.onTitlesChanged = refresh => { changed = refresh; return stop; };
  const titles = vi.spyOn(notes, 'titles');
  const { unmount } = render(<Empty client={nativeFixture()} notes={notes} />);
  await screen.findByRole('region', { name: 'Needs you' });
  const input = find('type:note Release');
  expect(await screen.findByRole('option')).toHaveTextContent('Release checklist');
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
  expect(screen.queryByRole('option', { name: /Copy|Share/ })).toBeNull();
  await user.click(await screen.findByRole('option', { name: 'Pin to Home' }));
  expect(await screen.findByRole('option', { name: 'Unpin from Home' })).toBeVisible();
  await user.keyboard('{Escape}{Escape}');
  const pinned = await screen.findByRole('region', { name: 'Pinned' });
  expect(pinned).toHaveTextContent('Release checklist');
  const saved = localStorage.getItem('weave.pins.dispatcher-homelab');
  expect(saved).toContain('note:a');
  expect(saved).not.toContain('Release checklist');
  // An older read can return after the native finish event.
  let finish!: (titles: Awaited<ReturnType<Notes['titles']>>) => void;
  titles.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  act(() => changed());
  titles.mockResolvedValue([{ id: 'a', title: 'Ready for the train', updated: Date.now() }]);
  act(() => changed());
  await within(pinned).findByText('Ready for the train');
  await act(async () => finish([]));
  expect(pinned).toHaveTextContent('Ready for the train');
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});
