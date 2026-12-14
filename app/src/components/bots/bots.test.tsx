import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppController } from '@/app/app-controller';
import { runCommand } from '@/app/commands';
import { requestOpenThread } from '@/app/open-thread';
import { platform } from '@/app/platform';
import { useMockController } from '@/app/use-mock-controller';
import { composerDrafts, writeComposerDraft } from '@/chat/composer-drafts';
import { AppShell } from '@/components/app-shell';
import { BotList } from './bot-list';
import { policyLabel } from './bot-page';

it('distinguishes all three policies with no automatic approvals', () => {
  expect(policyLabel({ otherwise: 'wait' })).toMatch(/Waits up to 30 minutes/);
  expect(policyLabel({})).toBe('Asks you to approve each request.');
  expect(policyLabel({ otherwise: 'reject' })).toBe('Rejects all permission requests.');
});

function MockApp({ turnMs, change }: { turnMs?: number; change?(controller: AppController): AppController }) {
  const controller = useMockController('list', { turnMs });
  return <AppShell controller={change ? change(controller) : controller} />;
}

const setIdiom = (idiom?: 'phone' | 'pad') => {
  if (idiom) document.documentElement.dataset.deviceIdiom = idiom;
  else delete document.documentElement.dataset.deviceIdiom;
};

beforeEach(() => {
  localStorage.clear();
  composerDrafts.clear();
});
afterEach(() => setIdiom());

const bots = () => screen.getByRole('group', { name: 'Bots' });
const botRow = (name: string) => within(bots()).getByRole('button', { name: new RegExp(`\\b${name}\\b`) });

describe('the Bots in the list', () => {
  it('lists each Bot above the Projects, with what it is doing', () => {
    setIdiom('pad');
    render(<MockApp />);
    const group = bots();
    // Above the Projects.
    expect(group.compareDocumentPosition(screen.getByRole('group', { name: 'weave' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(botRow('Scout')).toHaveTextContent('needs you');
    expect(botRow('Builder')).toHaveTextContent('working');
    expect(botRow('Reader')).toHaveTextContent('Morning brief: three papers worth skimming.');
    expect(within(botRow('Reader')).getByRole('img', { name: 'unread' })).toBeInTheDocument();
    expect(botRow('Gardener')).toHaveTextContent('Tidied the docs and pruned two stale branches.');
    expect(within(botRow('Gardener')).queryByRole('img')).not.toBeInTheDocument();
    expect(botRow('Archivist')).toHaveTextContent('away');
    expect(botRow('Sentinel')).toHaveTextContent('needs you · paused');
    expect(botRow('Courier')).toHaveTextContent('starting a new thread');
    expect(within(group).getByRole('button', { name: 'New Bot' })).toBeEnabled();
    // A Bot's home is no Session of its own in the list.
    expect(screen.queryByRole('button', { name: /^scout/ })).not.toBeInTheDocument();
  });

  it('marks an unread Bot read when opened while the window is active, and keeps arriving messages unread while blurred', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    const arrivedAt = Date.now() + 60_000;
    const withNewMessage = (controller: AppController): AppController => ({
      ...controller,
      model: {
        ...controller.model,
        bots: controller.model.bots?.map((bot) => bot.id === 'b-reader'
          ? { ...bot, lastMessage: 'Afternoon brief: two new updates.', lastMessageAt: arrivedAt }
          : bot),
      },
    });
    const { rerender } = render(<MockApp />);
    expect(within(botRow('Reader')).getByRole('img', { name: 'unread' })).toBeInTheDocument();
    // Opening Reader while active marks it read and clears the dot.
    await user.click(botRow('Reader'));
    await screen.findByRole('region', { name: 'Bot Reader' });
    await waitFor(() => expect(within(botRow('Reader')).queryByRole('img', { name: 'unread' })).not.toBeInTheDocument());
    // Blurring the window (e.g., hiding the Mac window) prevents newly arriving messages from being auto-read.
    act(() => { window.dispatchEvent(new Event('blur')); });
    rerender(<MockApp change={withNewMessage} />);
    expect(botRow('Reader')).toHaveTextContent('Afternoon brief: two new updates.');
    expect(within(botRow('Reader')).getByRole('img', { name: 'unread' })).toBeInTheDocument();
    // Returning focus to the window marks the visible Bot read and clears the dot.
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(within(botRow('Reader')).queryByRole('img', { name: 'unread' })).not.toBeInTheDocument());
  });

  it("shows each Bot's avatar, its emoji on its colour, and the robot for one with neither", async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    const avatar = (row: HTMLElement) => row.querySelector('[data-slot="bot-avatar"]') as HTMLElement;
    expect(avatar(botRow('Scout'))).toHaveTextContent('🦉');
    expect(avatar(botRow('Scout'))).toHaveAttribute('data-color', 'purple');
    // A colour alone keeps the robot; neither is the Bot as it was drawn before.
    expect(avatar(botRow('Gardener'))).toHaveAttribute('data-color', 'green');
    expect(avatar(botRow('Gardener')).querySelector('svg')).toBeInTheDocument();
    expect(avatar(botRow('Reader'))).not.toHaveAttribute('data-color');
    expect(avatar(botRow('Reader')).querySelector('svg')).toBeInTheDocument();
    // Its state's dot sits on the row's right edge rather than overlapping the avatar.
    expect(within(avatar(botRow('Scout'))).queryByRole('img')).not.toBeInTheDocument();
    expect(within(botRow('Scout')).getByRole('img', { name: 'needs you' })).toBeInTheDocument();
    // And atop its Session.
    await user.click(botRow('Scout'));
    expect(avatar(await screen.findByRole('button', { name: /^Scout, .*: about this Bot/ }))).toHaveTextContent('🦉');
  });

  it('says nothing of Bots for a Dispatcher that keeps none, and offers no New Bot where it makes no homes', () => {
    const props = { unread: new Set<string>(), canStart: true, query: '', onOpen() {}, onNewBot() {} };
    const { rerender } = render(<BotList bots={[]} canAdd {...props} />);
    expect(screen.getByRole('button', { name: 'New Bot' })).toBeInTheDocument();
    expect(screen.getByText(/No Bots yet/)).toBeInTheDocument();
    rerender(<BotList bots={[]} canAdd={false} {...props} />);
    expect(screen.queryByRole('button', { name: 'New Bot' })).not.toBeInTheDocument();
    setIdiom('pad');
    rerender(<MockApp change={({ model, actions }) => ({ model: { ...model, bots: undefined, canAddBots: undefined }, actions })} />);
    expect(screen.queryByRole('group', { name: 'Bots' })).not.toBeInTheDocument();
  });
});

describe("a Bot's Session", () => {
  it('has no tabs, and its thread at the top left with no close, and offers no second thread', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    await user.click(botRow('Scout'));
    const view = await screen.findByRole('region', { name: 'Bot Scout' });
    expect(within(view).queryByRole('tablist', { name: 'Tabs' })).not.toBeInTheDocument();
    expect(within(view).queryByRole('button', { name: 'New tab' })).not.toBeInTheDocument();
    const block = await within(view).findByRole('group', { name: 'Block, Morning sweep of the issue tracker' });
    expect(within(block).queryByRole('button', { name: /^Close/ })).not.toBeInTheDocument();
    expect(within(block).queryByRole('button', { name: /^Float/ })).not.toBeInTheDocument();
    const rail = block.querySelector('[data-slot="block-rail"]') as HTMLElement;
    expect(rail).not.toHaveClass('cursor-grab');
    expect(within(rail).getByRole('button', { name: 'Find in Block' })).toBeVisible();
    await user.click(within(rail).getByRole('button', { name: /tracker actions$/ }));
    expect(screen.getByRole('menuitem', { name: 'Thread status' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /Delete thread|Pin to Home/ })).toBeNull();
    await user.keyboard('{Escape}');
    // No New Block in its title row, as in any Session's: its Block's splits open it, and it
    // offers terminals, and no thread.
    expect(within(view).queryByRole('button', { name: /^New Block/ })).not.toBeInTheDocument();
    await user.click(within(block).getByRole('button', { name: /^Split .* right/ }));
    const menu = await screen.findByRole('menu', { name: 'New Block' });
    expect(within(menu).queryByRole('menuitem', { name: /^New thread/ })).not.toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'New terminal' })).toBeInTheDocument();
  });

  it('starts a Bot with no thread on its first prompt, and carries on in the thread it gets', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp turnMs={50} />);
    await user.click(botRow('Newcomer'));
    const view = await screen.findByRole('region', { name: 'Bot Newcomer' });
    expect(within(view).getByText(/has no thread yet/)).toBeInTheDocument();
    await user.type(within(view).getByRole('textbox', { name: 'Message agent' }), 'Hello there');
    await user.keyboard('{Enter}');
    expect(await within(view).findByText(/Starting Newcomer's first thread/)).toBeInTheDocument();
    // The thread it gets has its Block, top left, with the prompt in it.
    const block = await screen.findByRole('group', { name: 'Block, Hello there' }, { timeout: 3000 });
    expect(within(block).getAllByText('Hello there').length).toBeGreaterThan(0);
  });

  it('keeps a follow-up typed while waiting for the first thread and recovers a late failure there', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    let fail!: () => void;
    const sendToBot = vi.fn(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('Disconnected')); }));
    const { rerender } = render(<MockApp change={({ model, actions }) => ({
      actions: { ...actions, sendToBot },
      model: { ...model, bots: model.bots?.map((bot) => bot.id === 'b-reader' ? { ...bot, thread: undefined, threads: [] } : bot) },
    })} />);
    await user.click(botRow('Reader'));
    await user.type(await screen.findByRole('textbox', { name: 'Message agent' }), 'First{Enter}My next thought');
    expect(sendToBot).toHaveBeenCalledOnce();
    rerender(<MockApp />);
    const block = await screen.findByRole('group', { name: 'Block, Papers to read this week' });
    await act(async () => fail());
    expect(within(block).getByRole('textbox', { name: 'Message agent' })).toHaveValue('My next thought');
    expect(within(block).getByRole('list', { name: 'Unsent messages' })).toHaveTextContent('First');
    expect(composerDrafts.has('bot:b-reader')).toBe(false);
    expect(composerDrafts.get('host-mac/b-reader-now')?.text).toBe('My next thought');
    expect(sendToBot).toHaveBeenCalledOnce();
  });

  it('carries a draft into the first thread started elsewhere without replacing an existing draft or following a rotation', async () => {
    setIdiom('phone');
    writeComposerDraft('bot:b-reader', { text: 'On this device', revision: 1 });
    writeComposerDraft('host-mac/b-reader-now', { text: 'Already started', revision: 1 });
    writeComposerDraft('bot:b-gardener', { text: 'Before rotation', revision: 1 });
    const user = userEvent.setup();
    render(<MockApp />);
    expect(composerDrafts.get('host-mac/b-gardener-1')?.text).toBe('Before rotation');
    expect(composerDrafts.has('host-mac/b-gardener-now')).toBe(false);
    expect(composerDrafts.has('bot:b-reader')).toBe(false);
    await user.click(botRow('Reader'));
    const input = await screen.findByRole('textbox', { name: 'Message agent' });
    expect(input).toHaveValue('Already started');
    await user.click(screen.getByRole('button', { name: 'Add to draft' }));
    expect(input).toHaveValue('Already started\n\nOn this device');
  });

  it('follows the Bot to its new thread', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp turnMs={50} />);
    await user.click(botRow('Gardener'));
    await screen.findByRole('group', { name: 'Block, Tidying the docs' });
    await user.click(screen.getByRole('button', { name: /^Gardener, idle: about this Bot/ }));
    const page = await screen.findByRole('dialog', { name: /Gardener/ });
    await user.click(within(page).getByRole('tab', { name: 'Threads' }));
    await user.click(within(page).getByRole('button', { name: 'New thread' }));
    await user.click(await screen.findByRole('button', { name: 'Start a new thread' }));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Gardener/ })).not.toBeInTheDocument());
    expect(await screen.findByRole('group', { name: 'Block, Gardener, carrying on' }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Block, Tidying the docs' })).not.toBeInTheDocument();
  });

  it('opens from a waiting thread of the Bot, as any thread in a Session does', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    // As a notification's click or a `weave://thread` link asks.
    act(() => requestOpenThread('host-mac/b-sentinel-now'));
    expect(await screen.findByRole('region', { name: 'Bot Sentinel' })).toBeInTheDocument();
    expect(botRow('Sentinel')).toHaveAttribute('aria-current', 'page');
    // What waits on the person counts the Bots too, but the one on screen: a Session's thread and Scout.
    expect(screen.getByRole('button', { name: /Hide Sessions/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Hide Sessions/ }));
    expect(screen.getByRole('button', { name: 'Show Sessions, 2 waiting' })).toBeInTheDocument();
  });
});

describe("a Bot's page", () => {
  const openPage = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(botRow(name));
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${name}, .*: about this Bot`) }));
    return screen.findByRole('dialog', { name: new RegExp(name) });
  };

  it('shows a draft from before the first thread in its read-only history and copies only its text on request', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    const text = 'Before the first run\n  **Keep my formatting**';
    const photo = { data: 'aGVsbG8=', mimeType: 'image/jpeg' };
    writeComposerDraft('bot:b-gardener', { text, revision: 1,
      selection: { items: [{ id: 1, name: 'a.jpg', photo: true, value: photo, size: 5 }] } });
    writeComposerDraft('host-mac/b-gardener-now', { text: 'Draft today', revision: 1 });
    const write = vi.spyOn(platform(), 'writeClipboard').mockRejectedValueOnce(new Error('Denied')).mockResolvedValueOnce();
    try {
      render(<MockApp />);
      const page = await openPage(user, 'Gardener');
      await user.click(within(page).getByRole('tab', { name: 'Threads' }));
      await user.click(within(page).getByRole('button', { name: /Pruning stale branches/ }));
      const reader = await screen.findByRole('dialog', { name: 'Pruning stale branches' });
      expect(within(reader).queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument();
      const drafts = within(reader).getByRole('region', { name: 'Unsent drafts' });
      expect(drafts.textContent).toContain(text);
      expect(drafts.textContent).not.toContain(photo.data);
      expect(write).not.toHaveBeenCalled();
      const copy = within(drafts).getByRole('button', { name: 'Copy draft text' });
      await user.click(copy);
      expect(within(drafts).getByRole('status')).toHaveTextContent('Couldn’t copy');
      await user.click(copy);
      expect(within(drafts).getByRole('status')).toHaveTextContent('Draft copied');
      expect(write).toHaveBeenLastCalledWith(text);
      expect(composerDrafts.get('host-mac/b-gardener-now')?.text).toBe('Draft today');
      expect(composerDrafts.get('host-mac/b-gardener-1')?.text).toBe(text);
    } finally {
      write.mockRestore();
    }
  });

  it('shows what it is, its schedules with their actions, and its earlier threads to read', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    const page = await openPage(user, 'Gardener');
    expect(within(page).getByText('Scout')).toBeInTheDocument();
    expect(within(page).getByText('/Users/jaco/bots/gardener')).toBeInTheDocument();
    expect(within(page).getByLabelText('New thread daily at')).toHaveValue('07:00');
    expect(within(page).getByText(/Approves read without asking.*Waits up to 30 minutes/)).toBeInTheDocument();
    await user.click(within(page).getByRole('tab', { name: 'Schedules' }));
    const schedules = within(page).getByRole('list', { name: 'Schedules and wake-ups' });
    expect(await within(schedules).findByText('weekly-prune')).toBeInTheDocument();
    await user.click(within(schedules).getByRole('button', { name: 'Pause weekly-prune' }));
    expect(await within(schedules).findByRole('button', { name: 'Resume weekly-prune' })).toBeInTheDocument();
    await user.click(within(schedules).getByRole('button', { name: 'Remove weekly-prune' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(within(schedules).queryByText('weekly-prune')).not.toBeInTheDocument());
    // Its earlier threads, newest first, each to read without a composer.
    await user.click(within(page).getByRole('tab', { name: 'Threads' }));
    const earlier = within(page).getByRole('region', { name: 'Earlier threads' });
    const rows = within(earlier).getAllByRole('button');
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('Dependency updates'), expect.stringContaining('Pruning stale branches')]);
    await user.click(rows[0]);
    const reader = await screen.findByRole('dialog', { name: 'Dependency updates' });
    expect(within(reader).queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument();
  });

  it('returns to the Bot to ask about scheduling without sending or replacing a draft', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    await user.click(botRow('Gardener'));
    const composer = await screen.findByRole('textbox', { name: 'Message agent' });
    await user.type(composer, 'Every Monday');
    await user.click(await screen.findByRole('button', { name: /^Gardener, .*: about this Bot/ }));
    await user.click(await screen.findByRole('tab', { name: 'Schedules' }));
    await user.click(await screen.findByRole('button', { name: 'Ask Gardener in chat' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Gardener/ })).not.toBeInTheDocument());
    await waitFor(() => expect(composer).toHaveFocus());
    expect(composer).toHaveValue('Every Monday');
  });

  it.each([
    ['phone', 'ask'], ['phone', 'read'], ['pad', 'ask'], ['pad', 'read'],
  ] as const)('reveals the Bot’s thread from a full-size terminal on %s when choosing to %s in Schedules', async (idiom, choice) => {
    setIdiom(idiom);
    const user = userEvent.setup();
    render(<MockApp change={({ actions, model }) => ({
      model,
      actions: { ...actions, scheduleRuns: async () => [
        { id: 'today', state: 'finished', outcome: 'ended', threadId: 'b-gardener-now', at: Date.now() },
      ] },
    })} />);
    await user.click(botRow('Gardener'));
    await user.type(await screen.findByRole('textbox', { name: 'Message agent' }), 'Every Monday');
    act(() => { runCommand('terminal.new'); });
    if (idiom === 'pad') await user.click(await screen.findByRole('button', { name: 'Zoom gardener' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /^Gardener, .*: about this Bot/ }));
    await user.click(await screen.findByRole('tab', { name: 'Schedules' }));
    if (choice === 'ask') await user.click(await screen.findByRole('button', { name: 'Ask Gardener in chat' }));
    else {
      await user.click(await screen.findByRole('button', { name: 'History for weekly-prune' }));
      await user.click(await screen.findByRole('button', { name: /View thread for weekly-prune/ }));
    }
    const composer = await screen.findByRole('textbox', { name: 'Message agent' });
    expect(composer).toHaveValue('Every Monday');
    if (choice === 'ask') await waitFor(() => expect(composer).toHaveFocus());
  });

  it('says when its schedules are paused, and why', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    const page = await openPage(user, 'Sentinel');
    expect(within(page).getByText(/Schedules are paused because a request in its thread has waited/)).toBeInTheDocument();
    await user.click(within(page).getByRole('tab', { name: 'Schedules' }));
    expect(await within(page).findByText('paused by you')).toBeInTheDocument();
  });

  it("lists the threads it started elsewhere by Project and Host, and gives one a Block in its directory's Session", async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    const page = await openPage(user, 'Scout');
    await user.click(within(page).getByRole('tab', { name: 'Threads' }));
    const elsewhere = within(page).getByRole('region', { name: 'Started elsewhere' });
    expect(within(within(elsewhere).getByRole('group', { name: 'weave' })).getByText('Fix the broken docs link')).toBeInTheDocument();
    expect(within(within(elsewhere).getByRole('group', { name: 'build' })).getByText('Check the upload quota')).toBeInTheDocument();
    await user.click(within(elsewhere).getByText('Fix the broken docs link'));
    expect(await screen.findByRole('region', { name: 'Session weave.docs-link' })).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: 'Block, Fix the broken docs link' })).toBeInTheDocument();
  });

  it('picks its avatar: an emoji offered or typed, a colour, and Reset for neither', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    const page = await openPage(user, 'Reader');
    const toggle = within(page).getByRole('button', { name: "Change Reader's avatar" });
    const avatar = () => toggle.querySelector('[data-slot="bot-avatar"]') as HTMLElement;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    const picker = within(page).getByRole('group', { name: "Reader's avatar" });
    expect(within(picker).getByRole('button', { name: 'Reset' })).toBeDisabled();
    await user.click(within(picker).getByRole('radio', { name: '📚' }));
    await waitFor(() => expect(avatar()).toHaveTextContent('📚'));
    expect(within(picker).getByRole('radio', { name: '📚' })).toBeChecked();
    await user.click(within(picker).getByRole('radio', { name: 'Blue' }));
    await waitFor(() => expect(avatar()).toHaveAttribute('data-color', 'blue'));
    expect(avatar()).toHaveTextContent('📚');
    // Any other emoji is typed; a word isn't one.
    const typed = within(picker).getByRole('textbox', { name: 'Another emoji' });
    await user.type(typed, 'book');
    expect(within(picker).getByRole('button', { name: 'Use' })).toBeDisabled();
    await user.clear(typed);
    await user.type(typed, '🪐');
    await user.click(within(picker).getByRole('button', { name: 'Use' }));
    await waitFor(() => expect(avatar()).toHaveTextContent('🪐'));
    expect(typed).toHaveValue('');
    await user.click(within(picker).getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(avatar()).not.toHaveAttribute('data-color'));
    expect(avatar().querySelector('svg')).toBeInTheDocument();
    // The list shows what was picked too.
    await user.click(within(picker).getByRole('radio', { name: '🦊' }));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(botRow('Reader').querySelector('[data-slot="bot-avatar"]')).toHaveTextContent('🦊'));
  });

  it("offers no picker on a Dispatcher that keeps no avatars", async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp change={({ model, actions }) => ({ model: { ...model, canSetBotAvatars: undefined }, actions })} />);
    const page = await openPage(user, 'Reader');
    expect(within(page).queryByRole('button', { name: "Change Reader's avatar" })).not.toBeInTheDocument();
  });

  it('renames it, and removes it, after which its home is an ordinary Session', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    await user.click(botRow('Reader'));
    // Prompted, its home has a Session its Host keeps.
    await user.type(await screen.findByRole('textbox', { name: 'Message agent' }), 'What is new?');
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('button', { name: /^Reader, .*: about this Bot/ }));
    const page = await screen.findByRole('dialog', { name: /Reader/ });
    const name = within(page).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Librarian');
    await user.click(within(page).getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('dialog', { name: /Librarian/ })).toBeInTheDocument();
    await user.click(within(page).getByRole('button', { name: 'Remove' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Librarian/ })).not.toBeInTheDocument());
    expect(within(bots()).queryByRole('button', { name: /Librarian/ })).not.toBeInTheDocument();
    // Its home is no Bot's now: its Session is listed under its Host, and on screen.
    expect(await screen.findByRole('region', { name: 'Session reader' })).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'mac' })).getByRole('button', { name: /reader/ })).toBeInTheDocument();
  });
});

describe('New Bot', () => {
  it('adds a Bot on a connected Host with one of its agents, and opens it; it says why not inline', async () => {
    setIdiom('pad');
    const user = userEvent.setup();
    render(<MockApp />);
    await user.click(within(bots()).getByRole('button', { name: 'New Bot' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Bot' });
    await user.type(within(dialog).getByLabelText('Name'), 'Scout');
    await user.type(within(dialog).getByLabelText('What is this Bot for?'), 'Watch the builds.');
    expect(within(dialog).getByLabelText('Host')).toHaveValue('host-mac');
    expect(within(dialog).getByLabelText('Agent')).toHaveValue('claude');
    await user.click(within(dialog).getByRole('button', { name: 'Add Bot' }));
    expect(await within(dialog).findByText("There's a Bot called Scout already.")).toBeInTheDocument();
    await user.clear(within(dialog).getByLabelText('Name'));
    await user.type(within(dialog).getByLabelText('Name'), 'Watcher');
    await user.click(within(dialog).getByRole('button', { name: 'Add Bot' }));
    expect(await screen.findByRole('region', { name: 'Bot Watcher' })).toBeInTheDocument();
    await act(async () => {});
    expect(botRow('Watcher')).toHaveAttribute('aria-current', 'page');
  });
});
