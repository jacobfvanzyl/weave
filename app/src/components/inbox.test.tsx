import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InboxContext, InboxThread, useVisibleRequests } from '@/app/inbox-context';
import { inboxLink, requestOpenInbox } from '@/app/open-thread';
import * as platforms from '@/app/platform';
import { useMockController } from '@/app/use-mock-controller';
import { threadBlock } from '@/session/blocks';
import { layoutWith } from '@/session/layout';
import { AppShell } from './app-shell';

function App({ starting, offline, resolved, successor }: {
  starting?: boolean; offline?: boolean; resolved?: string; successor?: boolean;
}) {
  const { model, actions } = useMockController('inbox');
  if (starting) return <AppShell controller={{ model: { starting, hosts: [], threads: [], agents: {}, unread: new Set() }, actions }} />;
  const inbox = { ...model.inbox!, current: !offline, items: model.inbox!.items.filter((item) => item.id !== resolved) };
  const dispatcher = offline ? { ...model.dispatcher!, status: 'reconnecting' as const } : model.dispatcher;
  const bots = successor ? model.bots?.map((bot) => bot.id === 'b-scout' ? { ...bot, thread: 'new-thread' } : bot) : model.bots;
  const scout = model.bots!.find((bot) => bot.id === 'b-scout')!;
  const known = successor ? [...model.known!, {
    hostId: scout.hostId, directory: scout.home, keepsOwn: true, threads: ['b-scout-now'],
    layout: layoutWith([threadBlock('b-scout-now', 'prior')], { id: 'stale' }),
  }] : model.known;
  return <AppShell controller={{ model: { ...model, dispatcher, inbox, bots, known }, actions }} />;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps a cold tap through startup and reconnect, checking only its item', async () => {
  expect(inboxLink('weave://inbox/first?answer=yes')).toBeUndefined();
  expect(inboxLink('weave://inbox/first/extra')).toBeUndefined();
  requestOpenInbox(inboxLink('weave://inbox/second')!);
  const { rerender } = render(<App starting />);
  await screen.findByRole('dialog', { name: 'Checking request' });
  rerender(<App offline />);
  await screen.findByRole('dialog', { name: 'Request offline' });
  expect(screen.queryByRole('group', { name: 'Permission request' })).toBeNull();
  rerender(<App />);
  await waitFor(() => expect(document.activeElement?.getAttribute('data-request-id')).toBe('focus-permission'));
  const cards = screen.getAllByRole('group', { name: 'Permission request' });
  expect(cards).toHaveLength(2);
  expect(within(cards[0]).queryByText(/^Expires /)).toBeNull();
  expect(within(cards[1]).getByText(/^Expires /)).toHaveAttribute('datetime');
});

it('displays the exact Bot request, without substituting its successor for a stale link', async () => {
  const { rerender } = render(<App />);
  act(() => requestOpenInbox('scout'));
  await waitFor(() => expect(document.activeElement?.getAttribute('data-request-id')).toBe('desk-permission'));
  expect(screen.getByText('gh issue list')).toBeInTheDocument();
  rerender(<App resolved="scout" successor />);
  act(() => requestOpenInbox('scout'));
  await screen.findByRole('dialog', { name: 'No longer waiting' });
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
});

it('keeps a live question in an earlier Bot thread out of the successor’s Session', async () => {
  render(<App successor />);
  act(() => requestOpenInbox('scout'));
  const view = await screen.findByRole('dialog', { name: 'Permission requested' });
  await waitFor(() => expect(within(view).getByRole('heading', { name: 'Permission requested' })).toHaveFocus());
  expect(within(view).getByText('gh issue list')).toBeInTheDocument();
  expect(document.querySelector('[data-session]')).toBeNull();
});

it('limits an unplaced occurrence to its card and removes the form after an answer elsewhere', async () => {
  const { rerender } = render(<App />);
  const home = screen.getByRole('region', { name: 'Needs you' });
  const report = within(home).getByRole('button', { name: /Nightly report/ });
  const deadline = within(report).getByText(/^Expires /).getAttribute('datetime');
  fireEvent.click(report);
  const view = await screen.findByRole('dialog', { name: 'Question' });
  expect(within(view).getByText(/^Expires /)).toHaveAttribute('datetime', deadline);
  expect(within(view).getByRole('button', { name: 'Submit' })).toBeInTheDocument();
  expect(within(view).queryByRole('textbox')).toBeNull();
  rerender(<App resolved="report" />);
  await screen.findByRole('dialog', { name: 'No longer waiting' });
  expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
  expect(document.querySelector('[data-session]')).toBeNull();
});

it('never redirects unknown or dismissed items to the first request', async () => {
  render(<App />);
  act(() => requestOpenInbox('gone'));
  const dialog = await screen.findByRole('dialog', { name: 'No longer waiting' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('button', { name: /Permission 1.*New/ })).toBeInTheDocument();
  expect(document.querySelector('[data-session]')).toBeNull();
});

function observeRequest(dialog = false) {
  const markSeen = vi.fn();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  const items = ['a', 'b'].map((id) => ({ id, hostId: 'h', live: true,
    request: { pendingId: id, threadId: 't', createdAt: 1, kind: 'permission' as const } }));
  let observe!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: typeof observe) { observe = cb; }
    observe() {}
    disconnect() {}
  });
  const cards = new Map([['a', {}], ['b', {}]]);
  function Transcript() {
    const viewport = useRef<HTMLDivElement>(null);
    useVisibleRequests(viewport, cards);
    const view = <div ref={viewport}><div data-request-id="a">A</div><div data-request-id="b">B</div></div>;
    return dialog ? <div role="dialog">{view}</div> : view;
  }
  const { unmount } = render(<InboxContext.Provider value={{ items, markSeen }}><InboxThread.Provider value="h/t">
    <Transcript />
  </InboxThread.Provider></InboxContext.Provider>);
  const card = screen.getByText('B');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 64));
  const hit = vi.fn(() => document.body as Element);
  const previous = document.elementFromPoint;
  document.elementFromPoint = hit;
  return { observe, card, focus, markSeen, hit, unmount, restore: () => { document.elementFromPoint = previous; } };
}

it.each(['scroll', 'animationend'])('checks the focused, unobscured card again on %s', (event) => {
  const { observe, card, focus, markSeen, hit, restore } = observeRequest(event === 'animationend');
  try {
    observe([{ target: card, isIntersecting: true }]);
    expect(markSeen).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    fireEvent.focus(window);
    expect(markSeen).not.toHaveBeenCalled();
    hit.mockReturnValue(card);
    card.setAttribute('inert', '');
    fireEvent.scroll(card.parentElement!);
    expect(markSeen).not.toHaveBeenCalled();
    card.removeAttribute('inert');
    const target = event === 'animationend' ? screen.getByRole('dialog') : card.parentElement!;
    if (event === 'animationend') {
      fireEvent(card, new Event(event, { bubbles: true }));
      target.setAttribute('data-closed', '');
      fireEvent(target, new Event(event));
      expect(markSeen).not.toHaveBeenCalled();
      target.removeAttribute('data-closed');
    }
    fireEvent(target, new Event(event));
    fireEvent(target, new Event(event));
    expect(markSeen.mock.calls).toEqual([['b']]);
  } finally {
    restore();
  }
});

it('uses the active iOS scene on a cold tap and ignores late native replies', async () => {
  const pending: ((active: boolean) => void)[] = [];
  const windowActive = () => new Promise<boolean>((resolve) => pending.push(resolve));
  vi.spyOn(platforms, 'platform').mockReturnValue({ ...platforms.platform(), kind: 'ios', windowActive });
  const { observe, card, markSeen, hit, restore, unmount } = observeRequest(true);
  const answer = async (active: boolean) => {
    expect(pending).toHaveLength(1);
    pending.shift()!(active);
    await Promise.resolve();
  };
  try {
    hit.mockReturnValue(card);
    observe([{ target: card, isIntersecting: true }]);
    await answer(false);
    fireEvent.focus(window);
    fireEvent.blur(window);
    await answer(true);
    fireEvent.focus(window);
    hit.mockReturnValue(document.body);
    await answer(true);
    expect(markSeen).not.toHaveBeenCalled();
    hit.mockReturnValue(card);
    fireEvent.focus(window);
    await answer(true);
    expect(markSeen.mock.calls).toEqual([['b']]);
    const other = screen.getByText('A');
    hit.mockReturnValue(other);
    observe([{ target: other, isIntersecting: true }]);
    unmount();
    await answer(true);
    expect(markSeen).toHaveBeenCalledTimes(1);
  } finally {
    restore();
  }
});

it('fetches review details only on open, then dismisses without answering a request', async () => {
  render(<App />);
  const reason = /Please review the new tab order/;
  const review = () => screen.queryByRole('button', { name: /Review requested/ });
  expect(screen.queryByText(reason)).toBeNull();
  act(() => requestOpenInbox('review'));
  const dialog = await screen.findByRole('dialog', { name: 'Review requested' });
  expect(await within(dialog).findByText(reason)).toBeInTheDocument();
  expect(within(dialog).queryByRole('button', { name: 'Allow once' })).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(review()!);
  await screen.findByText(reason);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(review()).toBeNull());
  expect(screen.getByRole('button', { name: /Permission 2/ })).toBeInTheDocument();
  act(() => requestOpenInbox('review'));
  await screen.findByRole('dialog', { name: 'No longer waiting' });
});
