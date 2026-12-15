import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, AppController, RepositoryListing, WorktreeBases } from '@/app/app-controller';
import { runCommand } from '@/app/commands';
import { useMockController } from '@/app/use-mock-controller';
import { composerDrafts, writeComposerDraft } from '@/chat/composer-drafts';
import { saveWorktreeSettings } from '@/session/worktree';
import { AppShell } from './app-shell';
import { NewSessionDialog, type NewSessionTarget } from './new-session-dialog';

const project = '/Users/jaco/Documents/VeeZee/weave';
const checkout = `${project}.feature-keyboard`;
const created = { key: 'mac:thread', sessionKey: `mac:${checkout}` };
const actions = () => ({
  createWorktree: vi.fn<AppActions['createWorktree']>().mockResolvedValue(checkout),
  createFixtureThread: vi.fn<NonNullable<AppActions['createFixtureThread']>>().mockResolvedValue(created),
  startTerminal: vi.fn<NonNullable<AppActions['startTerminal']>>().mockResolvedValue({ id: 't', sessionKey: created.sessionKey }),
});

const listing = (second?: { branch?: string; head?: string }): RepositoryListing => ({
  repo: project, defaultBranch: 'main',
  worktrees: [
    { path: project, primary: true, branch: 'main', changes: true, threads: [] },
    ...(second ? [{ ...second, path: checkout, primary: false, changes: false, threads: [] }] : []),
  ],
});

function Form({ overrides, target, onCreated, onClose, offline }: {
  overrides: Partial<AppActions>;
  target?: NewSessionTarget;
  onCreated?: (thread: typeof created) => void;
  onClose?: () => void;
  offline?: boolean;
}) {
  const controller = useMockController('list');
  const model = offline
    ? { ...controller.model, hosts: controller.model.hosts.map((host) => ({ ...host, status: 'reconnecting' as const })) }
    : controller.model;
  const instance: AppController = { model, actions: { ...controller.actions, ...overrides } };
  return <NewSessionDialog controller={instance} sessions={[]} target={target} onClose={onClose ?? (() => {})} onCreated={onCreated} />;
}

const open = async (overrides: Partial<AppActions> = {}, opts: { onClose?: () => void; onCreated?: (thread: typeof created) => void; newWorktree?: boolean; localBase?: string } = {}) => {
  const user = userEvent.setup();
  const props = { overrides, target: { newWorktree: opts.newWorktree, localBase: opts.localBase }, onClose: opts.onClose, onCreated: opts.onCreated };
  const view = render(<Form {...props} />);
  await user.click(await screen.findByRole('option', { name: /weave/ }));
  await screen.findByRole('tab', { name: 'New worktree' });
  return { user, view, props };
};

const button = (name: string) => screen.getByRole('button', { name });
const start = () => button('Create and start');
const branch = () => screen.getByRole('textbox', { name: 'New branch' });

beforeEach(() => {
  localStorage.clear();
  composerDrafts.clear();
});

describe('choosing where a new Session runs', () => {
  it('loads unchecked local branches on open, retries an empty search and paginates before typing', async () => {
    const calls = actions();
    const list = vi.fn<NonNullable<AppActions['listWorktreeBases']>>()
      .mockRejectedValueOnce(new Error('Could not load branches'))
      .mockResolvedValueOnce({ hasOrigin: true, branches: [{ name: 'main', head: 'abcdef1' }, { name: 'topic', head: 'abcdef2' }], nextCursor: 2 })
      .mockResolvedValueOnce({ hasOrigin: true, branches: [{ name: 'other', head: 'abcdef3' }] });
    const { user } = await open({ ...calls, listWorktreeBases: list });
    await user.click(button('Worktree'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load branches');
    await user.click(button('Try again'));
    const option = await screen.findByRole('option', { name: /topic.*Check out/ });
    await user.click(button('Show more'));
    expect(await screen.findByRole('option', { name: /other.*Check out/ })).toBeVisible();
    expect(option).toBeVisible();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ query: '', cursor: 2 }));
    expect(calls.createWorktree).not.toHaveBeenCalled();
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'removed', original: { branch: 'topic' }, latest: undefined, allowed: false },
    { state: 'on another branch', original: { branch: 'topic' }, latest: { branch: 'other' }, allowed: false },
    { state: 'detached at another commit', original: { head: 'abc' }, latest: { head: 'def' }, allowed: false },
    { state: 'detached at the same commit', original: { head: 'abc' }, latest: { head: 'abc' }, allowed: true },
    { state: 'a branch with a new commit', original: { branch: 'topic', head: 'abc' }, latest: { branch: 'topic', head: 'def' }, allowed: true },
  ])('checks the selected Local worktree on Start when it is $state', async ({ original, latest, allowed }) => {
    const calls = actions();
    const listWorktrees = vi.fn<AppActions['listWorktrees']>().mockResolvedValueOnce(listing(original)).mockResolvedValue(listing(latest));
    const { user } = await open({ ...calls, listWorktrees });
    await user.click(button('Worktree'));
    await user.click(screen.getByRole('option', { name: /topic|Detached HEAD/ }));
    await user.click(button('Start'));
    expect(listWorktrees).toHaveBeenCalledTimes(2);
    expect(calls.createWorktree).not.toHaveBeenCalled();
    if (allowed) {
      expect(calls.createFixtureThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: checkout }));
    } else {
      expect(calls.createFixtureThread).not.toHaveBeenCalled();
      expect(button('Start')).toBeDisabled();
      expect(screen.getByText(/choose a worktree again/i)).toBeVisible();
    }
  });

  it.each(['reconnected', 'reopened'])('ignores a pending checkout validation after the dialog is %s', async (state) => {
    const calls = actions();
    const onClose = vi.fn();
    const listed = listing({ branch: 'topic' });
    let finish!: (data: RepositoryListing) => void;
    const listWorktrees = vi.fn<AppActions['listWorktrees']>()
      .mockResolvedValueOnce(listed)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(listed);
    const { user, view, props } = await open({ ...calls, listWorktrees }, { onClose });
    await user.click(button('Worktree'));
    await user.click(screen.getByRole('option', { name: /topic/ }));
    await user.click(button('Start'));
    expect(button('Cancel')).toBeDisabled();
    if (state === 'reopened') view.rerender(<Form {...props} target={undefined} />);
    else view.rerender(<Form {...props} offline />);
    view.rerender(<Form {...props} />);
    await act(async () => finish(listed));
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    if (state === 'reopened') expect(screen.getByRole('combobox', { name: 'Find a Project' })).toBeVisible();
    else {
      expect(await screen.findByRole('alert')).toHaveTextContent('Host connection changed');
      expect(button('Start')).toBeEnabled();
    }
  });

  it.each(['checkout', 'thread'])('a late %s response cannot launch more work or close a replacement form', async (pending) => {
    const calls = actions();
    const onClose = vi.fn();
    const onCreated = vi.fn();
    const forThread = vi.fn<NonNullable<AppActions['forThread']>>();
    let finish!: () => void;
    if (pending === 'checkout') {
      calls.createWorktree.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(checkout); }));
    } else {
      calls.createFixtureThread.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(created); }));
    }
    const { user, view, props } = await open({ ...calls, forThread }, { newWorktree: true, onClose, onCreated });
    await user.click(button('Add a first message'));
    await user.type(screen.getByLabelText('First message'), 'Keep this draft');
    await user.click(button('Start and send'));
    expect(button('Cancel')).toBeDisabled();
    view.rerender(<Form {...props} target={undefined} />);
    view.rerender(<Form {...props} />);
    await act(async () => finish());
    expect(screen.getByRole('combobox', { name: 'Find a Project' })).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(forThread).not.toHaveBeenCalled();
    if (pending === 'checkout') expect(calls.createFixtureThread).not.toHaveBeenCalled();
    else expect(composerDrafts.get(created.key)?.text).toBe('Keep this draft');
  });

  it('uses an existing worktree immediately, even when its branch is also in the local search results', async () => {
    const calls = actions();
    const { user } = await open(calls);
    await user.click(button('Worktree'));
    const find = screen.getByRole('combobox', { name: 'Find a worktree' });
    await user.type(find, 'fix-reconnect');
    await waitFor(() => expect(screen.queryByText('Looking up local branches…')).toBeNull());
    expect(screen.getAllByRole('option', { name: /fix-reconnect/ })).toHaveLength(1);
    await user.keyboard('{Enter}');
    expect(button('Worktree')).toHaveTextContent('fix-reconnect');
    expect(button('Worktree')).toHaveAccessibleDescription(/fix-reconnect/);
    await user.click(button('Start'));
    expect(calls.createWorktree).not.toHaveBeenCalled();
    expect(calls.createFixtureThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: expect.stringMatching(/fix-reconnect$/) }));
  });

  it('offers an unchecked local branch for a separate checkout and never fetches or starts it while searching', async () => {
    const calls = actions();
    const { user } = await open(calls);
    await user.click(button('Worktree'));
    const find = screen.getByRole('combobox', { name: 'Find a worktree' });
    await user.type(find, 'release/v2');
    expect(await screen.findByText('No matching worktrees or local branches')).toBeInTheDocument();
    expect(screen.queryByRole('listbox', { name: 'Worktrees' })).toBeNull();
    await user.clear(find);
    await user.type(find, 'terminal-tabs');
    expect(await screen.findByRole('option', { name: /feature\/terminal-tabs.*Check out in a new worktree/ })).toBeVisible();
    await user.keyboard('{Enter}');
    expect(button('Worktree')).toHaveTextContent('feature/terminal-tabs');
    expect(calls.createWorktree).not.toHaveBeenCalled();
    await user.click(start());
    expect(calls.createWorktree).toHaveBeenCalledWith({ hostId: 'host-mac', repo: project, branch: 'feature/terminal-tabs', requireLocal: true });
    expect(calls.createFixtureThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: checkout }));
  });

  it('returns to the same Project with the intended Host, base, branch, agent and first message', async () => {
    function TwoHosts() {
      const controller = useMockController('list');
      const hosts = controller.model.hosts;
      const mac = hosts[0];
      const locations = [{ hostId: hosts[1].id, path: '/srv/foo' }, { hostId: mac.id, path: project }];
      const projects = [{ ...controller.model.projects![0], locations }];
      return <NewSessionDialog target={target} controller={{ ...controller, model: { ...controller.model, projects } }}
        sessions={[]} onClose={() => {}} />;
    }
    const target = { projectId: 'p-weave', hostId: 'host-mac' };
    const user = userEvent.setup();
    render(<TwoHosts />);
    await user.click(await screen.findByRole('tab', { name: 'New worktree' }));
    await user.click(await screen.findByRole('button', { name: 'Start from' }));
    await user.click(screen.getByRole('option', { name: /fix-reconnect/ }));
    expect(button('Start from')).toHaveAccessibleDescription(/fix-reconnect Local/);
    expect(button('Project')).toHaveAccessibleDescription('weave');
    await user.type(branch(), 'feature/keyboard');
    await user.selectOptions(screen.getByLabelText('Start with'), 'Codex');
    await user.click(button('Add a first message'));
    await user.type(screen.getByLabelText('First message'), 'Ready when I am');
    await user.click(button('Project'));
    await user.click(screen.getByRole('option', { name: /weave/ }));
    expect(screen.getByLabelText('Host')).toHaveValue('host-mac');
    expect(branch()).toHaveValue('feature/keyboard');
    expect(button('Start from')).toHaveTextContent('fix-reconnect');
    expect(screen.getByLabelText('Start with')).toHaveDisplayValue('Codex');
    expect(screen.getByLabelText('First message')).toHaveValue('Ready when I am');
  });

  it('preserves the New Session draft when cancelling a clone and on return from a successful clone', async () => {
    function CloneDesk() {
      const controller = useMockController('list');
      const hosts = controller.model.hosts.map((host) => ({ ...host, canClone: true }));
      const [projects, setProjects] = useState(controller.model.projects!);
      const model = { ...controller.model, hosts, projects, canCloneProjects: true };
      const actions: AppActions = {
        ...controller.actions,
        listWorktrees: async ({ path }) => ({
          repo: path, worktrees: [{ path, primary: true, branch: 'main', changes: false, threads: [] }],
        }),
        async cloneProject({ hostId }) {
          const location = { hostId, path: '/srv/weave' };
          const project = { ...projects[0], locations: [...projects[0].locations, location] };
          setProjects([project]);
          return { project, location };
        },
      };
      return <AppShell controller={{ model, actions }} />;
    }
    render(<CloneDesk />);
    const user = userEvent.setup();
    await user.click(button('New Session in weave'));
    await user.click(await screen.findByRole('tab', { name: 'New worktree' }));
    await user.type(branch(), 'feature/draft');
    await user.click(button('Add a first message'));
    await user.type(screen.getByLabelText('First message'), 'Start on the right Host');
    for (const action of ['Cancel', 'Clone']) {
      await user.click(button('Clone to build…'));
      const dialog = await screen.findByRole('dialog', { name: 'Clone weave' });
      await user.click(within(dialog).getByRole('button', { name: action }));
      const form = await screen.findByRole('form', { name: 'New Session' });
      expect(await within(form).findByLabelText('New branch')).toHaveValue('feature/draft');
      expect(within(form).getByLabelText('First message')).toHaveValue('Start on the right Host');
      if (action === 'Clone') expect(within(form).getByLabelText('Host')).toHaveDisplayValue('build');
    }
  });

  it('does not silently recreate a vanished local pick, while a manually entered branch can still be created', async () => {
    const calls = actions();
    calls.createWorktree.mockRejectedValueOnce(new Error('That local branch no longer exists'));
    const { user } = await open(calls);
    await user.click(button('Worktree'));
    await user.click(await screen.findByRole('option', { name: /feature\/terminal-tabs.*Check out/ }));
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer exists');
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ requireLocal: true });
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Worktree' }));
    await user.click(button('Check out a branch…'));
    await user.type(screen.getByLabelText('Branch to check out'), 'feature/terminal-tabs');
    await user.click(button('Use branch'));
    await user.click(start());
    expect(calls.createWorktree.mock.calls[1][0]).toEqual({ hostId: 'host-mac', repo: project, branch: 'feature/terminal-tabs' });
    expect(calls.createFixtureThread).toHaveBeenCalledOnce();
  });

  it.each(['local', 'remote', 'from here'])('can start from the exact upstream of a %s pick', async (kind) => {
    const calls = actions();
    const fetch = { remote: 'team/fork', name: 'trunk' };
    const listWorktreeBases = async () => ({ hasOrigin: true, branches: [
      { name: 'dev', head: '1111111', fetch },
      { name: 'dev', remote: 'origin', head: '2222222' },
      { ...fetch, head: '3333333', fetch },
    ] });
    const user = userEvent.setup();
    const target = { hostId: 'host-mac', projectId: 'p-weave', newWorktree: true, localBase: kind === 'from here' ? 'dev' : undefined };
    render(<Form overrides={{ ...calls, listWorktreeBases }} target={target} />);
    await screen.findByRole('button', { name: 'Start from' });
    if (kind !== 'from here') {
      await user.click(button('Start from'));
      await user.click(screen.getByRole('option', { name: kind === 'local' ? /^dev.*Local/ : /team\/fork\/trunk.*Fetch/ }));
    }
    if (kind !== 'remote') {
      expect(button('Start from')).toHaveTextContent('devLocal');
      await user.click(screen.getByRole('checkbox', { name: 'Fetch team/fork/trunk on start' }));
    }
    expect(button('Start from')).toHaveTextContent('team/fork/trunk');
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'trunk', fetchFrom: 'team/fork' });
  });

  it('does no Git writes when switching modes, choosing bases or cancelling', async () => {
    const calls = actions();
    const onClose = vi.fn();
    const { user } = await open(calls, { onClose });
    expect(screen.getByRole('tab', { name: 'Local' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'New worktree' }));
    expect(await screen.findByRole('button', { name: 'Start from' })).toHaveTextContent('origin/main');
    await user.click(button('Start from'));
    await user.click(screen.getByRole('option', { name: /fix-reconnect/ }));
    expect(button('Start from')).toHaveTextContent('fix-reconnect');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    await user.type(branch(), 'feature/keyboard');
    await user.click(screen.getByRole('tab', { name: 'Local' }));
    await user.click(screen.getByRole('tab', { name: 'New worktree' }));
    expect(branch()).toHaveValue('feature/keyboard');
    await user.click(button('Cancel'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(calls.createWorktree).not.toHaveBeenCalled();
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
  });

  it('asks origin for its current default even if the last known branch has been renamed', async () => {
    const calls = actions();
    const { user } = await open(calls, { newWorktree: true });
    const suggested = branch().getAttribute('placeholder');
    expect(suggested).toMatch(/^weave\//);
    expect(button('Start from')).toHaveTextContent('origin/main');
    expect(screen.getByRole('checkbox')).toHaveAccessibleName(/current default/);
    await user.click(start());
    expect(calls.createWorktree).toHaveBeenCalledWith({
      hostId: 'host-mac', repo: project, branch: suggested, fetchFrom: 'origin',
    });
    expect(calls.createFixtureThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: checkout }));
  });

  it('keeps an explicitly chosen origin branch and a typed branch name through reconnect', async () => {
    const calls = actions();
    const { user, view, props } = await open(calls);
    await user.click(screen.getByRole('tab', { name: 'New worktree' }));
    await user.click(await screen.findByRole('button', { name: 'Start from' }));
    await user.click(screen.getByRole('option', { name: /origin\/release\/v2/ }));
    await user.type(branch(), 'feature/keyboard');
    view.rerender(<Form {...props} offline />);
    expect(screen.queryByRole('button', { name: 'Start from' })).not.toBeInTheDocument();
    view.rerender(<Form {...props} />);
    expect(await screen.findByRole('button', { name: 'Start from' })).toHaveTextContent('origin/release/v2');
    expect(branch()).toHaveValue('feature/keyboard');
    expect(button('Start from')).toHaveTextContent('Fetch on start');
    await user.click(start());
    expect(calls.createWorktree).toHaveBeenCalledWith({
      hostId: 'host-mac', repo: project, branch: 'feature/keyboard', base: 'release/v2', fetchFrom: 'origin',
    });
  });

  it('distinguishes a pinned origin branch from following the default even if they currently match', async () => {
    const calls = actions();
    calls.createWorktree.mockRejectedValueOnce(new Error('Branch renamed'));
    const { user } = await open(calls, { newWorktree: true });
    await user.click(button('Start from'));
    await user.click(screen.getByRole('option', { name: /origin\/main/ }));
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'main', fetchFrom: 'origin' });
    await user.click(await screen.findByRole('button', { name: 'Start from' }));
    await user.click(screen.getByRole('option', { name: /Origin default/ }));
    await user.click(start());
    const retry = calls.createWorktree.mock.calls[1][0];
    expect(retry.fetchFrom).toBe('origin');
    expect(retry).not.toHaveProperty('base');
    expect(retry.branch).toBe(calls.createWorktree.mock.calls[0][0].branch);
  });

  it('never silently downgrades an explicit fetch to a cached commit after reconnect', async () => {
    const calls = actions();
    let hasOrigin = true;
    const { user, view, props } = await open({
      ...calls, listWorktreeBases: async () => ({
        hasOrigin, branches: [{ name: 'main', head: '1234567', remote: 'origin' }],
      }),
    }, { newWorktree: true });
    await user.click(button('Start from'));
    await user.click(screen.getByRole('option', { name: /origin\/main/ }));
    view.rerender(<Form {...props} offline />);
    hasOrigin = false;
    view.rerender(<Form {...props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Origin is unavailable');
    expect(start()).toBeDisabled();
    await user.click(button('Start from'));
    await user.click(screen.getByRole('option', { name: /origin\/main.*Cached/ }));
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'refs/remotes/origin/main' });
    expect(calls.createWorktree.mock.calls[0][0]).not.toHaveProperty('fetchFrom');
  });

  it('uses the cached default of a non-origin remote when there is no matching local branch', async () => {
    const calls = actions();
    const { user } = await open({
      ...calls,
      listWorktrees: async () => ({
        repo: project, defaultBranch: 'stable',
        worktrees: [{ path: project, primary: true, branch: 'topic', changes: true, threads: [] }],
      }),
      listWorktreeBases: async () => ({
        hasOrigin: false, branches: [{ name: 'stable', remote: 'upstream', head: '1234567' }, { name: 'topic', head: '7654321' }],
      }),
    }, { newWorktree: true });
    expect(await screen.findByRole('button', { name: 'Start from' })).toHaveTextContent('upstream/stableCached');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'refs/remotes/upstream/stable' });
    expect(calls.createWorktree.mock.calls[0][0]).not.toHaveProperty('fetchFrom');
  });

  it('shows the actual local branch and warns about edits when the cached default has vanished', async () => {
    const calls = actions();
    const { user } = await open({
      ...calls,
      listWorktrees: async () => ({
        repo: project, defaultBranch: 'gone',
        worktrees: [{ path: project, primary: true, branch: 'topic', changes: true, threads: [] }],
      }),
      listWorktreeBases: async () => ({ hasOrigin: true, branches: [{ name: 'topic', head: '7654321' }] }),
    }, { newWorktree: true });
    expect(button('Start from')).toHaveTextContent('origin/HEAD');
    await user.click(screen.getByRole('checkbox'));
    expect(button('Start from')).toHaveTextContent('topicLocal');
    expect(screen.getByText(/Uncommitted changes stay/)).toBeVisible();
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'refs/heads/topic' });
  });

  it('avoids checkout conflicts, leaves the selection editable on failure, and can retry locally', async () => {
    const calls = actions();
    calls.createWorktree.mockRejectedValueOnce(new Error('No connection to origin'));
    const { user } = await open(calls, { newWorktree: true });
    await user.type(branch(), 'main');
    expect(start()).toBeDisabled();
    expect(screen.getByText(/already checked out/)).toBeVisible();
    await user.clear(branch());
    await user.type(branch(), 'feature/keyboard');
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('No connection to origin');
    expect(branch()).toHaveValue('feature/keyboard');
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
    await user.click(screen.getByRole('checkbox'));
    expect(button('Start from')).toHaveTextContent('mainLocal');
    await user.click(start());
    expect(calls.createWorktree.mock.calls[1][0]).toEqual({
      hostId: 'host-mac', repo: project, branch: 'feature/keyboard', base: 'refs/heads/main',
    });
    expect(calls.createFixtureThread).toHaveBeenCalledOnce();
  });

  it('keeps a successful checkout selected if the agent could not start', async () => {
    const calls = actions();
    calls.createFixtureThread.mockRejectedValueOnce(new Error('Agent unavailable'));
    const listWorktrees = vi.fn<AppActions['listWorktrees']>().mockResolvedValueOnce(listing()).mockResolvedValue(listing({ branch: 'feature/keyboard' }));
    const { user } = await open({ ...calls, listWorktrees }, { newWorktree: true });
    await user.type(branch(), 'feature/keyboard');
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('The worktree was created');
    await user.click(button('Project'));
    await user.click(screen.getByRole('option', { name: /weave/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('The worktree was created');
    expect(button('Worktree')).toHaveTextContent('feature/keyboard');
    await user.click(button('Start'));
    expect(calls.createWorktree).toHaveBeenCalledOnce();
    expect(calls.createFixtureThread).toHaveBeenCalledTimes(2);
    expect(calls.createFixtureThread.mock.calls[1][0].cwd).toBe(checkout);
    expect(listWorktrees).toHaveBeenCalledTimes(2);
  });

  it('checks the previously created branch again after a failed terminal launch without a reconnect', async () => {
    const calls = actions();
    calls.startTerminal.mockRejectedValueOnce(new Error('Terminal unavailable'));
    const listWorktrees = vi.fn<AppActions['listWorktrees']>().mockResolvedValueOnce(listing()).mockResolvedValue(listing({ branch: 'other' }));
    const { user } = await open({ ...calls, listWorktrees }, { newWorktree: true });
    await user.type(branch(), 'feature/keyboard');
    await user.selectOptions(screen.getByLabelText('Start with'), 'Terminal');
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('The worktree was created');
    await user.click(button('Start'));
    expect(calls.createWorktree).toHaveBeenCalledOnce();
    expect(calls.startTerminal).toHaveBeenCalledOnce();
    expect(button('Start')).toBeDisabled();
    expect(screen.getByText(/choose a worktree again/i)).toBeVisible();
    await user.click(button('Worktree'));
    await user.click(screen.getByRole('option', { name: /other/ }));
    await user.click(button('Start'));
    expect(calls.startTerminal).toHaveBeenCalledTimes(2);
  });

  it.each(['recovery button', 'Local picker'])('reuses a worktree left by a failed hook via the %s only on Start', async (via) => {
    const calls = actions();
    const actualPath = '/other/linked-checkout';
    calls.createWorktree.mockRejectedValueOnce(new Error('Git checkout hook failed'));
    const { user } = await open({
      ...calls,
      listWorktrees: async () => ({
        repo: project, defaultBranch: 'main', worktrees: [
          { path: project, primary: true, branch: 'main', changes: true, threads: [] },
          ...(calls.createWorktree.mock.calls.length
            ? [{ path: actualPath, primary: false, branch: 'fix/hook', changes: true, threads: [] }]
            : []),
        ],
      }),
    }, { newWorktree: true });
    await user.type(branch(), 'fix/hook');
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('Git checkout hook failed');
    const useExisting = await screen.findByRole('button', { name: /Use existing worktree.*fix\/hook/ });
    expect(useExisting).toBeVisible();
    expect(start()).toBeDisabled();
    if (via === 'recovery button') {
      await user.click(useExisting);
    } else {
      await user.click(screen.getByRole('tab', { name: 'Local' }));
      await user.click(button('Worktree'));
      await user.click(within(screen.getByRole('listbox', { name: 'Worktrees' })).getByRole('option', { name: /fix\/hook/ }));
    }
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(button('Worktree')).toHaveTextContent('linked-checkout');
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
    await user.click(button('Start'));
    expect(calls.createWorktree).toHaveBeenCalledOnce();
    expect(calls.createFixtureThread.mock.calls[0][0].cwd).toBe(actualPath);
  });

  it('flattens automatic names only when a local weave branch blocks their prefix', async () => {
    const calls = actions();
    const { user } = await open({
      ...calls,
      listWorktreeBases: async () => ({
        hasOrigin: true, branches: [{ name: 'weave', head: '1234567' }, { name: 'main', head: '7654321' }],
      }),
    }, { newWorktree: true });
    const suggested = branch().getAttribute('placeholder');
    expect(suggested).toMatch(/^weave-[a-f0-9]+$/);
    await user.type(branch(), 'weave/explicit');
    expect(branch()).toHaveValue('weave/explicit');
    await user.clear(branch());
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0].branch).toBe(suggested);
  });

  it.each(['local', 'remote'])('checks an off-page %s branch named weave without reading every page', async (where) => {
    const calls = actions();
    const list = vi.fn<NonNullable<AppActions['listWorktreeBases']>>(({ query }) => Promise.resolve(query === 'weave'
      ? { hasOrigin: true, branches: [{ name: 'weave', head: 'abc', remote: where === 'remote' ? 'origin' : undefined }] }
      : { hasOrigin: true, branches: Array.from({ length: 100 }, (_, i) => ({ name: 'a-' + i, head: 'abc' })), nextCursor: 100 }));
    const { user } = await open({ ...calls, listWorktreeBases: list }, { newWorktree: true });
    await screen.findByRole('button', { name: 'Start from' });
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({ hostId: 'host-mac', repo: project, query: 'weave' });
    const suggested = branch().getAttribute('placeholder');
    expect(suggested).toMatch(where === 'local' ? /^weave-/ : /^weave\//);
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0].branch).toBe(suggested);
  });

  it.each(['available', 'removed', 'switched'])('rechecks the created worktree after reconnect when it is %s', async (state) => {
    const calls = actions();
    calls.createFixtureThread.mockRejectedValueOnce(new Error('Connection closed'));
    const { user, view, props } = await open({
      ...calls,
      listWorktrees: async () => ({
        repo: project, defaultBranch: 'main', worktrees: [
          { path: project, primary: true, branch: 'main', changes: true, threads: [] },
          ...(calls.createWorktree.mock.calls.length && state !== 'removed'
            ? [{ path: checkout, primary: false, branch: state === 'switched' ? 'other' : 'feature/keyboard', changes: false, threads: [] }]
            : []),
        ],
      }),
    }, { newWorktree: true });
    await user.type(branch(), 'feature/keyboard');
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('The worktree was created');
    view.rerender(<Form {...props} offline />);
    view.rerender(<Form {...props} />);
    const local = await screen.findByRole('button', { name: 'Worktree' });
    if (state === 'available') {
      expect(local).toHaveTextContent('feature/keyboard');
      await user.click(button('Start'));
      expect(calls.createFixtureThread.mock.calls[1][0].cwd).toBe(checkout);
    } else {
      expect(button('Start')).toBeDisabled();
      expect(screen.getByText(/choose a worktree again/i)).toBeVisible();
      await user.click(local);
      await user.click(screen.getByRole('option', { name: /main.*primary/i }));
      await user.click(button('Start'));
      expect(calls.createFixtureThread.mock.calls[1][0].cwd).toBe(project);
    }
    expect(calls.createWorktree).toHaveBeenCalledOnce();
  });

  it('starts a terminal from a cached remote branch without a network request', async () => {
    const calls = actions();
    const { user } = await open(calls, { newWorktree: true });
    await user.click(button('Start from'));
    await user.click(screen.getByRole('option', { name: /origin\/release\/v2/ }));
    await user.click(screen.getByRole('checkbox'));
    expect(button('Start from')).toHaveTextContent('Cached');
    await user.selectOptions(screen.getByLabelText('Start with'), 'Terminal');
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'refs/remotes/origin/release/v2' });
    expect(calls.createWorktree.mock.calls[0][0]).not.toHaveProperty('fetchFrom');
    expect(calls.startTerminal).toHaveBeenCalledWith({ hostId: 'host-mac', directory: checkout });
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
  });

  it('shows a verifiable local base and an upgrade hint on a Host without branch lookup', async () => {
    const calls = actions();
    const listWorktrees = async () => ({ ...listing(), defaultBranch: 'remote-only' });
    const { user } = await open({ ...calls, listWorktrees, listWorktreeBases: undefined }, { newWorktree: true });
    expect(button('Start from')).toHaveTextContent('mainLocal');
    expect(screen.getByText(/Update Weave on mac to search branches/)).toBeVisible();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await user.click(start());
    const input = calls.createWorktree.mock.calls[0][0];
    expect(input.base).toBe('refs/heads/main');
    expect(input).not.toHaveProperty('fetchFrom');
  });

  it('requires a new choice when the initially displayed Local checkout changed before Start', async () => {
    const calls = actions();
    const switched = listing();
    switched.worktrees[0].branch = 'unrelated';
    const listWorktrees = vi.fn<AppActions['listWorktrees']>().mockResolvedValueOnce(listing()).mockResolvedValue(switched);
    const { user } = await open({ ...calls, listWorktrees });
    expect(button('Worktree')).toHaveTextContent('main');
    await user.click(button('Start'));
    expect(calls.createFixtureThread).not.toHaveBeenCalled();
    expect(calls.createWorktree).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Choose a worktree again/);
    expect(button('Start')).toBeDisabled();
    await user.click(button('Worktree'));
    await user.click(screen.getByRole('option', { name: /unrelated/ }));
    await user.click(button('Start'));
    expect(calls.createFixtureThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: project }));
  });

  it('supports a directly entered commit even when the Host cannot search branches', async () => {
    const calls = actions();
    const { user } = await open({ ...calls, listWorktreeBases: undefined }, { newWorktree: true });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(button('Start from'));
    const field = screen.getByRole('combobox', { name: 'Find a base' });
    await user.type(field, '734823fc');
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(field).toBeVisible();
    await user.keyboard('{Enter}');
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: '734823fc' });
  });

  it('loads more branches and never lets late results replace the current search', async () => {
    const calls = actions();
    type Page = NonNullable<AppActions['listWorktreeBases']>;
    let late!: (data: WorktreeBases) => void;
    const page = (name: string): WorktreeBases => ({ hasOrigin: true, branches: [{ name, head: '1234567' }] });
    const list = vi.fn<Page>(({ query, cursor }) => {
      if (query === 'before') return new Promise((resolve) => { late = resolve; });
      return Promise.resolve(cursor ? page('hotfix') : query ? page('after') : { ...page('main'), nextCursor: 1 });
    });
    const { user } = await open({ ...calls, listWorktreeBases: list }, { newWorktree: true });
    await user.click(button('Start from'));
    await user.click(button('Show more'));
    expect(await screen.findByRole('option', { name: /hotfix/ })).toBeVisible();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ cursor: 1 }));
    const field = screen.getByRole('combobox', { name: 'Find a base' });
    await user.type(field, 'before');
    await waitFor(() => expect(late).toBeDefined());
    await user.clear(field);
    await user.type(field, 'after');
    expect(await screen.findByRole('option', { name: /after Local/ })).toBeVisible();
    await act(async () => late(page('before')));
    expect(screen.queryByRole('option', { name: /before/ })).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    await user.click(start());
    expect(calls.createWorktree.mock.calls[0][0]).toMatchObject({ base: 'refs/heads/after' });
  });

  it('keeps an unsent opening message in the new thread if only the first send fails', async () => {
    const calls = actions();
    const send = vi.fn().mockRejectedValue(new Error('Disconnected'));
    const noop = vi.fn();
    const forThread = vi.fn(() => ({
      send, removeQueued: noop, resumeQueue: noop, cancelTurn: noop, reopenThread: noop, updateAgent: noop,
      respondToPermission: noop, respondToElicitation: noop, setMode: noop, setConfigOption: noop,
    }));
    const onCreated = vi.fn();
    const { user } = await open({ ...calls, forThread }, { newWorktree: true, onCreated });
    await user.click(button('Add a first message'));
    await user.type(screen.getByLabelText('First message'), 'Check tab switching');
    await user.click(button('Start and send'));
    expect(calls.createWorktree).toHaveBeenCalledOnce();
    expect(forThread).toHaveBeenCalledWith(created.key);
    expect(send).toHaveBeenCalledWith('Check tab switching');
    expect(onCreated).toHaveBeenCalledWith(created);
    expect(composerDrafts.get(created.key)?.text).toBe('Check tab switching');
  });

  it.each(['editing', 'switching before send', 'switching during send'])('protects a newer draft when %s while opening a Session', async (step) => {
    const user = userEvent.setup();
    const calls = actions();
    let finish!: () => void;
    if (step === 'switching before send') {
      calls.createFixtureThread.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(created); }));
    }
    const send = vi.fn(() => new Promise<void>((_, reject) => { finish = () => reject(new Error('Disconnected')); }));
    function Desk({ dispatcher }: { dispatcher: string }) {
      const { model, actions } = useMockController('list');
      return <AppShell controller={{
        model: { ...model, dispatcher: { ...model.dispatcher!, id: dispatcher } },
        actions: { ...actions, ...calls, forThread: (key) => ({ ...actions.forThread!(key), send }) },
      }} />;
    }
    const view = render(<Desk dispatcher="original" />);
    act(() => { runCommand('session.new'); });
    await user.click(await screen.findByRole('option', { name: /weave/ }));
    await user.click(button('Add a first message'));
    await user.type(screen.getByLabelText('First message'), 'Opening thought');
    await user.click(button('Start and send'));
    await waitFor(() => expect(finish).toBeDefined());
    if (step !== 'editing') view.rerender(<Desk dispatcher="replacement" />);
    const newer = { revision: 3, text: 'My next message' };
    act(() => writeComposerDraft(created.key, newer));
    await act(async () => finish());
    expect(send).toHaveBeenCalledTimes(step === 'switching before send' ? 0 : 1);
    const draft = composerDrafts.get(created.key);
    expect(draft).toMatchObject(newer);
    if (step === 'editing') expect(draft?.unsent?.map(({ text }) => text)).toEqual(['Opening thought']);
    else expect(draft?.unsent).toBeUndefined();
    expect(localStorage.getItem('weave.composerDrafts')).not.toContain('Opening thought');
  });

  it('can default to a local branch in a new worktree or open the command from a Session', async () => {
    saveWorktreeSettings({ useWorktree: true, fromOrigin: false });
    const { view } = await open(actions());
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    view.unmount();
    localStorage.clear();
    function Desk() { return <AppShell controller={useMockController('desk')} />; }
    render(<Desk />);
    act(() => runCommand('worktree.new'));
    const modal = await screen.findByRole('dialog', { name: 'New Session' });
    expect(await within(modal).findByRole('button', { name: 'Start from' })).toHaveTextContent('origin/main');
  });
});
