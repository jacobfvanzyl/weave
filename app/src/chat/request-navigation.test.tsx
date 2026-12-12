import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '@/app/commands';
import { createTranscript, type AcpTranscript, type TranscriptElicitation, type TranscriptEntry } from './acp-transcript';
import { ChatPane, type ChatPaneActions } from './chat-pane';

const scrollToMessage = vi.fn(() => true);
let visible: string[];

vi.mock('@/lib/message-scroller', async (original) => {
  const actual = await original<typeof import('@/lib/message-scroller')>();
  return {
    ...actual,
    useMessageScroller: () => ({ ...actual.useMessageScroller(), scrollToMessage }),
    useMessageScrollerVisibility: () => ({ visibleMessageIds: visible, currentAnchorId: null }),
  };
});

const actions = (): ChatPaneActions => ({
  send: vi.fn(),
  cancelTurn: vi.fn(),
  respondToPermission: vi.fn(),
  respondToElicitation: vi.fn(),
  setMode: vi.fn(),
  setConfigOption: vi.fn(),
});

const permission: TranscriptEntry = {
  id: 'permission', kind: 'tool', toolCallId: 'read', title: 'Read a file', toolKind: 'read',
  status: 'in_progress', content: [], locations: [],
  permission: {
    status: 'pending', requestId: 'read-file',
    options: [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }],
  },
};
const question = (id: string): TranscriptElicitation => ({
  id, kind: 'elicitation', requestId: id, status: 'pending',
  request: { sessionId: 'main', mode: 'form', message: id, requestedSchema: { type: 'object', properties: {} } },
});
const note: TranscriptEntry = {
  id: 'note', kind: 'message', role: 'assistant', optimistic: false,
  chunks: [{ kind: 'message', content: [{ type: 'text', text: 'A message between requests.' }] }],
};
const elsewhere: TranscriptEntry = {
  id: 'client', kind: 'client-tool', requestId: 'away', tool: 'clipboard', runner: 'TUI', status: 'pending',
};
const history = (...entries: TranscriptEntry[]): AcpTranscript => ({ ...createTranscript('main'), entries });
const controls = () => screen.queryByRole('group', { name: 'Pending requests' });

describe('navigation to unanswered requests', () => {
  beforeEach(() => {
    visible = ['note'];
    scrollToMessage.mockClear();
  });

  it('opens at the oldest actionable request after replay, without taking keyboard focus', () => {
    const handlers = actions();
    const model = history(elsewhere, permission, note, question('first'));
    const pane = (loading: boolean) => (
      <><button>Outside</button><ChatPane model={model} actions={handlers} loading={loading} /></>
    );
    const view = render(pane(true));
    expect(scrollToMessage).not.toHaveBeenCalled();
    const outside = screen.getByRole('button', { name: 'Outside' });
    outside.focus();
    view.rerender(pane(false));
    expect(scrollToMessage).toHaveBeenCalledTimes(1);
    expect(scrollToMessage).toHaveBeenCalledWith('permission', expect.objectContaining({ behavior: 'auto' }));
    expect(outside).toHaveFocus();
    expect(handlers.respondToPermission).not.toHaveBeenCalled();
    expect(handlers.respondToElicitation).not.toHaveBeenCalled();
  });

  it('counts offscreen requests in each direction and focuses the nearest row without answering it', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const model = history(elsewhere, question('older'), permission, note, question('first'), question('second'));
    const pane = <ChatPane model={model} actions={handlers} />;
    const view = render(pane);
    await user.click(screen.getByRole('button', { name: 'Jump to previous request (2 above)' }));
    expect(scrollToMessage).toHaveBeenLastCalledWith('permission', expect.anything());
    expect(screen.getByRole('group', { name: 'Permission request' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Jump to next request (2 below)' }));
    expect(scrollToMessage).toHaveBeenLastCalledWith('first', expect.anything());
    expect(document.activeElement).toHaveAttribute('data-message-id', 'first');
    await user.keyboard('{Enter}');
    expect(handlers.respondToPermission).not.toHaveBeenCalled();
    expect(handlers.respondToElicitation).not.toHaveBeenCalled();
    visible = model.entries.map((entry) => entry.id);
    view.rerender(<ChatPane model={model} actions={handlers} />);
    expect(controls()).not.toBeInTheDocument();
  });

  it('offers newly arriving requests in place, and removes ones answered or withdrawn without jumping', () => {
    const handlers = actions();
    const pane = (model: AcpTranscript) => <ChatPane model={model} actions={handlers} />;
    const view = render(pane(history(note, elsewhere)));
    expect(controls()).not.toBeInTheDocument();
    const first = question('first');
    view.rerender(pane(history(note, first, question('second'))));
    expect(screen.getByText('2 requests waiting')).toBeInTheDocument();
    view.rerender(pane(history(note, { ...first, status: 'elsewhere' }, question('second'))));
    expect(screen.getByText('1 request waiting')).toBeInTheDocument();
    view.rerender(pane(history(note, elsewhere)));
    expect(controls()).not.toBeInTheDocument();
    expect(scrollToMessage).not.toHaveBeenCalled();
  });

  it('steps through every request even when consecutive cards overlap the visible area', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const model = history(permission, question('first'), question('second'), question('third'));
    visible = ['permission', 'first'];
    const pane = () => <ChatPane model={model} actions={handlers} />;
    const view = render(pane());
    expect(screen.getByText('Request 1 of 4')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Jump to next request/ }));
    expect(scrollToMessage).toHaveBeenLastCalledWith('first', expect.anything());
    visible = ['first', 'second'];
    view.rerender(pane());
    expect(screen.getByText('Request 2 of 4')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Jump to next request/ }));
    expect(scrollToMessage).toHaveBeenLastCalledWith('second', expect.anything());
    visible = ['first', 'second', 'third'];
    view.rerender(pane());
    expect(screen.getByText('Request 3 of 4')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Jump to previous request/ }));
    expect(scrollToMessage).toHaveBeenLastCalledWith('first', expect.anything());
  });

  it('leaves Find in control until closed and limits each transcript to its own requests', () => {
    const handlers = actions();
    const child = { ...history(note, question('child question')), threadId: 'child' };
    const parent = { ...history(note), subagents: [{ threadId: child.threadId, number: 1, transcript: child }] };
    const view = render(<ChatPane model={parent} actions={handlers} />);
    expect(controls()).not.toBeInTheDocument();
    expect(scrollToMessage).not.toHaveBeenCalled();
    view.rerender(<ChatPane model={child} root={parent} actions={handlers} readOnly />);
    expect(scrollToMessage).toHaveBeenCalledWith('child question', expect.anything());
    expect(controls()).toBeInTheDocument();
    act(() => { runCommand('thread.find'); });
    expect(controls()).not.toBeInTheDocument();
    const field = screen.getByRole('textbox', { name: 'Find in thread' });
    fireEvent.change(field, { target: { value: 'between' } });
    expect(scrollToMessage).toHaveBeenLastCalledWith('note', expect.anything());
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(controls()).toBeInTheDocument();
    expect(scrollToMessage).toHaveBeenCalledTimes(2);
  });
});
