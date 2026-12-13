import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '@/app/commands';
import { platform } from '@/app/platform';
import { linkAddress } from '@/app/project-links';
import { type MockScenario, useMockController } from '@/app/use-mock-controller';
import { AppShell } from './app-shell';

function Workspace({ scenario = 'list' }: { scenario?: MockScenario }) {
  return <AppShell controller={useMockController(scenario)} />;
}

function search(query: string) {
  act(() => runCommand('palette.open'));
  const input = screen.getByRole('combobox', { name: 'Search work and commands' });
  fireEvent.change(input, { target: { value: query } });
  return input;
}

function actions(query: string) {
  fireEvent.keyDown(search(query), { key: 'Enter', metaKey: true });
  return screen.getByRole('combobox', { name: 'Search actions' });
}

beforeEach(() => localStorage.clear());

describe('commands in search', () => {
  it.each(['>new session', '>NS', '> session new'])('opens New Session for %s even with New Thread enabled', async (query) => {
    render(<Workspace scenario='desk' />);
    const input = search(query);
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('New Session');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('dialog', { name: 'New Session' })).toBeInTheDocument();
  });

  it('shows short names in command mode and only offers actions the Host supports', async () => {
    render(<Workspace scenario='desk' />);
    const input = search('>');
    expect(screen.getByText('>wt')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '>vd' } });
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.change(input, { target: { value: '>wt' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('tab', { name: 'New worktree' })).toHaveAttribute('aria-selected', 'true');
  });

  it('offers an available desktop explicitly and never runs a typed alias without Return', () => {
    render(<Workspace scenario='desktop' />);
    search('>vd');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Open Virtual Desktop');
    expect(document.querySelector('[data-slot="screen-canvas"]')).toBeNull();
  });
});

describe('reusable searches', () => {
  it('copies only the typed work search on request, retaining the query and selection', async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue(undefined);
    render(<Workspace />);
    const input = search('type:bot is:waiting');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const before = input.getAttribute('aria-activedescendant');
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    expect(copy).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('menuitem', { name: 'Copy search link' }));
    expect(copy).toHaveBeenCalledWith('weave://search?q=type%3Abot+is%3Awaiting');
    expect(await screen.findByText('Search link copied')).toBeVisible();
    expect(input).toHaveValue('type:bot is:waiting');
    expect(input).toHaveAttribute('aria-activedescendant', before);
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.change(input, { target: { value: 'different' } });
    expect(screen.queryByText('Search link copied')).toBeNull();
  });

  it('keeps a search available if copying fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(platform(), 'writeClipboard').mockRejectedValue(new Error('unavailable'));
    render(<Workspace />);
    const input = search('is:running');
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Copy search link' }));
    expect(await screen.findByText('Couldn’t copy the search link')).toBeVisible();
    expect(input).toHaveValue('is:running');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('pinning work searches', () => {
  const storage = 'weave.pins.dispatcher-homelab';

  it('saves only on request and reopens the current matches without launching one', async () => {
    const user = userEvent.setup();
    const first = render(<Workspace />);
    const input = search('type:bot is:waiting ');
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    expect(localStorage.getItem(storage)).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Pin search to Home' }));
    expect(await screen.findByText('Search pinned to Home')).toBeVisible();
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue('type:bot is:waiting ');
    expect(JSON.parse(localStorage.getItem(storage)!)).toEqual(['search:type:bot is:waiting']);
    first.unmount();
    render(<Workspace />);
    const home = screen.getByRole('region', { name: 'Pinned searches' });
    const bots = within(home).getByRole('button', { name: /Open search.*Bots.*Needs you.*2 results/ });
    await user.click(bots);
    expect(screen.getByRole('combobox', { name: 'Search work and commands' })).toHaveValue('type:bot is:waiting');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Unpin search from Home' }));
    await user.click(screen.getByRole('button', { name: 'Close search' }));
    expect(screen.queryByRole('region', { name: 'Pinned searches' })).toBeNull();
    expect(JSON.parse(localStorage.getItem(storage)!)).toEqual([]);
  });

  it('counts work only, ignores other pairings and commands, and can remove an empty search', async () => {
    const user = userEvent.setup();
    localStorage.setItem('weave.pins.someone-else', JSON.stringify(['search:private']));
    localStorage.setItem(storage, JSON.stringify(['search:>wt', 'search: ', 'search:New Session', 42]));
    render(<Workspace />);
    const group = screen.getByRole('region', { name: 'Pinned searches' });
    const links = within(group).getAllByRole('button', { name: /Open search/ });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAccessibleName(/New Session.*0 results/);
    await user.click(links[0]);
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByText('No matching work.')).toBeVisible();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog', { name: 'New Session' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Close search' }));
    await user.click(within(group).getByRole('button', { name: /Unpin search.*New Session/ }));
    expect(screen.queryByRole('region', { name: 'Pinned searches' })).toBeNull();
  });

  it('updates a pinned filter when the matching work changes', async () => {
    const user = userEvent.setup();
    localStorage.setItem(storage, JSON.stringify(['search:type:thread is:pinned']));
    render(<Workspace />);
    const chip = screen.getByRole('button', { name: /Open search.*Threads.*Pinned/ });
    expect(chip).toHaveAccessibleName(/0 results/);
    await user.click(screen.getByRole('button', { name: /Pin Fix the flaky reconnect test/ }));
    expect(chip).toHaveAccessibleName(/1 result$/);
    await user.click(chip);
    expect(screen.getByRole('option')).toHaveTextContent('Fix the flaky reconnect test');
  });
});

describe('acting on search results', () => {
  it('combines filters without re-listing a waiting thread as its Session', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    const input = search('is:waiting');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'Bots', checked: false }));
    expect(input).toHaveValue('type:bot is:waiting ');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getByRole('option', { name: /Sentinel/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Scout/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Bots', checked: true })).toBeInTheDocument();
    await user.click(await screen.findByRole('menuitem', { name: 'Clear filters' }));
    expect(input).toHaveValue('');
    expect(screen.getAllByRole('option').length).toBeGreaterThan(3);
  });

  it('clears only the selected filters and waits for an explicit start when there are no results', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    const input = search('type:bot missing-276');
    const dialog = within(screen.getByRole('dialog', { name: 'Commands' }));
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(dialog.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('dialog', { name: 'New Session' })).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Clear filters' }));
    expect(input).toHaveValue('missing-276 ');
    await user.click(dialog.getByRole('button', { name: 'Clear search' }));
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-expanded', 'true');
    fireEvent.change(input, { target: { value: '>missing-276' } });
    expect(dialog.getByRole('status')).toHaveTextContent('No command matches');
    expect(dialog.queryByRole('button', { name: /New Session/ })).toBeNull();
    fireEvent.change(input, { target: { value: 'missing-276' } });
    await user.click(dialog.getByRole('button', { name: /New Session/ }));
    expect(await screen.findByRole('dialog', { name: 'New Session' })).toBeInTheDocument();
  });

  it('deselects the checked filter without dropping words or the other group', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    const input = search('type:bot is:waiting Scout');
    await user.click(screen.getByRole('button', { name: 'Filter results' }));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'Bots', checked: true }));
    expect(input).toHaveValue('is:waiting Scout ');
    expect(screen.getByRole('option', { name: /Scout/ })).toBeInTheDocument();
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('uses the highlighted thread, preserves the search on Escape and resists IME Return', async () => {
    const user = userEvent.setup();
    const clipboard = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue(undefined);
    render(<Workspace scenario='session' />);
    const input = search('type:thread steer handling');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229, metaKey: true });
    expect(screen.queryByRole('combobox', { name: 'Search actions' })).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    const action = screen.getByRole('combobox', { name: 'Search actions' });
    await user.type(action, 'copy thread{Enter}');
    expect(clipboard).toHaveBeenCalledTimes(1);
    expect(clipboard.mock.calls[0][0]).toMatch(/^weave:\/\/thread\/host-mac\/.+/);
    expect(await screen.findByText('Copied to clipboard')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    const restored = screen.getByRole('combobox', { name: 'Search work and commands' });
    expect(restored).toHaveValue('type:thread steer handling');
    expect(restored).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Commands' })).toBeNull();
  });

  it('keeps pin actions bound to the same result and opens Bot management from Home', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    actions('type:bot reader');
    await user.click(screen.getByRole('option', { name: 'Pin to Home' }));
    expect(await screen.findByRole('option', { name: 'Unpin from Home' })).toBeInTheDocument();
    await user.keyboard('{Escape}{Escape}');
    expect(within(screen.getByRole('region', { name: 'Pinned' })).getByText('Reader')).toBeInTheDocument();
    actions('is:pinned');
    await user.click(screen.getByRole('option', { name: /Manage Bot and schedules/ }));
    expect(await screen.findByRole('dialog', { name: /Reader/ })).toBeInTheDocument();
  });

  it('names Return for the selected Project and keeps its primary action first', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    const input = search('type:project weave');
    expect(within(screen.getByRole('dialog', { name: 'Commands' })).getByText('New Session…')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('New Session…');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'New Session' })).toHaveTextContent('weave');
  });

  it('uses the Session of the result to start a worktree', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    const primary = search('type:thread flaky');
    expect(primary).toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole('option'));
    await user.click(screen.getByRole('option', { name: /New worktree from here/ }));
    expect(await screen.findByRole('tab', { name: 'New worktree' })).toHaveAttribute('aria-selected', 'true');
  });

  it.each(['git', 'directory'] as const)('keeps a nested repository as the checkout target inside a %s Project', async (kind) => {
    const root = '/Users/jaco/Documents/VeeZee';
    const list = vi.fn();
    function Nested() {
      const controller = useMockController('desk');
      const projects = [{ id: 'parent', name: 'Parent', kind, locations: [{ hostId: 'host-mac', path: root }] }];
      return <AppShell controller={{ model: { ...controller.model, projects }, actions: {
        ...controller.actions,
        listWorktrees(input) { list(input); return controller.actions.listWorktrees(input); },
      } }} />;
    }
    const user = userEvent.setup();
    render(<Nested />);
    for (const source of ['keyboard', 'result']) {
      if (source === 'keyboard') act(() => runCommand('worktree.new'));
      else {
        actions('type:thread flaky');
        await user.click(screen.getByRole('option', { name: /New worktree from here/ }));
      }
      const dialog = await screen.findByRole('dialog', { name: 'New Session' });
      await waitFor(() => expect(list).toHaveBeenCalledWith({ hostId: 'host-mac', path: root + '/weave' }));
      expect(list).not.toHaveBeenCalledWith({ hostId: 'host-mac', path: root });
      const base = await within(dialog).findByRole('button', { name: 'Start from' });
      expect(base).toHaveTextContent(source === 'keyboard' ? 'origin/main' : 'fix-reconnect');
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      list.mockClear();
    }
  });

  it('does not describe a default-base worktree as starting from a detached HEAD', async () => {
    function DetachedWorkspace() {
      const controller = useMockController('list');
      const { model } = controller;
      const known = model.known?.map((entry) => entry.git ? { ...entry, git: { repo: entry.git.repo } } : entry);
      const threads = model.threads.map((thread) => thread.git ? { ...thread, git: { ...thread.git, branch: undefined } } : thread);
      return <AppShell controller={{ ...controller, model: { ...model, known, threads } }} />;
    }
    const user = userEvent.setup();
    render(<DetachedWorkspace />);
    actions('type:thread flaky');
    expect(screen.queryByRole('option', { name: /from here/ })).toBeNull();
    await user.click(screen.getByRole('option', { name: 'New worktree…' }));
    expect(await screen.findByRole('button', { name: 'Start from' })).toHaveTextContent('origin/main');
  });
});

describe('local Project links', () => {
  it.each(['file:///private', 'http://example.com', 'https://alice:secret@example.com', 'https://example.com/?TOKEN=secret',
    'https://example.com/#access_token=secret', 'javascript:alert(1)', 'https://'])('rejects %s', (address) => {
    expect(() => linkAddress(address)).toThrow();
  });

  it('opens the highlighted link directly in the Return gesture from the actions panel', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    localStorage.setItem('weave.links.dispatcher-homelab', JSON.stringify([
      { id: 'roadmap', name: 'Plan', href: 'https://work.example.org/plan', projectId: 'p-weave' },
    ]));
    render(<Workspace />);
    const action = actions('type:link Plan');
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Open in browser');
    fireEvent.keyDown(action, { key: 'Enter' });
    expect(open).toHaveBeenCalledWith('https://work.example.org/plan', '_blank', 'noopener,noreferrer');
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Commands' })).toBeNull();
  });

  it('creates, edits, searches, opens and forgets an explicit link without fetching it on save', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const app = render(<Workspace />);
    actions('type:project weave');
    await user.click(screen.getByRole('option', { name: /Manage Project links/ }));
    const editor = within(await screen.findByRole('dialog', { name: 'Project links' }));
    await user.type(editor.getByLabelText('Name'), 'Roadmap');
    await user.type(editor.getByLabelText('Address'), 'https://work.example.org/?token=secret');
    await user.click(editor.getByRole('button', { name: 'Add link' }));
    expect(editor.getByRole('alert')).toHaveTextContent('Remove the login');
    expect(localStorage.getItem('weave.links.dispatcher-homelab')).toBeNull();
    await user.clear(editor.getByLabelText('Address'));
    await user.type(editor.getByLabelText('Address'), 'https://work.example.org/tracker');
    await user.click(editor.getByRole('button', { name: 'Add link' }));
    await user.click(editor.getByRole('button', { name: 'Edit Roadmap' }));
    await user.type(editor.getByLabelText('Name'), ' issues');
    await user.click(editor.getByRole('button', { name: 'Save changes' }));
    expect(open).not.toHaveBeenCalled();
    app.unmount();
    render(<Workspace />);
    const input = search('type:link weave roadmap');
    expect(screen.getByRole('option')).toHaveTextContent('Roadmap issues');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(open).toHaveBeenCalledWith('https://work.example.org/tracker', '_blank', 'noopener,noreferrer');
    actions('type:link');
    await user.click(screen.getByRole('option', { name: 'Pin to Home' }));
    await user.click(screen.getByRole('option', { name: /Manage Project links/ }));
    await user.click(await screen.findByRole('button', { name: 'Remove Roadmap issues' }));
    await user.click(screen.getByRole('button', { name: 'Remove link' }));
    await waitFor(() => expect(localStorage.getItem('weave.links.dispatcher-homelab')).toBeNull());
    expect(localStorage.getItem('weave.pins.dispatcher-homelab')).toBe('[]');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('ignores corrupt, stale and cross-Dispatcher data', () => {
    const link = { id: 'x', projectId: 'p-weave', name: 'Roadmap', href: 'https://work.example.org/' };
    localStorage.setItem('weave.links.other', JSON.stringify([link]));
    localStorage.setItem('weave.links.dispatcher-homelab', JSON.stringify([null, { ...link, href: 'data:text/html,hello' }, { ...link, projectId: 'gone' }]));
    render(<Workspace />);
    search('type:link');
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
  });
});
