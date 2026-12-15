import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appearance, applyAppearance, saveAppearance } from '@/app/appearance';
import { commandOn, runCommand, runShellCommand } from '@/app/commands';
import { requestOpenThread } from '@/app/open-thread';
import { platform } from '@/app/platform';
import * as keyboard from '@/app/use-soft-keyboard';
import { type MockScenario, useMockController } from '@/app/use-mock-controller';
import { composerDrafts } from '@/chat/composer-drafts';
import { AppShell } from './app-shell';

function Workspace({ scenario = 'list' }: { scenario?: MockScenario }) {
  return <AppShell controller={useMockController(scenario)} />;
}

beforeEach(() => {
  localStorage.clear();
  composerDrafts.clear();
});
afterEach(() => {
  delete document.documentElement.dataset.deviceIdiom;
  localStorage.clear();
  applyAppearance(appearance());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('finding work', () => {
  it('keeps waiting, pinned and recent work together on a phone and returns to that view', async () => {
    const user = userEvent.setup();
    document.documentElement.dataset.deviceIdiom = 'phone';
    const { unmount } = render(<Workspace />);
    const view = (label: string) => screen.getByRole('tab', { name: label });
    expect(view('Sessions')).toHaveAttribute('aria-selected', 'true');
    await user.click(view('Home'));
    expect(screen.getByRole('region', { name: 'Needs you' })).toHaveTextContent('Fix the flaky reconnect test');
    expect(screen.getByRole('region', { name: 'Recent' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Filter Sessions' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Pin Bring Alpha back' }));
    expect(screen.getByRole('region', { name: 'Pinned' })).toHaveTextContent('Bring Alpha back');
    await user.click(screen.getByRole('button', { name: /Open Thread.*Fix the flaky reconnect test/ }));
    expect(await screen.findByRole('region', { name: 'Fix the flaky reconnect test' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: /^Sessions,/ }));
    expect(view('Home')).toHaveAttribute('aria-selected', 'true');
    await user.click(view('Threads'));
    expect(screen.getByRole('group', { name: 'Threads' })).toBeInTheDocument();
    act(() => { runShellCommand('home.open'); });
    expect(view('Home')).toHaveAttribute('aria-selected', 'true');
    unmount();
    render(<Workspace />);
    expect(view('Home')).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('button', { name: 'Search work and commands' }));
    expect(await screen.findByRole('combobox', { name: 'Search work and commands' })).toBeVisible();
  });

  it.each([740, 820])('dismisses the sidebar sheet on navigation on a %ipx iPad', async (width) => {
    const user = userEvent.setup();
    document.documentElement.dataset.deviceIdiom = 'pad';
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
    render(<Workspace />);
    await user.click(await screen.findByRole('button', { name: /Show Sessions/ }));
    const sidebar = await screen.findByRole('dialog', { name: 'Sidebar' });
    await user.click(within(sidebar).getByRole('button', { name: 'Quick search' }));
    const search = await screen.findByRole('combobox', { name: 'Search work and commands' });
    await user.type(search, 'mac reconnect flaky{Enter}');
    expect(await screen.findByRole('region', { name: 'Fix the flaky reconnect test' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Show Sessions/ }));
    await user.click(await screen.findByRole('button', { name: 'Home' }));
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });


  it('opens an exact waiting thread, steps to a Bot, and can go back and forward again', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    const needs = screen.getByRole('region', { name: 'Needs you' });
    expect(within(needs).getAllByRole('button', { name: /^Open (Thread|Bot)/ })).toHaveLength(3);
    await user.click(within(needs).getByRole('button', { name: /Open Thread Fix the flaky reconnect test/ }));
    expect(await screen.findByRole('region', { name: 'Fix the flaky reconnect test' })).toBeInTheDocument();
    act(() => runCommand('work.waiting'));
    expect(await screen.findByRole('region', { name: 'Bot Sentinel' })).toBeInTheDocument();
    act(() => runCommand('history.back'));
    expect(await screen.findByRole('region', { name: 'Fix the flaky reconnect test' })).toBeInTheDocument();
    act(() => runCommand('history.forward'));
    expect(await screen.findByRole('region', { name: 'Bot Sentinel' })).toBeInTheDocument();
    act(() => runCommand('home.open'));
    expect(await screen.findByRole('region', { name: 'Recent' })).toBeInTheDocument();
  });

  it('searches by branch, Host, preview and title, and supports command-only search', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    await user.click(screen.getByRole('button', { name: 'Quick search' }));
    const search = screen.getByRole('combobox', { name: 'Search work and commands' });
    await user.type(search, 'mac reconnect flaky');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option')).toHaveTextContent('Fix the flaky reconnect test');
    await user.clear(search);
    await user.type(search, 'papers');
    expect(screen.getByRole('option')).toHaveTextContent('Reader');
    await user.clear(search);
    await user.type(search, '> settings');
    expect(screen.getByRole('option')).toHaveTextContent('Settings');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
  });

  it('does not run a command while the input method is composing or leave the active option off screen', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    await user.click(screen.getByRole('button', { name: 'Quick search' }));
    const search = screen.getByRole('combobox');
    fireEvent.keyDown(search, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(screen.getByRole('dialog', { name: 'Commands' })).toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(screen.getAllByRole('option').at(-1)).toHaveAttribute('id', search.getAttribute('aria-activedescendant'));
    await user.type(search, 'no result named this');
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    expect(search).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Commands' })).not.toBeInTheDocument();
  });

  it('remembers pins and removes a pinned item from Recent, including after a reload', async () => {
    const user = userEvent.setup();
    const mounted = render(<Workspace />);
    await user.click(screen.getByRole('button', { name: 'Pin Reader' }));
    expect(within(screen.getByRole('region', { name: 'Pinned' })).getByRole('button', { name: /Open Bot Reader/ })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Recent' })).queryByRole('button', { name: /Open Bot Reader/ })).not.toBeInTheDocument();
    mounted.unmount();
    render(<Workspace />);
    await user.click(screen.getByRole('button', { name: 'Unpin Reader' }));
    expect(screen.queryByRole('region', { name: 'Pinned' })).not.toBeInTheDocument();
  });

  it('focuses a saved screen from search and a Home pin without opening a stream', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='desktop' />);
    act(() => runCommand('palette.open'));
    const search = screen.getByRole('combobox', { name: 'Search work and commands' });
    await user.type(search, 'type:screen desktop');
    expect(screen.getByRole('option')).toHaveTextContent('Virtual Desktop');
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    await user.click(screen.getByRole('option', { name: 'Pin to Home' }));
    await user.click(screen.getByRole('option', { name: 'Go to Screen Block' }));
    const desktop = () => screen.getByRole('group', { name: 'Block, Virtual Desktop' });
    await waitFor(() => expect(desktop()).toHaveAttribute('data-focused'));
    expect(within(desktop()).getByRole('button', { name: 'Open desktop' })).toBeInTheDocument();
    act(() => runCommand('home.open'));
    const pin = await screen.findByRole('button', { name: /Open Screen Virtual Desktop/ });
    await user.click(pin);
    await waitFor(() => expect(desktop()).toHaveAttribute('data-focused'));
    expect(within(desktop()).getByRole('button', { name: 'Open desktop' })).toBeInTheDocument();
  });

  it('finds an active terminal by its displayed title and goes to the exact Block', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='session' />);
    act(() => runCommand('palette.open'));
    await user.type(screen.getByRole('combobox'), 'type:terminal is:running cargo{Enter}');
    await waitFor(() => expect(screen.getByRole('group', { name: /Block, cargo test/ })).toHaveAttribute('data-focused'));
  });

  it('chooses a specific thread from a split, including a minimized Block', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='session' />);
    act(() => runCommand('palette.open'));
    await user.type(screen.getByRole('combobox'), 'steer handling{Enter}');
    await waitFor(() => expect(screen.getByRole('group', { name: /Floating, Steer handling/ })).toHaveAttribute('data-focused'));
    expect(screen.queryByRole('button', { name: /Maximize Steer handling/ })).not.toBeInTheDocument();
    const pane = screen.getByRole('group', { name: /Floating, Steer handling/ });
    await waitFor(() => expect(within(pane).getByRole('textbox', { name: 'Message agent' })).toHaveFocus());
  });
});

describe('focused tools and keyboard navigation', () => {
  it('runs the owning thread’s tools without waiting for pointer or keyboard focus to change', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='desk' />);
    const left = screen.getByRole('group', { name: /Block, Keep closed threads/ });
    const right = screen.getByRole('group', { name: /Block, Keep focus/ });
    const tools = (block: HTMLElement) => within(block.querySelector('[data-slot="block-rail"]') as HTMLElement);
    const composer = (block: HTMLElement) => within(block).getByRole('textbox', { name: 'Message agent' });
    const header = within(document.querySelector('[data-slot="thread-header"]') as HTMLElement);
    expect(header.queryByRole('button', { name: /Find in Block|Thread outline|Review thread changes/ })).toBeNull();
    expect(tools(right).queryByRole('button', { name: 'Review thread changes' })).toBeNull();
    await user.type(composer(right), 'Keep this draft');
    expect(commandOn('thread.changes')).toBe(false);
    // A programmatic click, like an assistive activation, has no preceding pointerdown.
    fireEvent.click(tools(left).getByRole('button', { name: 'Review thread changes' }));
    expect(screen.getByRole('dialog', { name: /Thread changes/ })).toHaveTextContent('src/recent.ts');
    await user.keyboard('{Escape}');
    act(() => composer(left).focus());
    fireEvent.click(tools(right).getByRole('button', { name: 'Thread outline' }));
    expect(screen.getByRole('option')).toHaveTextContent('Check how tab switching works');
    await user.keyboard('{Escape}');
    act(() => composer(left).focus());
    fireEvent.click(tools(right).getByRole('button', { name: 'Find in Block' }));
    expect(within(right).getByRole('textbox', { name: 'Find in thread' })).toHaveFocus();
    expect(within(left).queryByRole('search')).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(tools(right).getByRole('button', { name: /switch actions$/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Focus the Composer' }));
    expect(composer(right)).toHaveFocus();
    expect(composer(right)).toHaveValue('Keep this draft');
    await user.click(header.getByRole('button', { name: 'Session menu' }));
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Balance Splits');
    expect(menu).not.toHaveTextContent(/Thread|Composer|Split Right|Split Down|Zoom/);
  });

  it('moves overflow into the same Block menu at narrow widths and keeps both splits together', async () => {
    // happy-dom has no layout. Report the dimensions of just this rail and its More button.
    const observers = new Map<Element, () => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(readonly measure: () => void) {}
      observe(element: Element) { observers.set(element, this.measure); }
      unobserve(element: Element) { observers.delete(element); }
      disconnect() {}
    });
    const user = userEvent.setup();
    render(<Workspace scenario='desk' />);
    const left = screen.getByRole('group', { name: /Block, Keep closed threads/ });
    const row = left.querySelector('[data-slot="block-rail"]') as HTMLElement;
    const more = within(row).getByRole('button', { name: /Recent actions$/ });
    const resize = (width: number, button: number) => {
      Object.defineProperty(row, 'clientWidth', { configurable: true, value: width });
      Object.defineProperty(more, 'offsetWidth', { configurable: true, value: button });
      act(() => observers.get(row)!());
    };
    const buttons = () => within(row).getAllByRole('button').map((button) => button.title);
    act(() => within(row).getByRole('button', { name: 'Find in Block' }).focus());
    resize(320, 40);
    expect(buttons()).toEqual(['Split Right', 'Split Down', 'More', 'Close']);
    expect(more).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'Float' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Review changes…' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Thread outline…' }));
    expect(screen.getByRole('combobox', { name: 'Search prompts' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Find in thread…' }));
    const search = within(left).getByRole('textbox', { name: 'Find in thread' });
    expect(search).toHaveFocus();
    await user.type(search, 'closed');
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Find in thread…' }));
    expect(search).toHaveFocus();
    expect(search).toHaveValue('closed');
    expect(search).toHaveSelection('closed');
    await user.keyboard('{Escape}');
    resize(100, 28);
    expect(buttons()).toEqual(['More']);
    await user.click(more);
    expect(screen.getByRole('menuitem', { name: 'Close' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Split Right' }));
    expect(await screen.findByRole('menu', { name: 'New Block' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    resize(600, 28);
    expect(buttons().slice(-6)).toEqual(['Split Right', 'Split Down', 'Float', 'Zoom', 'More', 'Close']);
    expect(within(row).getByRole('button', { name: 'Review thread changes' })).toBeVisible();
  });

  it('aligns the shared controls on a Screen and its neighboring thread', () => {
    render(<Workspace scenario='desktop' />);
    const desktop = screen.getByRole('group', { name: 'Block, Virtual Desktop' });
    const thread = screen.getByRole('textbox', { name: 'Message agent' }).closest('[data-slot="docked-block"]')!;
    for (const block of [desktop, thread]) {
      const actions = block.querySelector('[data-slot="block-rail"]')!.lastElementChild as HTMLElement;
      expect(within(actions).getAllByRole('button').map((button) => button.title))
        .toEqual(['Split Right', 'Split Down', 'Float', 'Zoom', 'More', 'Close']);
    }
    expect(within(desktop).queryByRole('button', { name: /Find in Block|Thread outline|Review thread changes/ })).toBeNull();
  });

  it('moves the keyboard with a Block command and sends only to the highlighted thread', async () => {
    const user = userEvent.setup();
    const sent = vi.fn();
    function Desk() {
      const { model, actions } = useMockController('desk');
      return <AppShell controller={{ model, actions: { ...actions, forThread: (key) => ({
        ...actions.forThread!(key), send(text) { sent(key, text); },
      }) } }} />;
    }
    render(<Desk />);
    const [left, right] = await screen.findAllByRole('textbox', { name: 'Message agent' });
    await user.type(left, 'Save this draft');
    act(() => runCommand('block.focusRight'));
    expect(right).toHaveFocus();
    expect(right.closest('[data-slot="docked-block"]')).toHaveAttribute('data-focused');
    await user.keyboard('Only on the right{Enter}');
    expect(sent.mock.calls).toEqual([['host-mac/focus', 'Only on the right']]);
    expect(left).toHaveValue('Save this draft');
    act(() => runCommand('block.previous'));
    expect(left).toHaveFocus();
    act(() => right.focus());
    expect(right.closest('[data-slot="docked-block"]')).toHaveAttribute('data-focused');
    act(() => runCommand('block.focusLeft'));
    expect(left).toHaveFocus();
    const rail = screen.getByRole('button', { name: 'Split Keep focus after a tab switch right' });
    act(() => rail.focus());
    expect(rail).toHaveFocus();
    expect(right.closest('[data-slot="docked-block"]')).toHaveAttribute('data-focused');
    await user.click(left);
    expect(left).toHaveFocus();
  });

  it('takes Return out of the old draft without popping up a software keyboard', async () => {
    vi.spyOn(keyboard, 'softKeyboard').mockReturnValue(true);
    render(<Workspace scenario='desk' />);
    const [left, right] = await screen.findAllByRole('textbox', { name: 'Message agent' });
    act(() => left.focus());
    act(() => runCommand('block.next'));
    expect(right.closest('[data-slot="docked-block"]')).toHaveAttribute('data-focused');
    expect(left).not.toHaveFocus();
    expect(right).not.toHaveFocus();
    expect(right.closest('[data-block-id]')).toHaveFocus();
  });

  it('moves from a draft to a saved screen without leaving Return in the old input', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='desktop' />);
    const composer = await screen.findByRole('textbox', { name: 'Message agent' });
    await user.type(composer, 'Not for the desktop');
    act(() => runCommand('block.next'));
    expect(screen.getByRole('group', { name: 'Block, Virtual Desktop' })).toHaveAttribute('data-focused');
    expect(composer).not.toHaveFocus();
    await user.keyboard('{Enter}');
    expect(composer).toHaveValue('Not for the desktop');
    expect(screen.getByRole('button', { name: 'Open desktop' })).toBeInTheDocument();
    act(() => runCommand('block.previous'));
    expect(composer).toHaveFocus();
  });

  it('filters prompts without moving the viewport, then jumps to one and returns keyboard focus', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='review' />);
    const composer = screen.getByRole('textbox', { name: 'Message agent' });
    await user.type(composer, 'Do the tests pass?');
    act(() => runCommand('thread.find'));
    await user.type(screen.getByRole('textbox', { name: 'Find in thread' }), 'sorting');
    act(() => runCommand('thread.outline'));
    const filter = screen.getByRole('combobox', { name: 'Search prompts' });
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.type(filter, 'closed');
    expect(screen.getByRole('option')).toHaveTextContent('Why does a closed thread still show up in Recent?');
    fireEvent.keyDown(filter, { key: 'Enter', keyCode: 229 });
    expect(screen.getByRole('dialog', { name: 'Thread outline' })).toBeInTheDocument();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toHaveAttribute('data-message-id'));
    expect(document.activeElement).toHaveTextContent('Why does a closed thread');
    expect(screen.queryByRole('textbox', { name: 'Find in thread' })).not.toBeInTheDocument();
    expect(composer).toHaveValue('Do the tests pass?');
  });

  it('copies the visible replies as Markdown from the phone and reports a clipboard failure', async () => {
    document.documentElement.dataset.deviceIdiom = 'phone';
    const user = userEvent.setup();
    const copy = vi.spyOn(platform(), 'writeClipboard').mockRejectedValueOnce(new Error('no access')).mockResolvedValue();
    render(<Workspace scenario='review' />);
    await user.click(screen.getByRole('button', { name: 'Thread outline' }));
    const button = screen.getByRole('button', { name: 'Copy messages' });
    await user.click(button);
    expect(await screen.findByText(/Couldn’t copy/)).toBeInTheDocument();
    await user.click(button);
    expect(await screen.findByText(/Copied as Markdown/)).toBeInTheDocument();
    const content = copy.mock.calls[1][0];
    expect(content).toContain('## You\n\nWhy does a closed thread');
    expect(content).toContain('## Assistant\n\nClosed threads now disappear from **Recent**');
    expect(content).not.toContain('MAX_RECENT');
  });

  it('keeps the underlying Block intact while a dialog owns the keyboard', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='review' />);
    expect(commandOn('block.close')).toBe(true);
    act(() => runShellCommand('settings.open'));
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    expect(runShellCommand('block.close')).toBe(false);
    expect(runShellCommand('home.open')).toBe(false);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('textbox', { name: 'Message agent' })).toBeInTheDocument();
  });

  it('reveals an agent-reported edit in its folded tool and preserves the draft', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='review' />);
    const composer = screen.getByRole('textbox', { name: 'Message agent' });
    await user.type(composer, 'Is this covered?');
    await user.click(screen.getByRole('button', { name: 'Review thread changes' }));
    const file = screen.getByRole('region', { name: 'Edit to src/recent.ts' });
    await user.click(within(file).getByRole('button', { name: 'Show in thread' }));
    expect(screen.queryByRole('dialog', { name: /Thread changes/ })).not.toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Edit to src/recent.ts' })).toHaveTextContent("thread.state !== 'closed'");
    expect(composer).toHaveValue('Is this covered?');
  });

  it('keeps the phone’s only Block in its own rail below the pill tab', async () => {
    document.documentElement.dataset.deviceIdiom = 'phone';
    const user = userEvent.setup();
    render(<Workspace scenario='review' />);
    expect(screen.queryByRole('tablist', { name: 'Blocks in this tab' })).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="tab-picker"]')).toHaveClass('rounded-full');
    const rail = document.querySelector('[data-slot="block-rail"]') as HTMLElement;
    expect(rail.closest('header')).toBeNull();
    expect(within(rail).getByRole('button', { name: /Recent actions/ })).toBeVisible();
    expect(within(rail).getByRole('button', { name: 'Close Keep closed threads out of Recent' })).toBeVisible();
    await user.click(within(rail).getByRole('button', { name: 'Review thread changes' }));
    expect(await screen.findByRole('dialog', { name: /Thread changes/ })).toBeInTheDocument();
  });

  it('replaces phone tools and the link target as arrow keys switch Blocks', async () => {
    document.documentElement.dataset.deviceIdiom = 'phone';
    const user = userEvent.setup();
    const copy = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    render(<Workspace scenario='desk' />);
    const picker = within(screen.getByRole('tablist', { name: 'Blocks in this tab' }));
    const first = picker.getByRole('tab', { name: /Keep closed threads/ });
    const second = picker.getByRole('tab', { name: /Keep focus/ });
    act(() => first.focus());
    expect(screen.getByRole('button', { name: 'Review thread changes' })).toBeVisible();
    await user.keyboard('{ArrowRight}');
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'Review thread changes' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /switch actions$/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Copy thread link' }));
    expect(copy).toHaveBeenCalledWith('weave://thread/host-mac/focus');
    act(() => second.focus());
    await user.keyboard('{ArrowLeft}');
    expect(first).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Review thread changes' })).toBeVisible();
  });

  it('moves between tabs with arrows and the numbered commands and balances the current layout', async () => {
    const user = userEvent.setup();
    render(<Workspace scenario='session' />);
    const tabs = within(screen.getByRole('tablist', { name: 'Tabs' }));
    const first = tabs.getAllByRole('tab')[0];
    expect(first.parentElement?.parentElement).toHaveClass('rounded-full', 'bg-muted/50');
    expect(first).toHaveClass('rounded-full', 'bg-muted');
    expect(tabs.queryByRole('button')).toBeNull();
    act(() => first.focus());
    await user.keyboard('{ArrowRight}');
    expect(tabs.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
    expect(commandOn('tab.balance')).toBe(false);
    act(() => runCommand('tab.go1'));
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(commandOn('tab.balance')).toBe(true);
    act(() => runCommand('tab.balance'));
    act(() => runCommand('tab.go9'));
    expect(tabs.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('Session lifetimes', () => {
  it('removes a newly started Session from search when its last Block closes', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    act(() => runCommand('worktree.new'));
    await user.click(await screen.findByRole('option', { name: /weave/ }));
    await user.type(await screen.findByLabelText('New branch'), 'fresh-session');
    await user.click(screen.getByRole('button', { name: 'Create and start' }));
    const worktree = await screen.findByRole('region', { name: 'Session weave.fresh-session' });
    await user.click(await within(worktree).findByRole('button', { name: 'Close New thread' }));
    await waitFor(() => expect(worktree).not.toBeInTheDocument());
    act(() => runCommand('palette.open'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Search work and commands' }), { target: { value: 'type:session fresh-session' } });
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('forgets navigation and can select the same Session after pairing again', async () => {
    const user = userEvent.setup();
    let actions!: ReturnType<typeof useMockController>['actions'];
    function Paired() {
      const controller = useMockController('list');
      actions = controller.actions;
      return <AppShell controller={controller} />;
    }
    render(<Paired />);
    act(() => requestOpenThread('host-server/upload-failures'));
    await screen.findByRole('region', { name: 'Session odin' });
    expect(commandOn('history.back')).toBe(true);
    await act(async () => { await actions.forgetDispatcher(); });
    expect(localStorage.getItem('weave.session')).toBeNull();
    await user.type(screen.getByLabelText('URL'), 'wss://example.test:7342');
    await user.type(screen.getByLabelText('Code'), 'ABCD-1234');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    await screen.findByRole('region', { name: 'Recent' });
    expect(commandOn('history.back')).toBe(false);
    act(() => requestOpenThread('host-server/upload-failures'));
    expect(await screen.findByRole('region', { name: 'Session odin' })).toBeVisible();
  });
});

describe('a search opened from a link', () => {
  function Launched({ starting = false, query, paired = true }: { starting?: boolean; query?: string; paired?: boolean }) {
    const controller = useMockController(paired ? 'list' : 'unpaired');
    const [seen, setSeen] = useState<string>();
    const pending = query !== undefined && seen !== query;
    return <AppShell controller={{ ...controller, model: { ...controller.model, starting } }}
      searchRequest={pending ? { query } : undefined} onSearchHandled={() => setSeen(query)} />;
  }

  it('waits for startup, offers matching work once and leaves the current Session alone', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Launched starting query='type:bot is:waiting' />);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<Launched query='type:bot is:waiting' />);
    const input = await screen.findByRole('combobox', { name: 'Search work and commands' });
    expect(input).toHaveValue('type:bot is:waiting');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('region', { name: 'Recent' })).toBeInTheDocument();
    act(() => runCommand('palette.open'));
    expect(screen.getByRole('combobox', { name: 'Search work and commands' })).toHaveValue('');
  });

  it('keeps an empty linked search free of commands while work is still loading', async () => {
    function Empty() {
      const controller = useMockController('list');
      return <AppShell controller={{ ...controller, model: { ...controller.model, known: [], threads: [], bots: [], projects: [] } }}
        searchRequest={{ query: '' }} />;
    }
    const user = userEvent.setup();
    render(<Empty />);
    const input = await screen.findByRole('combobox', { name: 'Search work and commands' });
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveFocus();
    await user.keyboard('{Escape}');
    act(() => runCommand('palette.open'));
    expect(screen.getByRole('option', { name: /New Worktree/ })).toBeVisible();
  });

  it('does not replace a schedule draft when a thread link or notification arrives', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    act(() => runCommand('palette.open'));
    const input = screen.getByRole('combobox', { name: 'Search work and commands' });
    fireEvent.change(input, { target: { value: 'type:bot reader' } });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    await user.click(screen.getByRole('option', { name: 'Manage Bot and schedules…' }));
    await user.click(await screen.findByRole('tab', { name: 'Schedules' }));
    await user.click(await screen.findByRole('button', { name: 'New schedule' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'New schedule' }));
    const message = dialog.getByLabelText('Message');
    await user.type(message, 'Summarise this week’s reports');
    act(() => requestOpenThread('host-mac/fix-reconnect'));
    expect(message).toHaveValue('Summarise this week’s reports');
    expect(message).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('dialog', { name: /Reader/ })).toBeVisible();
  });

  it('never offers a command for incoming text, even if no work matches', async () => {
    const user = userEvent.setup();
    render(<Launched query='New Worktree' />);
    const input = await screen.findByRole('combobox', { name: 'Search work and commands' });
    expect(screen.queryByRole('option', { name: /New Worktree/ })).toBeNull();
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('New Worktree');
    fireEvent.change(input, { target: { value: '> New Worktree' } });
    expect(screen.getByRole('option', { name: /New Worktree/ })).toBeInTheDocument();
  });

  it('leaves a modal in progress alone and drops the request instead of replaying it', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Launched />);
    act(() => runCommand('settings.open'));
    rerender(<Launched query='type:bot' />);
    expect(screen.queryByRole('dialog', { name: 'Commands' })).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('never carries a request through pairing', async () => {
    const user = userEvent.setup();
    render(<Launched paired={false} query='old workspace' />);
    expect(screen.queryByRole('dialog', { name: 'Commands' })).toBeNull();
    await user.type(screen.getByLabelText('URL'), 'wss://example.test:7342');
    await user.type(screen.getByLabelText('Code'), 'ABCD-1234');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    await screen.findByRole('region', { name: 'Recent' });
    expect(screen.queryByRole('dialog', { name: 'Commands' })).toBeNull();
  });
});

describe('one-time pairing links', () => {
  function Launched({ starting = false, paired = false }: { starting?: boolean; paired?: boolean }) {
    const controller = useMockController(paired ? 'list' : 'unpaired');
    const [offer, setOffer] = useState<{ url: string; code: string } | undefined>({ url: 'wss://example.test:7342', code: 'ABCD-1234' });
    return <AppShell controller={{ ...controller, model: { ...controller.model, starting } }}
      pairingOffer={offer} onOfferShown={() => setOffer(undefined)} />;
  }

  it('discards a consumed offer before opening Connections or forgetting the device', async () => {
    const user = userEvent.setup();
    render(<Launched />);
    expect(screen.getByLabelText('Code')).toHaveValue('ABCD-1234');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    await screen.findByRole('region', { name: 'Recent' });
    act(() => runCommand('connections.open'));
    await user.click(screen.getByRole('button', { name: 'Pair again' }));
    expect(screen.getByLabelText('Code')).toHaveValue('');
  });

  it('waits for startup and shows a new offer exactly once on a paired device', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Launched paired starting />);
    expect(screen.queryByLabelText('Code')).not.toBeInTheDocument();
    rerender(<Launched paired />);
    expect(await screen.findByLabelText('Code')).toHaveValue('ABCD-1234');
    await user.keyboard('{Escape}');
    act(() => runCommand('connections.open'));
    expect(screen.queryByLabelText('Code')).not.toBeInTheDocument();
  });
});

describe('appearance', () => {
  it('uses sensible defaults for unavailable and invalid preferences and resolves the system choice', () => {
    localStorage.setItem('weave.appearance', '{');
    expect(appearance().theme).toBe('dark');
    localStorage.setItem('weave.appearance', JSON.stringify({ theme: 'unknown', compact: 'true', largeText: true }));
    expect(appearance()).toEqual({ theme: 'dark', compact: false, wide: false, largeText: true, wrapCode: true });
    const auto = { ...appearance(), theme: 'system' as const };
    applyAppearance(auto, true);
    expect(document.documentElement.dataset.theme).toBe('light');
    applyAppearance(auto, false);
    expect(document.documentElement).toHaveClass('dark');
    saveAppearance(auto);
    expect(appearance()).toEqual(auto);
  });

  it('changes theme and reading mode, and lists the real shortcuts', async () => {
    const user = userEvent.setup();
    render(<Workspace />);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('radio', { name: /light/i }));
    await user.click(screen.getByRole('checkbox', { name: /Larger text/ }));
    expect(appearance()).toMatchObject({ theme: 'light', largeText: true });
    expect(document.documentElement).toHaveAttribute('data-large-text');
    await user.click(screen.getByRole('tab', { name: /Keyboard shortcuts/ }));
    await user.type(screen.getByRole('searchbox', { name: 'Search shortcuts' }), 'find in block');
    expect(screen.getByText('Find in Block…')).toBeInTheDocument();
    expect(screen.queryByText('New Thread')).not.toBeInTheDocument();
  });
});
