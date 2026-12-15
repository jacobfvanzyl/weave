import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, AppController, OpenThread, HostSummary } from '@/app/app-controller';
import type { ReviewResponse, ReviewSource } from '@/chat/transcript-types';
import { type AcpTranscriptEvent, createTranscript, reduceAcpEvent } from '@/chat/acp-transcript';
import { ThreadView, askThread } from './thread-view';
import { createReviewTranscript } from '@/chat/acp-showcase';

const actions = (): AppActions => ({
  selectThread: vi.fn(),
  createFixtureThread: vi.fn(),
  listDirectory: vi.fn(),
  listWorktrees: vi.fn(),
  createWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  closeThread: vi.fn(),
  renameThread: vi.fn(),
  deleteThread: vi.fn(),
  pairDispatcher: vi.fn(),
  forgetDispatcher: vi.fn(),
  reconnectDispatcher: vi.fn(),
  reconnectHost: vi.fn(),
  send: vi.fn(),
  removeQueued: vi.fn(),
  resumeQueue: vi.fn(),
  cancelTurn: vi.fn(),
  reopenThread: vi.fn(),
  updateAgent: vi.fn(),
  respondToPermission: vi.fn(),
  respondToElicitation: vi.fn(),
  setMode: vi.fn(),
  setConfigOption: vi.fn(),
  newTerminal: vi.fn(),
  confirmTerminalExits: vi.fn(),
  closeTerminal: vi.fn(),
  renameTerminal: vi.fn(),
  attachTerminal: vi.fn(),
});

const controller = (thread: OpenThread, handlers = actions(), host: Partial<HostSummary> = {}): AppController => ({
  model: {
    hosts: [{ id: 'h', name: 'mac', status: 'connected', canRename: true, ...host }],
    threads: [{
      key: thread.key, hostId: 'h', threadId: 'main', title: 'Count the files', agentId: 'claude', agentName: 'Claude',
      cwd: '/work/project', state: 'open', activity: 'idle', clients: 1, headless: false,
    }],
    agents: {},
    selectedKey: thread.key,
    thread,
    unread: new Set(),
  },
  actions: handlers,
});

const transcript = (...events: AcpTranscriptEvent[]) => events.reduce(reduceAcpEvent, createTranscript('main'));

describe('ThreadView', () => {
  beforeEach(() => localStorage.clear());

  it('quotes a reported edit without querying Git and detects a later tool update under the same id', async () => {
    const user = userEvent.setup();
    const thread: OpenThread = { key: 'h/reports', transcript: createReviewTranscript('main', 0), attached: true, canSteer: true, queued: [] };
    const handlers = actions();
    handlers.reviewChanges = vi.fn();
    const view = (value: OpenThread) => <ThreadView controller={controller(value, handlers)} thread={value} />;
    const { rerender } = render(view(thread));
    act(() => askThread(thread.key, 'changes'));
    const sheet = within(await screen.findByRole('dialog', { name: /Thread changes/ }));
    const edit = within(sheet.getByRole('region', { name: 'Edit to src/recent.ts' }));
    await user.click(edit.getByRole('button', { name: 'Select after line 7' }));
    await user.click(edit.getByRole('button', { name: 'Add comment' }));
    await user.type(await screen.findByRole('textbox', { name: 'Citation comment' }), 'Why here?{Enter}');
    const updated = createReviewTranscript('main', 0);
    for (const entry of updated.entries) {
      if (entry.kind === 'tool') for (const block of entry.content) if (block.type === 'diff') block.newText += '// changed\n';
    }
    rerender(view({ ...thread, transcript: updated }));
    await user.click(screen.getByRole('button', { name: 'Jump to source' }));
    expect(await screen.findByText(/This is the saved quote/)).toBeVisible();
    expect(screen.getByRole('dialog')).toHaveTextContent("thread.state !== 'closed'");
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed/);
    expect(handlers.send).not.toHaveBeenCalled();
    expect(handlers.reviewChanges).not.toHaveBeenCalled();
  });

  it('jumps back to quoted source lines and never reads replacement bytes on a stale jump', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const text = 'one\r\ntwo\r\nthree\r\nfour';
    let revision = 'first';
    const inspect = vi.fn(async (_path: string, read?: { ticket: string }) => ({
      path: '/work/project/src/a.ts', size: text.length, revision, outside: false,
      ...(read ? { data: btoa(text) } : { ticket: 'one-use' }),
    }));
    handlers.previewFile = inspect;
    const thread: OpenThread = { key: 'h/quoted-file', attached: true, canSteer: true, queued: [],
      transcript: transcript({ type: 'session/update', threadId: 'main', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[a.ts](src/a.ts)' },
      } }),
    };
    render(<ThreadView controller={controller(thread, handlers, { canPreview: true })} thread={thread} />);
    await user.click(await screen.findByRole('button', { name: 'a.ts' }));
    await user.click(await screen.findByRole('button', { name: 'Select file line 3' }));
    await user.click(screen.getByRole('button', { name: 'Select file line 2' }));
    await user.click(screen.getByRole('button', { name: 'Add comment' }));
    await user.type(await screen.findByRole('textbox', { name: 'Citation comment' }), 'Check this{Enter}');
    await user.click(screen.getByRole('button', { name: 'Jump to source' }));
    const lines = await screen.findByRole('region', { name: 'File contents' });
    expect([...lines.querySelectorAll<HTMLElement>('[data-selected]')].map((row) => row.dataset.line)).toEqual(['2', '3']);
    await user.keyboard('{Escape}');
    revision = 'replaced';
    await user.click(screen.getByRole('button', { name: 'Jump to source' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed/);
    expect(inspect.mock.calls.filter(([, read]) => !!read)).toHaveLength(2);
    await user.keyboard('{Escape}');
    expect(screen.getByText('Check this')).toBeVisible();
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('keeps both sides of a Git range with the draft, jumps to the quoted revision and checks it before sending', async () => {
    const user = userEvent.setup();
    const thread: OpenThread = { key: 'h/annotate', transcript: createTranscript('main'), attached: true, queued: [], canSteer: true };
    const handlers = actions();
    const repo = '/work/project';
    const path = 'sample.diff';
    let revision = '0123456789abcdef';
    const review = vi.fn(async (_source: ReviewSource, file?: string): Promise<ReviewResponse> => ({
      repo, worktree: repo, files: [{ path, kind: 'modified' }], branches: ['main'], commits: [], truncated: false,
      base: 'a'.repeat(40), head: 'a'.repeat(40),
      comparison: file ? { path, revision, state: 'ready', before: 'first\nold\nend\n', after: 'first\nnew\nmore\nend\n' } : undefined,
    }));
    handlers.reviewChanges = review;
    const screenFor = () => {
      const app = controller(thread, handlers, { canReviewGit: true });
      app.model.threads[0].git = { repo, worktree: repo, branch: 'topic' };
      return <ThreadView controller={app} thread={thread} />;
    };
    const { unmount } = render(screenFor());
    await user.type(screen.getByRole('textbox', { name: 'Message agent' }), 'Keep my text');
    const add = async (side: 'before' | 'after', end: number, comment: string) => {
      act(() => askThread(thread.key, 'changes'));
      const panel = within(await screen.findByRole('dialog', { name: /Thread changes/ }));
      await user.click(await panel.findByRole('button', { name: /sample.diff/ }));
      await user.click(await panel.findByRole('button', { name: 'Select ' + side + ' line 2' }));
      if (end > 2) await user.click(panel.getByRole('button', { name: 'Select ' + side + ' line ' + end }));
      await user.click(panel.getByRole('button', { name: 'Add comment' }));
      const field = await screen.findByRole('textbox', { name: 'Citation comment' });
      await user.type(field, comment);
      await user.keyboard('{Enter}');
    };
    await add('before', 2, 'Please explain.');
    await add('after', 3, 'لماذا؟');
    expect(screen.getByRole('list', { name: 'Citations' })).toHaveTextContent('sample.diff');
    const calls = review.mock.calls.length;
    unmount();
    render(screenFor());
    expect(screen.getByRole('textbox', { name: 'Message agent' })).toHaveValue('Keep my text');
    expect(review).toHaveBeenCalledTimes(calls);
    await user.click(screen.getAllByRole('button', { name: 'Jump to source' })[1]);
    const quoted = await screen.findByRole('dialog', { name: /Quoted change/ });
    expect(quoted.querySelectorAll('[data-quoted]')).toHaveLength(2);
    await user.keyboard('{Escape}');
    revision = 'changed';
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed|unavailable/);
    expect(handlers.send).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getAllByRole('button', { name: 'Jump to source' })).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await user.click(await screen.findByRole('button', { name: 'Send saved quotes' }));
    expect(handlers.send).toHaveBeenCalledTimes(1);
    const prompt = vi.mocked(handlers.send).mock.calls[0][0];
    expect(prompt).toContain('sample.diff · before L2');
    expect(prompt).toContain('sample.diff · after L2–3');
    expect(prompt).toContain('> old\n');
    expect(prompt).toContain('> new\n> more\n');
    expect(prompt).toContain('01234567');
    expect(prompt).toContain('Please explain.');
    expect(prompt).toContain('لماذا؟');
    expect(prompt).toMatch(/Keep my text$/);
    expect(prompt).not.toContain('> first');
  });

  it('reads Git only inside Changes and keeps each file tied to the selected comparison', async () => {
    const user = userEvent.setup();
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, queued: [], canSteer: true };
    const handlers = actions();
    const repo = '/work/project';
    const hash = 'f'.repeat(40);
    let changed = false;
    const review = vi.fn(async (source: ReviewSource, path?: string): Promise<ReviewResponse> => ({
      repo, worktree: repo, files: [{ path: 'src/main.ts', kind: 'modified' }, { path: 'cat.png', kind: 'untracked' }, { path: 'src/read.ts', kind: 'added' }],
      base: changed ? 'e'.repeat(40) : 'a'.repeat(40), head: hash, branches: ['main'], commits: [{ oid: hash, subject: 'First commit' }], truncated: false,
      comparison: path && path.endsWith('.png') ? { path, state: 'binary', revision: 'image' }
        : path ? { path, state: 'ready', before: 'original', after: 'from ' + source.kind, revision: 'pair' } : undefined,
    }));
    handlers.reviewChanges = review;
    const view = (status: HostSummary['status'] = 'connected') => {
      const app = controller(thread, handlers, { canReviewGit: true, status });
      app.model.threads[0].git = { repo, worktree: repo, branch: 'topic' };
      return <ThreadView controller={app} thread={thread} />;
    };
    const { rerender } = render(view());
    expect(review).not.toHaveBeenCalled();
    act(() => askThread('h/main', 'changes'));
    const sheet = within(await screen.findByRole('dialog', { name: /Thread changes/ }));
    await user.click(await sheet.findByRole('button', { name: /src\/main.ts/ }));
    expect(await sheet.findByText('from working')).toBeVisible();
    expect(review).toHaveBeenLastCalledWith({ kind: 'working' }, 'src/main.ts');
    expect(review).toHaveBeenCalledTimes(2);
    await user.click(sheet.getByRole('button', { name: /src\/read.ts/ }));
    await sheet.findByRole('region', { name: 'Edit to src/read.ts' });
    const find = sheet.getByRole('searchbox', { name: 'Find in changes' });
    await user.type(find, 'working');
    expect(sheet.getByText('1 of 2')).toBeVisible();
    expect((await sheet.findByRole('region', { name: 'Edit to src/main.ts' })).querySelector('mark')).toHaveTextContent('working');
    await user.keyboard('{Enter}');
    expect((await sheet.findByRole('region', { name: 'Edit to src/read.ts' })).querySelector('mark')).toHaveTextContent('working');
    expect(review.mock.calls.filter(([, path]) => path === 'cat.png')).toHaveLength(0);
    await user.clear(find);
    const filter = sheet.getByRole('searchbox', { name: 'Filter paths' });
    await user.type(filter, 'png');
    expect(sheet.queryByRole('button', { name: /src\/main.ts/ })).toBeNull();
    await user.click(sheet.getByRole('button', { name: /cat.png/ }));
    expect(await sheet.findByText(/binary file/i)).toBeVisible();
    const picker = sheet.getByRole('combobox', { name: 'Compare Git changes' });
    await user.selectOptions(picker, 'Branch · main');
    await user.click(await sheet.findByRole('button', { name: /src\/main.ts/ }));
    expect(await sheet.findByText('from branch')).toBeVisible();
    expect(review).toHaveBeenLastCalledWith({ kind: 'branch', name: 'main' }, 'src/main.ts');
    await user.selectOptions(picker, 'Commit · ffffffff First commit');
    expect(sheet.queryByText('from branch')).toBeNull();
    changed = true;
    await user.click(await sheet.findByRole('button', { name: /src\/main.ts/ }));
    expect(await sheet.findByRole('alert')).toHaveTextContent(/changed/);
    expect(sheet.queryByText('from commit')).toBeNull();
    await user.click(sheet.getByRole('button', { name: 'Refresh' }));
    await user.click(await sheet.findByRole('button', { name: /src\/main.ts/ }));
    expect(await sheet.findByText('from commit')).toBeVisible();
    rerender(view('reconnecting'));
    expect(sheet.queryByText('from commit')).toBeNull();
    expect(sheet.getByText(/offline/i)).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('opens the requested lines on this Host, finds text, and discards the view on disconnect', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const text = 'one\r\ntwo\r\nthree\r\nFOUR\r\nfour\r\n';
    const meta = { path: '/work/project/src/a.ts', size: text.length, revision: 'v1', outside: false };
    const inspect = vi.fn().mockResolvedValueOnce({ ...meta, ticket: 'first' })
      .mockResolvedValueOnce({ ...meta, data: btoa(text) });
    handlers.previewFile = inspect;
    const thread: OpenThread = {
      key: 'h/main', attached: true, canSteer: true, queued: [],
      transcript: transcript({ type: 'session/update', threadId: 'main', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[a.ts](src/a.ts#L2-L3)' },
      } }),
    };
    const view = (status: HostSummary['status']) =>
      <ThreadView controller={controller(thread, handlers, { canPreview: true, status })} thread={thread} />;
    const { rerender } = render(view('connected'));
    const link = await screen.findByRole('button', { name: 'a.ts:2–3' });
    expect(inspect).not.toHaveBeenCalled();
    link.focus();
    await user.keyboard('{Enter}');
    const file = within(await screen.findByRole('dialog', { name: 'a.ts' }));
    const lines = await file.findByRole('region', { name: 'File contents' });
    expect(inspect.mock.calls).toEqual([['src/a.ts'], ['src/a.ts', { ticket: 'first' }]]);
    expect([...lines.querySelectorAll<HTMLElement>('[data-selected]')].map((line) => line.dataset.line)).toEqual(['2', '3']);
    await user.type(file.getByRole('searchbox', { name: 'Find in file' }), 'four');
    expect(file.getByText('1 of 2')).toBeVisible();
    await user.keyboard('{Enter}');
    expect(file.getByText('2 of 2')).toBeVisible();
    expect(lines.querySelector('mark')?.textContent).toBe('four');
    rerender(view('reconnecting'));
    expect(file.queryByRole('region', { name: 'File contents' })).toBeNull();
    expect(file.getByText(/mac is offline/i)).toBeVisible();
    expect(file.getByRole('button', { name: 'Copy destination' })).toBeEnabled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(link).toHaveFocus());
  });

  it('completes paths on this thread’s connected Host only when it offers files/list', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    vi.mocked(handlers.listDirectory).mockResolvedValue({
      path: '/work/project', home: '/home', files: ['README.md'], directories: [], truncated: false,
    });
    const thread: OpenThread = { key: 'h/paths', transcript: createTranscript('paths'), attached: true, canSteer: true, queued: [] };
    const view = (host: Partial<HostSummary>) => <ThreadView controller={controller(thread, handlers, host)} thread={thread} />;
    const { rerender } = render(view({}));
    const field = screen.getByRole('textbox', { name: 'Message agent' });
    await user.type(field, 'See @');
    expect(screen.queryByText('Looking up paths…')).not.toBeInTheDocument();
    rerender(view({ canBrowse: true, status: 'reconnecting' }));
    await user.keyboard('R');
    expect(screen.queryByText('Looking up paths…')).not.toBeInTheDocument();
    expect(handlers.listDirectory).not.toHaveBeenCalled();
    rerender(view({ canBrowse: true }));
    await user.keyboard('E');
    await user.click(await screen.findByRole('option', { name: 'README.md' }));
    expect(handlers.listDirectory).toHaveBeenCalledWith({ hostId: 'h', path: '/work/project' });
    expect(field).toHaveValue('See @README.md ');
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('keeps a draft editable without sending until this device is attached again', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const view = (attached: boolean) => {
      const thread: OpenThread = { key: 'h/catch-up', transcript: createTranscript('catch-up'), attached, canSteer: true, queued: [] };
      return <ThreadView controller={controller(thread, handlers)} thread={thread} />;
    };
    const { rerender } = render(view(false));
    const field = screen.getByRole('textbox', { name: 'Message agent' });
    expect(field).toHaveAccessibleDescription('Draft only · Waiting for thread');
    await user.type(field, 'Check this{Enter}');
    expect(field).toHaveValue('Check this');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(handlers.send).not.toHaveBeenCalled();
    rerender(view(true));
    expect(field).not.toHaveAccessibleDescription();
    expect(field).toHaveValue('Check this');
    expect(handlers.send).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(handlers.send).toHaveBeenCalledExactlyOnceWith('Check this');
  });

  it('says while its Host is away, and why when it stopped trying', () => {
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [] };
    const { rerender } = render(<ThreadView controller={controller(thread, actions(), { status: 'reconnecting' })} thread={thread} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting to mac…');
    rerender(<ThreadView controller={controller(thread, actions(), { status: 'incompatible', error: 'This Host needs a newer version of the app.' })} thread={thread} />);
    expect(screen.getByRole('status')).toHaveTextContent("mac isn't connected. This Host needs a newer version of the app.");
    rerender(<ThreadView controller={controller(thread)} thread={thread} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('lists both directions of Thread relationships, keeping equal IDs on separate Hosts distinct', async () => {
    const user = userEvent.setup();
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [] };
    const app = controller(thread);
    const open = vi.fn();
    const refresh = vi.fn();
    app.actions.refresh = refresh;
    const here = app.model.threads[0];
    app.model.hosts.push({ id: 'other', name: 'Studio', status: 'connected' });
    app.model.threads = [
      { ...here, startedBy: { key: 'other/parent', label: 'from another thread on Studio' } },
      { ...here, key: 'h/parent', threadId: 'parent', title: 'Same ID, wrong machine' },
      { ...here, key: 'h/child', threadId: 'child', title: 'Check fixtures', startedBy: { key: here.key, label: 'from Count the files' } },
      { ...here, key: 'h/prev', threadId: 'prev', title: 'Prior work', continuedIn: { key: here.key, label: 'Count the files' } },
    ];
    const view = () => <ThreadView controller={{ ...app }} thread={thread} onOpenThread={open} />;
    const { rerender } = render(view());
    await user.click(screen.getByRole('button', { name: 'Thread actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Related threads…' }));
    const sheet = within(screen.getByRole('dialog', { name: 'Related threads' }));
    expect(sheet.getByText('Started by')).toBeVisible();
    expect(sheet.queryByText('Same ID, wrong machine')).toBeNull();
    expect(sheet.getByText('Check fixtures')).toBeVisible();
    expect(sheet.getByText('Continues from')).toBeVisible();
    expect(sheet.getByText('Prior work')).toBeVisible();
    expect(sheet.getByText(/not listed on Studio/i)).toBeVisible();
    await user.click(sheet.getByRole('button', { name: 'Refresh' }));
    expect(refresh).toHaveBeenCalledTimes(1);
    app.model.threads = [...app.model.threads, { ...here, key: 'other/parent', hostId: 'other', threadId: 'parent', title: 'Remote work' }];
    app.model.hosts[1] = { ...app.model.hosts[1], status: 'disconnected' };
    rerender(view());
    expect(sheet.getByText('Remote work')).toBeVisible();
    expect(sheet.getByText(/Studio is offline/)).toBeVisible();
    expect(open).not.toHaveBeenCalled();
    app.model.hosts[1] = { ...app.model.hosts[1], status: 'connected' };
    rerender(view());
    await user.click(sheet.getByRole('button', { name: /Remote work/ }));
    expect(open).toHaveBeenCalledWith('other/parent');
    expect(app.actions.closeThread).not.toHaveBeenCalled();
  });

  it('opens the thread one continues in', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [] };
    const continued = controller(thread, handlers);
    continued.model.threads[0] = { ...continued.model.threads[0], continuedIn: { key: 'h/next', label: '“Week 2”' } };
    render(<ThreadView controller={continued} thread={thread} />);
    expect(screen.getByText('This thread continues in “Week 2”')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(handlers.selectThread).toHaveBeenCalledWith('h/next');
  });

  it('updates an agent the Host hasn\'t updated, and moves the thread to it', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const thread: OpenThread = {
      key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [],
      update: { agentId: 'claude', name: '@agentclientprotocol/claude-agent-acp', running: '0.86.0', latest: '0.94.0' },
    };
    const { rerender } = render(<ThreadView controller={controller(thread, handlers)} thread={thread} />);
    expect(screen.getByText('claude-agent-acp 0.94.0 is out; this thread runs 0.86.0.')).toBeInTheDocument();
    expect(screen.queryByText(/weave (agents )?update/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Move/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Update to 0.94.0' }));
    expect(handlers.updateAgent).toHaveBeenCalled();
    const updating = { ...thread, updating: true };
    rerender(<ThreadView controller={controller(updating, handlers)} thread={updating} />);
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeDisabled();
  });

  it('can move a blank thread in place, including a draft, after the agent was updated elsewhere', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const thread: OpenThread = {
      key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [],
      update: { agentId: 'claude', name: '@agentclientprotocol/claude-agent-acp', running: '0.86.0', latest: '0.94.0', blank: true },
    };
    const { rerender } = render(<ThreadView controller={controller(thread, handlers)} thread={thread} />);
    await user.click(screen.getByRole('button', { name: 'Update to 0.94.0' }));
    expect(handlers.updateAgent).toHaveBeenCalled();
    const draft = screen.getByRole('textbox');
    await user.type(draft, 'A thought I have not sent');
    const updated = { ...thread, update: { ...thread.update!, available: '0.94.0' } };
    rerender(<ThreadView controller={controller(updated, handlers)} thread={updated} />);
    expect(screen.queryByText(/start a new thread/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Move to 0.94.0' }));
    expect(handlers.reopenThread).toHaveBeenCalledOnce();
    const moved = { ...thread, update: undefined };
    rerender(<ThreadView controller={controller(moved, handlers)} thread={moved} />);
    expect(screen.getByRole('textbox')).toHaveValue('A thought I have not sent');
    expect(handlers.send).not.toHaveBeenCalled();
    await user.clear(draft);
  });

  it('shows what failed in its own thread only, and dismisses it', async () => {
    const user = userEvent.setup();
    const handlers = { ...actions(), dismissError: vi.fn() };
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [] };
    const failed = (threadErrors: Record<string, string>, error?: string): AppController => {
      const base = controller(thread, handlers);
      return { ...base, model: { ...base.model, threadErrors, error } };
    };
    const { rerender } = render(<ThreadView controller={failed({ 'h/other': 'The thread has ended.' }, "Couldn't list the Hosts.")} thread={thread} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    rerender(<ThreadView controller={failed({ 'h/main': 'The thread has ended.' })} thread={thread} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The thread has ended.');
    await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(handlers.dismissError).toHaveBeenCalled();
  });

  it("shows what its own thread's agent told the person, and dismisses it (WVE-230)", async () => {
    const user = userEvent.setup();
    const handlers = { ...actions(), dismissNotice: vi.fn() };
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [] };
    const told = (key: string): AppController => {
      const base = controller(thread, handlers);
      return {
        ...base,
        model: { ...base.model, threadNotices: { [key]: [{ id: 7, severity: 'warning', title: 'Near the limit', detail: 'It resets on Monday.' }] } },
      };
    };
    const { rerender } = render(<ThreadView controller={told('h/other')} thread={thread} />);
    expect(screen.queryByText('Near the limit')).not.toBeInTheDocument();
    rerender(<ThreadView controller={told('h/main')} thread={thread} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Near the limitIt resets on Monday.');
    await user.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(handlers.dismissNotice).toHaveBeenCalledWith(7);
  });

  it('keeps a dismissed update notice hidden in that thread, until there is more to say', async () => {
    const user = userEvent.setup();
    const update = { agentId: 'claude', name: '@agentclientprotocol/claude-agent-acp', running: '0.86.0', latest: '0.94.0' };
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [], update };
    const other: OpenThread = { ...thread, key: 'h/other' };
    const view = render(<ThreadView controller={controller(thread)} thread={thread} />);
    await user.click(screen.getByRole('button', { name: 'Dismiss update notice' }));
    expect(screen.queryByText(/is out/)).not.toBeInTheDocument();

    // Opened again, as after the app restarts.
    view.unmount();
    const { rerender } = render(<ThreadView controller={controller(thread)} thread={thread} />);
    expect(screen.queryByText(/is out/)).not.toBeInTheDocument();
    rerender(<ThreadView controller={controller(other)} thread={other} />);
    expect(screen.getByText(/0\.94\.0 is out/)).toBeInTheDocument();

    const movable = { ...thread, update: { ...update, available: '0.94.0' } };
    rerender(<ThreadView controller={controller(movable)} thread={movable} />);
    expect(screen.getByRole('button', { name: 'Move to 0.94.0' })).toBeInTheDocument();
    const newer = { ...thread, update: { ...update, latest: '0.95.0' } };
    rerender(<ThreadView controller={controller(newer)} thread={newer} />);
    expect(screen.getByText(/0\.95\.0 is out/)).toBeInTheDocument();
  });

  it('moves the thread once the Host launches the newer version', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const thread: OpenThread = {
      key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [],
      update: { agentId: 'claude', name: '@agentclientprotocol/claude-agent-acp', running: '0.86.0', latest: '0.94.0', available: '0.94.0' },
    };
    const { rerender } = render(<ThreadView controller={controller(thread, handlers)} thread={thread} />);
    expect(screen.getByText(/The Host has 0.94.0 for new threads/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Move to 0.94.0' }));
    expect(handlers.reopenThread).toHaveBeenCalled();
    const moving = { ...thread, reopening: true };
    rerender(<ThreadView controller={controller(moving, handlers)} thread={moving} />);
    expect(screen.getByRole('button', { name: 'Moving…' })).toBeDisabled();
  });

  it('shows a subagent\'s own work, without a composer, and goes back to the thread', async () => {
    const user = userEvent.setup();
    const thread: OpenThread = {
      key: 'h/main',
      attached: true, canSteer: true,
      queued: [],
      transcript: transcript(
        { type: 'session/update', update: { sessionUpdate: 'subagent_update', sessionId: 'main:robie', title: 'Robie', description: 'Counts files', state: { state: 'running' } } },
        { type: 'session/update', threadId: 'main:robie', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Counting now.' } } },
      ),
    };
    render(<ThreadView controller={controller(thread)} thread={thread} />);
    expect(screen.queryByText('Counting now.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: "Show Robie's work" }));
    expect(screen.getByText('Counting now.')).toBeInTheDocument();
    expect(screen.getByText('running')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Main' }));
    expect(screen.queryByText('Counting now.')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message agent' })).toBeInTheDocument();
  });

  it('says when a request waits in a transcript not on screen, and shows it', async () => {
    const user = userEvent.setup();
    const ask = (requestId: string, threadId?: string): AcpTranscriptEvent => ({
      type: 'permission/requested',
      requestId,
      threadId,
      request: {
        sessionId: threadId ?? 'main',
        toolCall: { toolCallId: `tool-${requestId}`, title: `Write ${requestId}.txt` },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    const thread: OpenThread = {
      key: 'h/main',
      attached: true, canSteer: true,
      queued: [],
      transcript: transcript(
        { type: 'session/update', update: { sessionUpdate: 'subagent_update', sessionId: 'main:robie', title: 'Robie', state: { state: 'requires_action' } } },
        ask('robie', 'main:robie'),
      ),
    };
    const { rerender } = render(<ThreadView controller={controller(thread)} thread={thread} />);
    expect(screen.getByText('Robie is waiting for you')).toBeInTheDocument();
    expect(screen.queryByText('Write robie.txt')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show Robie' }));
    expect(screen.getByText('Write robie.txt')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument();
    expect(screen.queryByText('Robie is waiting for you')).not.toBeInTheDocument();

    // Main asks while Robie's work shows.
    const both = { ...thread, transcript: reduceAcpEvent(thread.transcript, ask('main')) };
    rerender(<ThreadView controller={controller(both)} thread={both} />);
    expect(screen.getByText('Main is waiting for you')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show Main' }));
    expect(screen.getByText('Write main.txt')).toBeInTheDocument();
    expect(screen.getByText('Robie is waiting for you')).toBeInTheDocument();
  });

  it('renames the thread through the Host, and says why it couldn\'t', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [] };
    render(<ThreadView controller={controller(thread, handlers)} thread={thread} />);
    await user.click(screen.getByRole('button', { name: 'Thread actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename thread…' }));
    const title = await screen.findByRole('textbox', { name: 'Title' });
    expect(title).toHaveValue('Count the files');
    await user.clear(title);
    await user.type(title, 'Count every file');
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    expect(handlers.renameThread).toHaveBeenCalledWith('h/main', 'Count every file');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Title' })).not.toBeInTheDocument());

    vi.mocked(handlers.renameThread).mockRejectedValueOnce(new Error("Couldn't rename it: a title is at most 200 characters."));
    await user.click(screen.getByRole('button', { name: 'Thread actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename thread…' }));
    await user.click(await screen.findByRole('button', { name: 'Rename' }));
    expect(await screen.findByText("Couldn't rename it: a title is at most 200 characters.")).toBeInTheDocument();
  });

  it('has no header of its own in a Block, whose rail asks it for its status, a rename or its deletion', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const thread: OpenThread = { key: 'h/main', transcript: createTranscript('main'), attached: true, canSteer: true, queued: [], mcpServers: [] };
    const opened = vi.fn();
    const deleted = vi.fn();
    const shown = controller(thread, handlers);
    shown.model.threads[0] = { ...shown.model.threads[0], activity: 'running', clients: 3, continuedIn: { key: 'h/next', label: 'Count again' } };
    render(<ThreadView controller={shown} thread={thread} chrome='block' onOpenThread={opened} onDeleted={deleted} />);
    // The Block's rail has its title, its mark and its menu: nothing of them here.
    expect(screen.queryByRole('heading', { name: 'Count the files' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thread actions' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('2 other clients attached')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="thread-header"]')).not.toBeInTheDocument();
    // The thread it continues in opens through the Session, which may be another.
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(opened).toHaveBeenCalledWith('h/next');
    expect(handlers.selectThread).not.toHaveBeenCalled();

    act(() => askThread('h/main', 'status'));
    expect(await screen.findByRole('dialog', { name: /status/i })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Another thread's Block asks nothing of this one.
    act(() => askThread('h/other', 'delete'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    act(() => askThread('h/main', 'delete'));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete Count the files?' });
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    expect(handlers.deleteThread).toHaveBeenCalledWith('h/main');
    expect(deleted).toHaveBeenCalled();
  });
});
