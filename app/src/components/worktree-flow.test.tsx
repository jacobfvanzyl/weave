import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, AppController, WorktreeBases } from '@/app/app-controller';
import { runCommand } from '@/app/commands';
import { useMockController } from '@/app/use-mock-controller';
import { composerDrafts } from '@/chat/composer-drafts';
import { saveWorktreeSettings } from '@/session/worktree';
import { AppShell } from './app-shell';
import { NewSessionDialog, type NewSessionTarget } from './new-session-dialog';

const project = '/Users/jaco/Documents/VeeZee/weave';
const checkout = `${project}.feature-keyboard`;
const created = { key: 'mac:thread', sessionKey: `mac:${checkout}` };
const actions = () => ({
  createWorktree: vi.fn<AppActions['createWorktree']>().mockResolvedValue(checkout),
  createThread: vi.fn<AppActions['createThread']>().mockResolvedValue(created),
  startTerminal: vi.fn<NonNullable<AppActions['startTerminal']>>().mockResolvedValue({ id: 't', sessionKey: created.sessionKey }),
});

function Form({ overrides, target, onCreated, onClose }: {
  overrides: Partial<AppActions>;
  target?: NewSessionTarget;
  onCreated?: (thread: typeof created) => void;
  onClose?: () => void;
}) {
  const controller = useMockController('list');
  const instance: AppController = { model: controller.model, actions: { ...controller.actions, ...overrides } };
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
    expect(calls.createThread).not.toHaveBeenCalled();
  });

  it('uses a fresh default base and an automatic branch, and starts in the returned path', async () => {
    const calls = actions();
    const { user } = await open(calls, { newWorktree: true });
    const suggested = branch().getAttribute('placeholder');
    expect(suggested).toMatch(/^weave\//);
    await user.click(start());
    expect(calls.createWorktree).toHaveBeenCalledWith({
      hostId: 'host-mac', repo: project, branch: suggested, base: 'main', startFromOrigin: true,
    });
    expect(calls.createThread).toHaveBeenCalledWith(expect.objectContaining({ cwd: checkout }));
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
    expect(calls.createThread).not.toHaveBeenCalled();
    await user.click(screen.getByRole('checkbox'));
    expect(button('Start from')).toHaveTextContent('mainLocal');
    await user.click(start());
    expect(calls.createWorktree.mock.calls[1][0]).toEqual({
      hostId: 'host-mac', repo: project, branch: 'feature/keyboard', base: 'refs/heads/main',
    });
    expect(calls.createThread).toHaveBeenCalledOnce();
  });

  it('keeps a successful checkout selected if the agent could not start', async () => {
    const calls = actions();
    calls.createThread.mockRejectedValueOnce(new Error('Agent unavailable'));
    const { user } = await open(calls, { newWorktree: true });
    await user.type(branch(), 'feature/keyboard');
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent('The worktree was created');
    expect(button('Worktree')).toHaveTextContent('feature/keyboard');
    await user.click(button('Start'));
    expect(calls.createWorktree).toHaveBeenCalledOnce();
    expect(calls.createThread).toHaveBeenCalledTimes(2);
    expect(calls.createThread.mock.calls[1][0].cwd).toBe(checkout);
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
    expect(calls.createWorktree.mock.calls[0][0]).not.toHaveProperty('startFromOrigin');
    expect(calls.startTerminal).toHaveBeenCalledWith({ hostId: 'host-mac', directory: checkout });
    expect(calls.createThread).not.toHaveBeenCalled();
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
