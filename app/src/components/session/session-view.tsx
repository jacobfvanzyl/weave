// A Session on screen (ADR 0031, WVE-203): its tabs, and in the tab in front its Blocks, docked
// or floating. The Mac and the iPad lay a tab out as the document has it; the iPhone shows one
// Block at a time, a tab's Blocks by name to move between. What changes the layout goes to the
// Host for every device; which tab is in front, focus and zoom are this device's own. What a
// Block shows is the Session's from then on (`sessions/add`): nothing else in its directory is.
//
// A Bot's Session (WVE-178) is skinned apart: no tabs, the Bot's name in their place, and its
// Thread Block locked to the top left of the one tab, showing the Bot's current thread. Terminals
// and other Blocks go beside it, never before it, and no second thread is offered.
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent } from 'react';
import { NativePicker } from '@/components/native-threads';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, Cancel01Icon, Tick02Icon, UnfoldMoreIcon } from '@hugeicons/core-free-icons';
import { type AppController, type BotSummary, type CreatedThread, type LayoutChange, type OpenSession, revealedBlock, revealedTerminal, threadKey } from '@/app/app-controller';
import { InboxContext } from '@/app/inbox-context';
import { useAppWindowViews } from '@/app/app-window-views';
import { BlockCommands } from '@/app/block-commands';
import { useCommand } from '@/app/commands';
import { lastUsedFirst, loadLastChoices, saveLastChoices } from '@/app/last-choices';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { useWorkspace } from '@/app/workspace';
import { BotHeading } from '@/components/bots/bot-heading';
import { DurableThreads } from '@/components/session/durable-threads';
import { WindowPicker } from '@/components/session/window-picker';
import { type BlockContext, blockType } from '@/components/session/blocks';
import { type NewBlockAnchor, NewBlockMenu } from '@/components/session/new-block-menu';
import { NameInput } from '@/components/session/name-input';
import { SessionTools, tabIndexFor, useNumberedTabs } from '@/components/session/session-tools';
import { type BlockActions, BlockRail, TabBlocks } from '@/components/session/tab-blocks';
import { useScreenViews, useVisibleScreens } from '@/components/session/visible-screens';
import { useTabDrag } from '@/components/session/use-tab-drag';
import { ThreadHeader } from '@/components/thread-view';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { ScreenWindow, SessionBlock, SessionTab } from '@/host/protocol';
import { cn } from '@/lib/utils';
import { APP_BLOCK, nativeBlock, nativeOf, REMOTE_THREAD_BLOCK, appBlock, blockOfTerminal, blockOfThread, desktopBlock, place, remoteBlockOfThread, remoteThreadBlock, screenBlock, screenOf, screenSource, terminalBlock, terminalOf, threadBlock, threadOf, threadReference } from '@/session/blocks';
import { botAllows, botLayout, lockedBlock } from '@/session/bots';
import {
  FLOATING_FRAME,
  type Side,
  type Target,
  balanceTab,
  blockBeside,
  findBlock,
  frameBlock,
  layoutBlocks,
  minimizeBlock,
  moveTab,
  newTab,
  placeBlock,
  prune,
  removeBlock,
  removeTab,
  renameTab,
  resizeSplit,
  roomierSide,
  setBlockProps,
  tabBlocks,
} from '@/session/layout';
import { directoryName, threadDirectories } from '@/session/sessions';
import { blockOnPhone, blocksShown, focusBlock, focusedBlock, showTab, tabInFront, toggleZoom, trimView, useSessionView, zoomedIn } from '@/session/view';
import { terminalBusy, terminalsInOrder } from '@/terminal/terminals';

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A swipe sideways, for the iPhone's row of Blocks. */
function useSwipe(onSwipe: (by: number) => void) {
  const start = useRef<{ x: number; y: number }>(undefined);
  return {
    onTouchStart(event: TouchEvent) {
      const touch = event.touches[0];
      start.current = touch ? { x: touch.clientX, y: touch.clientY } : undefined;
    },
    onTouchEnd(event: TouchEvent) {
      const from = start.current;
      const touch = event.changedTouches[0];
      start.current = undefined;
      if (!from || !touch || Math.abs(touch.clientY - from.y) > 40) return;
      if (touch.clientX - from.x > 60) onSwipe(-1);
      else if (from.x - touch.clientX > 60) onSwipe(1);
    },
  };
}

export type SessionViewProps = {
  controller: AppController;
  session: OpenSession;
  /** The Session's threads, by key: those started or shown in a Block of it, and those they started. */
  members: readonly string[];
  /** Before the tabs: what shows the sidebar, or the iPhone's way back to the list. */
  leading?: ReactNode;
  /** The iPhone: one Block at a time. */
  phone?: boolean;
  /** A thread to show, by key, as one just started or one a link named; `onRevealed` once it is. */
  reveal?: string;
  onRevealed?(): void;
  /** Shows a thread that may be in another Session. */
  onOpenThread(key: string): void;
  /** A thread was started from here in another directory: its own Session's, which it starts. */
  onCreated?(thread: CreatedThread): void;
  onBack?(): void;
  /** The Bot whose Session this is (WVE-178): one tab, its Thread Block locked to the top left. */
  bot?: BotSummary;
  /** Shows the Bot's page, from its name atop the Session. */
  onOpenBot?(): void;
  /** The Session ended, with its last Block (WVE-228). */
  onEnded?(): void;
  /** The tab in front, by id, whenever it's another (WVE-231). */
  onFrontTab?(tab: string): void;
};

export function SessionView({ controller, session, members, leading, phone = false, reveal, onRevealed, onOpenThread, onCreated, onBack, bot, onOpenBot, onEnded, onFrontTab }: SessionViewProps) {
  const { model, actions } = controller;
  const { layout } = session;
  const [view, changeView] = useSessionView(session.key);
  const host = model.hosts.find(({ id }) => id === session.hostId);
  const canTerminals = Boolean(host?.canTerminals);
  const canScreens = Boolean(host?.canScreens && !host.screenIssue && actions.listScreens && actions.attachScreen);
  const canDesktop = Boolean(canScreens && host?.canScreenDesktop);
  const canKeep = Boolean(canScreens && host?.canAppWindows && host.canScreenDisplays && actions.keepWindow);
  const [windowTarget, setWindowTarget] = useState<Target>();
  const [appTarget, setAppTarget] = useState<{ at: Target } | { replace: SessionBlock }>();
  const screenViews = useScreenViews(session.hostId, layout);
  const localViews = useAppWindowViews(model, session);
  const workspace = useWorkspace();
  const apps = workspace.apps ?? localViews;
  const isViewing = (block: SessionBlock) => block.type === APP_BLOCK
    ? apps.get(session, block)?.kind === 'viewing' : screenViews.isViewing(block);
  const viewing = (block: SessionBlock, enabled: boolean) => {
    if (block.type === APP_BLOCK) apps.set(session, block, enabled ? { kind: 'viewing' } : undefined);
    else screenViews.viewing(block, enabled);
  };
  // A Bot's Session shows its first tab, and never writes another.
  const tab = bot ? layout.tabs[0] : tabInFront(layout, view);
  useEffect(() => {
    onFrontTab?.(tab.id);
  }, [tab.id]);
  // Its Thread Block, which stays at the top left.
  const locked = bot ? lockedBlock(layout) : undefined;
  const isLocked = (block: SessionBlock) => block.id === locked?.id;
  const zoomed = phone ? undefined : zoomedIn(tab, view);
  const focused = phone ? blockOnPhone(tab, view) : focusedBlock(tab, view);
  const update = (change: LayoutChange) => actions.updateLayout?.(session.key, change);
  const focus = (id: string) => changeView((current) => focusBlock(current, layout, id));
  const { target: inboxTarget } = useContext(InboxContext);
  const sequence = useRef(0);
  const [request, setRequest] = useState<{ block: string; number: number }>();
  // Selecting a Block by pointer or Tab leaves the chosen control alone. A
  // navigation command must also take Return away from the previous thread,
  // including when the destination is a screen or a thread still loading.
  const jump = (id: string) => {
    const active = document.activeElement;
    const from = active?.closest<HTMLElement>('[data-block-id]')?.dataset.blockId;
    if (from && from !== id && active instanceof HTMLElement) {
      const to = document.querySelector<HTMLElement>(`[data-session="${CSS.escape(session.key)}"] [data-block-id="${CSS.escape(id)}"]`);
      if (to) to.focus({ preventScroll: true });
      else active.blur();
    }
    const target = findBlock(layout, id)?.block;
    // An inbox jump gives focus to the request card itself, never the composer.
    const thread = target && threadReference(target, session.hostId);
    setRequest(thread && threadKey(thread.hostId, thread.threadId) !== inboxTarget?.key && !softKeyboard()
      ? { block: id, number: ++sequence.current } : undefined);
    focus(id);
  };
  useEffect(() => {
    if (request && request.block !== focused?.id) setRequest(undefined);
  }, [request, focused?.id]);

  // A Bot's Thread Block shows its current thread: when the Bot starts a new one, or another
  // device's write left something else at the top left, the layout is made so again, with the
  // thread the Session's first. A Block that leaves this way leaves its thread running.
  const botThread = bot?.thread;
  const lockedShows = locked ? threadOf(locked) : undefined;
  useEffect(() => {
    if (!botThread || lockedShows === botThread) return;
    actions.addToSession?.(session.key, { threads: [botThread], terminals: [] });
    update((current) => botLayout(current, botThread));
  }, [botThread, lockedShows, layout]);
  // Opening the Bot is opening its thread: its Block has the keyboard, and the thread is read.
  useEffect(() => {
    if (locked && lockedShows === botThread) focus(locked.id);
  }, [locked?.id, lockedShows === botThread]);

  // A Block placed here takes the keyboard once the layout has it.
  const [pending, setPending] = useState<{ block?: string; thread?: string }>();
  useEffect(() => {
    if (!pending) return;
    const id = pending.block && findBlock(layout, pending.block) ? pending.block : pending.thread ? blockOfThread(layout, pending.thread)?.id : undefined;
    if (!id) return;
    jump(id);
    setPending(undefined);
  }, [pending, layout]);

  // The threads on screen are the ones followed: each Block that shows, or on the iPhone the one
  // Block.
  const shown = phone ? (focused ? [focused] : []) : blocksShown(tab, view);
  const keyOf = (block: SessionBlock | undefined) => {
    const ref = block && threadReference(block, session.hostId);
    return ref ? threadKey(ref.hostId, ref.threadId) : undefined;
  };
  const shownKeys = shown.flatMap((block) => keyOf(block) ?? []);
  const frontKey = keyOf(focused);
  const remoteViews = shown.filter((block) => block.type === REMOTE_THREAD_BLOCK).flatMap((block) => keyOf(block) ?? []);
  const { pins, togglePin } = workspace;
  const threadPin = frontKey ? `thread:${frontKey}` : undefined;
  useCommand('thread.pin', () => threadPin && togglePin(threadPin), !bot && !!threadPin && !pins.has(threadPin));
  useCommand('thread.unpin', () => threadPin && togglePin(threadPin), !bot && !!threadPin && pins.has(threadPin));
  useEffect(() => {
    if (remoteViews.length) actions.showThreads?.(shownKeys, frontKey, remoteViews);
    else actions.showThreads?.(shownKeys, frontKey);
  }, [shownKeys.join('\n'), frontKey, remoteViews.join('\n')]);
  useEffect(() => () => actions.showThreads?.([], undefined), []);

  // What the layout no longer has leaves this device's view of it.
  useEffect(() => {
    changeView((current) => {
      const trimmed = trimView(current, layout);
      return JSON.stringify(trimmed) === JSON.stringify(current) ? current : trimmed;
    });
  }, [layout]);

  // The Session's own are those its Host lists; a Host from before it kept them counts everything
  // in the directory. What else is in the directory is elsewhere, until a Block brings it in.
  const own = session.own;
  const threads = useMemo(() => model.threads.filter(({ key }) => members.includes(key)), [model.threads, members]);
  const hidden = threads.filter(({ threadId }) => !blockOfThread(layout, threadId));
  const unplaced = terminalsInOrder(session.terminals ?? []).filter(({ id }) => !blockOfTerminal(layout, id));
  const hiddenTerminals = unplaced.filter(({ id }) => !own || own.terminals.includes(id));
  const notShown = (bot ? 0 : hidden.filter(({ state }) => state !== 'closed').length) + hiddenTerminals.length;
  const elsewhere = useMemo(() => {
    if (!own) return { threads: [], terminals: [] };
    const directories = threadDirectories(model.threads, model.known ?? []);
    return {
      threads: model.threads.filter((thread) => thread.hostId === session.hostId && thread.state !== 'closed' && !members.includes(thread.key)
        && directories.get(thread.key) === session.directory && !blockOfThread(layout, thread.threadId)),
      terminals: unplaced.filter(({ id }) => !own.terminals.includes(id)),
    };
  }, [model.threads, model.known, members, own, layout, session.terminals]);

  // A local Block belongs to this Session. Its Host is told of any it doesn't list yet, as one
  // just started here, or one brought in from elsewhere in the directory.
  const strangers = useMemo(() => {
    if (!own) return { threads: [], terminals: [] };
    const blocks = layoutBlocks(layout);
    return {
      threads: blocks.flatMap((block) => threadOf(block) ?? []).filter((id) => !own.threads.includes(id)),
      terminals: blocks.flatMap((block) => terminalOf(block) ?? []).filter((id) => !own.terminals.includes(id) && session.terminals?.some((terminal) => terminal.id === id)),
    };
  }, [layout, own, session.terminals]);
  useEffect(() => {
    if (strangers.threads.length + strangers.terminals.length > 0) actions.addToSession?.(session.key, strangers);
  }, [session.key, strangers.threads.join('\n'), strangers.terminals.join('\n')]);

  // A Session ends with its last Block (WVE-228), where its Host ends Sessions and it holds
  // nothing a Block doesn't show: what's not shown keeps it, to be shown or ended by hand. Not a
  // Bot's, and not one with no Block yet, as one being started. Only the device that took the
  // last Block out ends it.
  const canEnd = !bot && Boolean(actions.endSession) && host?.status === 'connected' && Boolean(host.canEndSessions)
    && Boolean(model.known?.some((known) => known.hostId === session.hostId && known.directory === session.directory));
  /** Whether the layout without `blocks` leaves the Session nothing, so that it ends. */
  const last = (blocks: SessionBlock[]) => {
    const all = layoutBlocks(layout);
    return canEnd && notShown === 0 && all.length > 0 && all.every(({ id }) => blocks.some((block) => block.id === id));
  };
  /** Ends the Session, once what its last Blocks showed has closed: its Host refuses while any of it is busy. */
  const endSession = async (closing: Promise<unknown>[] = []) => {
    await Promise.allSettled(closing);
    try {
      await actions.endSession?.(session.key);
      onEnded?.();
    } catch (cause) {
      setError(describe(cause));
    }
  };

  // A layout can arrive before its terminals. Only a fresh check can turn
  // this device's missing entries into a shared removal, even after a retry.
  const [terminalCheck, checkTerminals] = useState(0);
  const liveTerminals = session.terminals?.map(({ id }) => id).join('\n');
  useEffect(() => {
    if (!session.terminals || host?.status !== 'connected') return;
    const live = new Set(session.terminals.map(({ id }) => id));
    const missing = new Map<string, string>();
    for (const block of layoutBlocks(layout)) {
      const id = terminalOf(block);
      if (id && !live.has(id)) missing.set(block.id, id);
    }
    if (!missing.size) return;
    let current = true;
    void actions.confirmTerminalExits(session.key, [...missing.values()]).then((confirmed) => {
      if (!current || !confirmed.length) return;
      const ended = new Set(confirmed);
      const gone = (block: SessionBlock) => {
        const id = missing.get(block.id);
        return id !== undefined && ended.has(id) && terminalOf(block) === id;
      };
      // A save can be replayed over another device's newer split. Keep
      // every addition and any replacement with a different terminal.
      const ends = last(layoutBlocks(layout).filter(gone));
      update((latest) => prune(latest, (block) => !gone(block)));
      if (ends) void endSession();
    });
    return () => { current = false; };
  }, [session.key, host?.status, liveTerminals, layout, notShown, terminalCheck]);

  const remove = (block: SessionBlock) => {
    const ends = last([block]);
    if (isViewing(block)) viewing(block, false);
    update((current) => removeBlock(current, block.id));
    if (ends) void endSession();
  };

  const context = (block: SessionBlock): BlockContext => ({
    controller,
    session,
    focused: block.id === focused?.id,
    focusRequest: request?.block === block.id ? request.number : undefined,
    onOpenThread,
    onRemove: () => remove(block),
    onCloseRemote: (key, name, durable) => setConfirm({
      title: durable ? 'Close Durable thread permanently?' : 'Close thread on ' + name + '?',
      description: durable
        ? 'This stops the thread for everyone. It cannot be reopened. To keep it running, close only the Block.'
        : 'This ends its turn for everyone viewing the thread. To keep it running, close only the Block.',
      action: 'Close thread',
      run: () => {
        void Promise.resolve(actions.closeThread(key, { fromView: true })).then(() => remove(block)).catch((cause: unknown) => setError(describe(cause)));
      },
    }),
    onCheckTerminals: () => checkTerminals((value) => value + 1),
    appView: block.type === APP_BLOCK ? apps.get(session, block) : undefined,
    onChooseApp: canKeep ? () => setAppTarget({ replace: block }) : undefined,
    viewing: isViewing(block),
    onViewing: (enabled) => viewing(block, enabled),
    onProps: (props) => {
      viewing({ ...block, props }, true);
      update((current) => setBlockProps(current, block.id, props));
    },
    ...(phone ? { onSwipeBack: onBack } : {}),
  });
  const title = (block: SessionBlock) => blockType(block.type).title(block, { controller, session });
  const icon = (block: SessionBlock) => blockType(block.type).icon;
  const mark = (block: SessionBlock) => blockType(block.type).mark?.(block, { controller, session }) ?? null;
  // The Bot's thread isn't deleted from its Block: it's the Bot's.
  const menu = (block: SessionBlock) => {
    const items = (blockType(block.type).actions?.(block, context(block)) ?? []).filter((item) => !(isLocked(block) && item.destructive));
    const key = keyOf(block);
    if (block.type === APP_BLOCK) {
      const item = workspace.work.find((item) => item.kind === 'App' && item.hostId === session.hostId
        && item.key === block.id && item.binding === screenOf(block)?.binding);
      if (item) items.unshift({ title: pins.has(item.id) ? 'Unpin from Home' : 'Pin to Home', run: () => togglePin(item.id) });
    }
    if (!bot && key) {
      const pin = `thread:${key}`;
      items.unshift({ title: pins.has(pin) ? 'Unpin from Home' : 'Pin to Home', run: () => togglePin(pin) });
    }
    return items;
  };
  const rename = (block: SessionBlock) => blockType(block.type).rename?.(block, { controller, session });
  const { body, portals } = useVisibleScreens(shown, (block) => {
    const { Body } = blockType(block.type);
    return <Body block={block} context={context(block)} />;
  }, focused?.id, focus);

  /**
   * Where something new goes without saying: docked beside the Block with the keyboard, to its
   * right while that's wider than tall, else below it; beside the tab's largest when the one with
   * the keyboard floats.
   */
  const here = (): Target => {
    if (!focused || !findBlock(layout, focused.id)?.path) return { tab: tab.id };
    const rect = document.querySelector(`[data-session="${CSS.escape(session.key)}"] [data-slot="session-tab"]`)?.getBoundingClientRect();
    return { beside: focused.id, side: roomierSide(tab, focused.id, rect && rect.height > 0 && rect.width > 0 ? rect.width / rect.height : undefined) };
  };

  /** Over the Block with the keyboard, or the tab: where New Block opens from a key, the menu bar or the palette. */
  const overFocused = (): NewBlockAnchor => ({
    over: () => {
      const view = document.querySelector(`[data-session="${CSS.escape(session.key)}"]`);
      const block = focused ? view?.querySelector(`[data-block-id="${CSS.escape(focused.id)}"]`) : undefined;
      return (block ?? view?.querySelector('[data-slot="session-tab"]') ?? view ?? document.body).getBoundingClientRect();
    },
  });
  /** The tab bar's New tab button, where New Block opens for a new tab. */
  const tabButton = (): NewBlockAnchor => {
    const button = document.querySelector(`[data-session="${CSS.escape(session.key)}"] [aria-label="New tab"]`);
    return button ? { element: button } : overFocused();
  };

  const sessionName = directoryName(session.directory);
  const appOwner = bot?.name ?? model.known?.find(({ hostId, directory }) =>
    hostId === session.hostId && directory === session.directory)?.git?.branch ?? sessionName;
  const [error, setError] = useState<string>();
  // New Block, open: where what's picked goes, and where the menu opens.
  const [nativeTarget, setNativeTarget] = useState<Target>();
  const [durableTarget, setDurableTarget] = useState<Target>();
  const [adding, setAdding] = useState<{ target: Target; anchor?: NewBlockAnchor }>();
  // Only build this list while the menu is open. A remote view is never a Session member.
  const remote = useMemo(() => {
    if (!adding || bot) return [];
    const visible = new Set(layoutBlocks(layout).flatMap((block) => keyOf(block) ?? []));
    const owners = new Map(model.hosts.filter((host) => host.status === 'connected' && host.canViewThreads)
      .map((host) => [host.id, host.name]));
    return model.threads.flatMap((thread) => {
      if (thread.hostId === session.hostId || thread.state === 'closed' || visible.has(thread.key)) return [];
      const name = owners.get(thread.hostId);
      return name ? [{ thread, host: name }] : [];
    });
  }, [adding, bot, layout, model.hosts, model.threads, session.hostId]);
  // The tab being renamed in place, by id.
  const [renaming, setRenaming] = useState<string>();
  const [confirm, setConfirm] = useState<{ title: string; description: string; action: string; run(): void }>();

  /** Gives a Block the layout has the keyboard, bringing it back first if it was put away. */
  const bring = (block: SessionBlock) => {
    if (!phone && findBlock(layout, block.id)?.minimized) {
      update((current) => minimizeBlock(current, block.id, false));
      setPending({ block: block.id });
    } else {
      jump(block.id);
    }
  };
  const showThread = (threadId: string, target: Target = here()) => {
    const existing = blockOfThread(layout, threadId);
    if (existing) {
      bring(existing);
      return;
    }
    const block = threadBlock(threadId);
    update((current) => blockOfThread(current, threadId) ? current : place(current, block, target));
    setPending({ block: block.id, thread: threadId });
  };
  const showTerminal = (terminalId: string, target: Target = here()) => {
    const existing = blockOfTerminal(layout, terminalId);
    if (existing) {
      bring(existing);
      return;
    }
    const block = terminalBlock(terminalId);
    update((current) => blockOfTerminal(current, terminalId) ? current : place(current, block, target));
    setPending({ block: block.id });
  };
  /** Picking a window or desktop explicitly starts this view only. */
  const showScreen = (block: SessionBlock, target: Target = here()) => {
    viewing(block, true);
    update((current) => place(current, block, target));
    setPending({ block: block.id });
  };
  const keep = async (window: ScreenWindow, reconnect?: SessionBlock) => {
    if (!appTarget || !actions.keepWindow || window.binding) return;
    setAppTarget(undefined);
    const replace = 'replace' in appTarget ? appTarget.replace : reconnect;
    const block = appBlock(window, replace?.id);
    const change: LayoutChange = (current) => {
      if (!replace) return 'at' in appTarget ? place(current, block, appTarget.at) : current;
      const previous = findBlock(current, block.id)?.block;
      // A conflicting edit on another device must never release a new assignment.
      if (!previous || screenSource(session.hostId, previous) !== screenSource(session.hostId, replace)) return current;
      const replaced = setBlockProps(current, block.id, block.props);
      return minimizeBlock(replaced, block.id, false);
    };
    const choosing = { kind: 'keeping' } as const;
    apps.set(session, block, choosing);
    setPending({ block: block.id });
    try {
      await actions.keepWindow(session.key, block, change);
      apps.set(session, block, { kind: 'viewing' }, choosing);
    } catch (cause) {
      apps.set(session, block, { kind: 'failed', message: describe(cause) }, choosing);
    }
  };
  const startTerminal = async (target: Target = here()) => {
    setError(undefined);
    try {
      showTerminal(await actions.newTerminal(), target);
    } catch (cause) {
      setError(describe(cause));
    }
  };
  const created = (thread: CreatedThread, target?: Target) => {
    if (thread.sessionKey !== session.key) {
      onCreated?.(thread);
      return;
    }
    showThread(thread.key.slice(thread.key.indexOf('/') + 1), target);
  };

  /** A thread of `agentId` here, in the Session's directory, shown in a Block at `target`: New Block's one step. */
  const startThreadWith = async (agentId: string, target: Target = here()) => {
    setError(undefined);
    try {
      const thread = await actions.createThread({ hostId: session.hostId, cwd: session.directory, agentId });
      saveLastChoices({ agentId });
      if (thread) created(thread, target);
    } catch (cause) {
      setError(describe(cause));
    }
  };

  // What to show: a thread, as one a link named or one just started from the sidebar, or the
  // terminal the Session was started with.
  useEffect(() => {
    if (!reveal) return;
    const blockId = revealedBlock(reveal);
    if (blockId) {
      const saved = findBlock(layout, blockId);
      if (saved) bring(saved.block);
      else setError('This Block is no longer in the Session.');
      onRevealed?.();
      return;
    }
    const terminalId = revealedTerminal(reveal);
    if (terminalId) {
      showTerminal(terminalId);
      onRevealed?.();
      return;
    }
    const threadId = reveal.startsWith(`${session.hostId}/`) ? reveal.slice(reveal.indexOf('/') + 1) : undefined;
    // A Bot's Session gives no second thread a Block.
    if (threadId && bot) {
      const existing = blockOfThread(layout, threadId);
      if (existing) bring(existing);
    } else if (threadId) {
      showThread(threadId);
    }
    onRevealed?.();
  }, [reveal]);

  /** What closing a Block ends, and whether that cuts something off. */
  const ending = (block: SessionBlock) => {
    const threadId = threadOf(block);
    const terminalId = terminalOf(block);
    const thread = threadId ? model.threads.find(({ key }) => key === threadKey(session.hostId, threadId)) : undefined;
    const terminal = terminalId ? session.terminals?.find(({ id }) => id === terminalId) : undefined;
    return {
      thread: thread && thread.state !== 'closed' ? thread : undefined,
      terminal,
      busy: (thread && thread.state !== 'closed' && (thread.activity === 'running' || thread.activity === 'waiting')) || (terminal ? terminalBusy(terminal) : false),
    };
  };
  /** Closes what the Blocks show: a thread closes and can be opened again, a terminal ends. */
  const end = (blocks: SessionBlock[]): Promise<unknown>[] => {
    setError(undefined);
    const closing: Promise<unknown>[] = [];
    for (const block of blocks) {
      const { thread, terminal } = ending(block);
      if (thread) closing.push(Promise.resolve(actions.closeThread(thread.key)).catch((cause: unknown) => setError(describe(cause))));
      if (terminal) closing.push(actions.closeTerminal(terminal.id).catch((cause: unknown) => setError(describe(cause))));
    }
    return closing;
  };
  const closeBlock = (block: SessionBlock) => {
    if (isLocked(block)) return;
    const ends = last([block]);
    const run = () => {
      const closing = end([block]);
      update((current) => removeBlock(current, block.id));
      if (ends) void endSession(closing);
    };
    const { thread, terminal, busy } = ending(block);
    // The last Block takes the Session with it without asking, unless that cuts something off.
    if (!busy) {
      run();
      return;
    }
    const too = ends ? ` It's the last Block in ${sessionName}, so the Session ends too.` : '';
    setConfirm(thread
      ? {
          title: `Close ${title(block)}?`,
          description: `${thread.activity === 'running'
            ? 'Its turn is still running, and closing the thread ends it. The thread stays in the list of closed threads, and opens again from there.'
            : 'It is waiting on you, and closing the thread ends its turn. The thread stays in the list of closed threads, and opens again from there.'}${too}`,
          action: 'Close thread',
          run,
        }
      : {
          title: `End ${title(block)}?`,
          description: `${terminal?.command?.command || 'A command'} is still running in it, and ending the terminal stops it. A terminal that ends is gone.${too}`,
          action: 'End terminal',
          run,
        });
  };
  const closeTab = (closing: SessionTab) => {
    const blocks = tabBlocks(closing);
    // The Session's last Blocks, or its only tab with none and nothing else in the Session: it ends too.
    const ends = blocks.length > 0 ? last(blocks) : canEnd && notShown === 0 && layout.tabs.length === 1;
    const run = () => {
      const closed = end(blocks);
      update((current) => removeTab(current, closing.id));
      if (ends) void endSession(closed);
    };
    // An empty tab has nothing to lose.
    if (blocks.length === 0) {
      run();
      return;
    }
    const ended = blocks.map(ending);
    const count = { threads: ended.filter(({ thread }) => thread).length, terminals: ended.filter(({ terminal }) => terminal).length };
    const apps = blocks.filter((block) => block.type === APP_BLOCK).length;
    const parts = [
      ...(apps ? [`returns ${apps === 1 ? 'its window' : `its ${apps} windows`} to the Mac`] : []),
      ...(count.threads ? [`closes ${count.threads === 1 ? 'its thread' : `its ${count.threads} threads`}`] : []),
      ...(count.terminals ? [`ends ${count.terminals === 1 ? 'its terminal' : `its ${count.terminals} terminals`}`] : []),
    ];
    setConfirm({
      title: `Close ${tabName(closing)}?`,
      description: parts.length > 0
        ? `Closing the tab ${parts.join(' and ')}${ended.some(({ busy }) => busy) ? ', and something in it is still running' : ''}.${count.threads ? ' Threads can be reopened.' : ''}${count.terminals ? ' Terminals that end are gone.' : ''}${ends ? ` It's the last tab in ${sessionName}, so the Session ends too.` : ''}`
        : `Closing the tab takes its ${blocks.length === 1 ? 'Block' : `${blocks.length} Blocks`} out of the layout, on every device${ends ? `, and ends the Session ${sessionName}` : ''}.`,
      action: 'Close tab',
      run,
    });
  };

  const firstBlock = (listed: SessionTab) => (listed.id === tab.id ? focused : undefined) ?? tabBlocks(listed)[0];
  const tabName = (named: SessionTab) => {
    if (named.title) return named.title;
    const first = firstBlock(named);
    return first ? title(first) : 'Empty tab';
  };
  const stepTab = (by: number) => {
    const at = layout.tabs.findIndex(({ id }) => id === tab.id);
    const next = layout.tabs[(at + by + layout.tabs.length) % layout.tabs.length];
    if (next) changeView((current) => showTab(current, next.id));
  };
  /** The tab in front, one place along among the tabs (WVE-232). */
  const tabAt = layout.tabs.findIndex(({ id }) => id === tab.id);
  /**
   * Puts the tab `id` at `index` among the others. The tab in front stays in front: a device that
   * hasn't picked one shows the first, which would otherwise be another now.
   */
  const reorderTab = (id: string, index: (tabs: SessionTab[]) => number) => {
    changeView((current) => showTab(current, tab.id));
    update((current) => current.tabs.some((candidate) => candidate.id === id) ? moveTab(current, id, index(current.tabs)) : current);
  };
  const shiftTab = (by: number) => reorderTab(tab.id, (tabs) => tabs.findIndex(({ id }) => id === tab.id) + by);
  const tabDrag = useTabDrag(layout.tabs.map(({ id }) => id), (id, index) => reorderTab(id, () => index), !bot && !phone);
  useNumberedTabs(bot ? [] : layout.tabs, (id) => changeView((current) => showTab(current, id)));
  useEffect(() => {
    if (tabDrag.dragging) return;
    tabDrag.rail.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tab.id, tabAt, tabDrag.dragging]);

  // A new tab is made by its first Block (WVE-228): New Block, aimed at one, and nothing if it's
  // put away. From a tab with nothing in it, that tab is the one to fill.
  const openTab = (anchor = tabButton()) => setAdding({ target: tabBlocks(tab).length === 0 ? { tab: tab.id } : { newTab: newTab(), after: tab.id }, anchor });
  const toggleFloat = (block: SessionBlock) => {
    const found = findBlock(layout, block.id);
    if (!found || isLocked(block)) return;
    update((current) => found.path
      ? placeBlock(current, block, { floating: found.tab.id, frame: FLOATING_FRAME })
      : place(current, block, { tab: found.tab.id }));
    setPending({ block: block.id });
  };
  const toNewTab = (block: SessionBlock) => {
    if (bot) return;
    const made = newTab();
    update((current) => placeBlock(current, block, { newTab: made, after: findBlock(current, block.id)?.tab.id }));
    setPending({ block: block.id });
  };
  const minimize = (block: SessionBlock, minimized: boolean) => {
    if (minimized && zoomed?.id === block.id) changeView((current) => toggleZoom(current, layout, block.id));
    update((current) => minimizeBlock(current, block.id, minimized));
    if (!minimized) setPending({ block: block.id });
  };
  const focusBeside = (side: Side) => {
    const beside = focused ? blockBeside(tab, focused.id, side) : undefined;
    if (beside) jump(beside.id);
  };
  /** The next of the Blocks the tab shows, or on the iPhone of all it has. */
  const stepBlock = (by: number) => {
    if (!focused) return;
    const among = phone ? tabBlocks(tab) : shown;
    const at = among.findIndex(({ id }) => id === focused.id);
    const next = among[(at + by + among.length) % among.length];
    if (next && next.id !== focused.id) jump(next.id);
  };

  const blockActions: BlockActions = {
    focus,
    close: closeBlock,
    zoom: (id) => changeView((current) => toggleZoom(current, layout, id)),
    split: (id, side, anchor) => setAdding({ target: { beside: id, side }, anchor: anchor ? { element: anchor } : overFocused() }),
    float: toggleFloat,
    minimize,
    move: (block, target) => {
      if (locked && !botAllows(layout, locked.id, block, target)) return;
      update((current) => locked && !botAllows(current, locked.id, block, target) ? current : placeBlock(current, block, target));
      setPending({ block: block.id });
    },
    resize: (path, sizes) => update((current) => resizeSplit(current, tab.id, path, sizes)),
    frame: (id, frame) => update((current) => frameBlock(current, id, frame)),
  };

  const found = focused ? findBlock(layout, focused.id) : undefined;
  const docked = Boolean(found?.path);
  const pinned = Boolean(focused && isLocked(focused));
  // With the agent this device used last, without asking: New Block asks which (WVE-229).
  useCommand('thread.new', () => {
    if (model.native) { setNativeTarget(here()); return; }
    const agent = lastUsedFirst(model.agents[session.hostId] ?? [], loadLastChoices().agentId)[0];
    if (agent) void startThreadWith(agent.id);
  }, !bot && (Boolean(model.native) || (model.agents[session.hostId]?.length ?? 0) > 0));
  useCommand('screen.desktop', () => {
    // The command opens the Session's existing desktop if possible. New Block still
    // places an additional view where the person asked for one.
    const existing = layoutBlocks(layout).find((block) => screenOf(block)?.desktop);
    if (!existing) return showScreen(desktopBlock());
    viewing(existing, true);
    bring(existing);
  }, canDesktop);
  useCommand('app.window', () => setAppTarget({ at: here() }), canKeep);
  useCommand('screen.window', () => setWindowTarget(here()), canScreens);
  useCommand('terminal.new', () => void startTerminal(), canTerminals);
  useCommand('block.add', () => setAdding({ target: here(), anchor: overFocused() }));
  useCommand('tab.new', () => openTab(), !bot);
  useCommand('tab.rename', () => setRenaming(tab.id), !bot);
  useCommand('tab.balance', () => update((current) => balanceTab(current, tab.id)), !phone && !!tab.root && tab.root.kind !== 'block');
  useCommand('tab.close', () => closeTab(tab), !bot);
  useCommand('tab.moveLeft', () => shiftTab(-1), !bot && tabAt > 0);
  useCommand('tab.moveRight', () => shiftTab(1), !bot && tabAt >= 0 && tabAt < layout.tabs.length - 1);
  useCommand('tab.next', () => stepTab(1), !bot && layout.tabs.length > 1);
  useCommand('tab.previous', () => stepTab(-1), !bot && layout.tabs.length > 1);
  useCommand('block.splitRight', () => { if (focused) setAdding({ target: { beside: focused.id, side: 'right' }, anchor: overFocused() }); }, docked && !phone);
  useCommand('block.splitDown', () => { if (focused) setAdding({ target: { beside: focused.id, side: 'down' }, anchor: overFocused() }); }, docked && !phone);
  useCommand('block.zoom', () => { if (focused) blockActions.zoom(focused.id); }, Boolean(focused) && !phone);
  useCommand('block.float', () => { if (focused) toggleFloat(focused); }, Boolean(focused) && !phone && !pinned);
  useCommand('block.minimize', () => { if (focused) minimize(focused, true); }, Boolean(found?.frame) && !phone && !pinned);
  useCommand('block.toNewTab', () => { if (focused) toNewTab(focused); }, Boolean(focused) && !bot && tabBlocks(tab).length > 1);
  useCommand('block.close', () => { if (focused) closeBlock(focused); }, Boolean(focused) && !pinned);
  useCommand('block.focusLeft', () => focusBeside('left'), docked && !phone);
  useCommand('block.focusRight', () => focusBeside('right'), docked && !phone);
  useCommand('block.focusUp', () => focusBeside('up'), docked && !phone);
  useCommand('block.focusDown', () => focusBeside('down'), docked && !phone);
  useCommand('block.next', () => stepBlock(1), Boolean(focused));
  useCommand('block.previous', () => stepBlock(-1), Boolean(focused));
  // New Block shows as a button only here, in an empty tab: elsewhere a Block's split icons,
  // the keys, the menu bar and the palette open it.
  const empty = (
    <div data-slot='empty-tab' className='flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center'>
      <p className='font-heading text-sm font-medium'>Nothing in this tab</p>
      <p className='max-w-xs text-xs text-muted-foreground'>
        {canTerminals ? 'Start a thread or open a terminal.' : 'Start a thread.'}
        {canKeep && <> Choose <strong>App window</strong> to keep a Mac window here across Session switches.</>}
        {notShown > 0 && <> Find {notShown} more {notShown === 1 ? 'item' : 'items'} under <strong>From this directory</strong>.</>}
      </p>
      <Button aria-label='New Block' onClick={(event) => setAdding({ target: here(), anchor: { element: event.currentTarget } })}>
        <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
        New Block
      </Button>
    </div>
  );

  // The tabs, as pills in a pill: each with the mark of what it shows first and its name, which is
  // typed in place to rename it, and its own close. A + after them opens a new tab, and takes a
  // Block dragged onto it into one. The pill is only as wide as its tabs, scrolling when they
  // don't fit, so the rest of the rail stays empty, where on the Mac it drags the window.
  /** The mark of what a tab shows first: the Block in front, in the tab on screen. */
  const tabMark = (first: SessionBlock | undefined) => {
    const glyph = first && icon(first);
    return glyph && (
      <span aria-hidden='true' className='grid size-5 shrink-0 place-items-center rounded-md border border-foreground/10 bg-background text-foreground/80'>
        <HugeiconsIcon icon={glyph} strokeWidth={2} className='size-3' />
      </span>
    );
  };
  const inTab = tabBlocks(tab).length;
  // With nothing else to select, the rail itself frames the tab.
  const selectedTab = layout.tabs.length > 1 ? 'border-foreground/10 bg-muted text-foreground' : 'border-transparent text-foreground';
  // When the Block rail below already names the focused thread, identify the tab by
  // the Session instead. The picker still lists each tab's contents by name.
  const phoneTitle = !tab.title && inTab > 1 ? `${sessionName} · ${inTab} Blocks` : tabName(tab);
  // On the iPhone the picker holds the tab in front alone, as wide as the rail. Tapping it lists the
  // tabs to pick from, where there's more than one, and renames it, which a double click does elsewhere.
  const phoneTabRail = (
    <>
      <div data-slot='tab-picker' className='flex h-11 min-w-0 flex-1 items-stretch rounded-full bg-muted/50 p-1'>
        <div className={cn('flex min-w-0 flex-1 items-center gap-1.5 rounded-full border px-1 text-xs', selectedTab)}>
          {renaming === tab.id
            ? (
              <>
                {tabMark(firstBlock(tab))}
                <NameInput label='Tab name' name={tab.title ?? ''} placeholder={tabName({ ...tab, title: undefined })}
                  onKeep={(next) => update((current) => renameTab(current, tab.id, next))} onDone={() => setRenaming(undefined)} />
              </>
            )
            : (
              <DropdownMenu>
                <DropdownMenuTrigger render={<button type='button' aria-label={`Tab ${phoneTitle}, ${layout.tabs.indexOf(tab) + 1} of ${layout.tabs.length}`}
                  className='flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-full px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50' />}>
                  {tabMark(firstBlock(tab))}
                  <span className='min-w-0 truncate'>{phoneTitle}</span>
                  <HugeiconsIcon icon={UnfoldMoreIcon} strokeWidth={2} className='size-3.5 shrink-0 text-muted-foreground' />
                </DropdownMenuTrigger>
                <DropdownMenuContent portalLabel='Session tabs' align='start' className='w-(--anchor-width) min-w-56'>
                  {layout.tabs.map((listed) => (
                    <DropdownMenuItem key={listed.id} aria-current={listed.id === tab.id ? 'true' : undefined}
                      onClick={() => changeView((current) => showTab(current, listed.id))}>
                      <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className={cn('size-3.5', listed.id !== tab.id && 'invisible')} />
                      {tabMark(firstBlock(listed))}
                      <span className='min-w-0 flex-1 truncate'>{tabName(listed)}</span>
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setRenaming(tab.id)}>Rename tab</DropdownMenuItem>
                  {/* The list runs down, so the tab moves up and down it: Move Tab Left and Right elsewhere (WVE-232). */}
                  {layout.tabs.length > 1 && (
                    <>
                      <DropdownMenuItem disabled={tabAt <= 0} onClick={() => shiftTab(-1)}>Move tab up</DropdownMenuItem>
                      <DropdownMenuItem disabled={tabAt >= layout.tabs.length - 1} onClick={() => shiftTab(1)}>Move tab down</DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant='destructive' onClick={() => closeTab(tab)}>Close tab</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
        </div>
      </div>
      <Button size='icon' variant='ghost' aria-label='New tab' title='New tab' className='size-11 rounded-full' onClick={(event) => openTab({ element: event.currentTarget })}>
        <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
      </Button>
    </>
  );
  // Controls share a grid cell with their tab. They stay outside the tablist so a screen
  // reader encounters exactly one selectable item per tab and a separate close action.
  const orderedTabs = tabDrag.order.flatMap((id) => layout.tabs.find((candidate) => candidate.id === id) ?? []);
  const tabRail = (
    <>
      <div ref={tabDrag.rail} className='grid h-9 min-w-0 auto-cols-max grid-flow-col items-stretch gap-1 overflow-x-auto rounded-full bg-muted/50 p-1 [scrollbar-width:none] pointer-coarse:h-11'>
        <div role='tablist' aria-label='Tabs' className='contents'>
          {orderedTabs.map((listed, index) => {
            const selected = listed.id === tab.id;
            const name = tabName(listed);
            const first = firstBlock(listed);
            const icon = tabMark(first);
            return (
              <div key={listed.id} role='tab' tabIndex={selected ? 0 : -1} aria-selected={selected} aria-label={name}
                data-tab-drop={listed.id} title={name} style={{ gridColumn: index + 1, gridRow: 1 }}
                {...tabDrag.tabProps(listed.id)}
                className={cn(
                  'flex max-w-56 min-w-0 cursor-default items-center gap-1.5 rounded-full border border-transparent pr-7 pl-1 text-xs text-muted-foreground outline-none select-none [-webkit-touch-callout:none] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset pointer-coarse:pr-9',
                  !icon && 'pl-3',
                  selected && selectedTab,
                  tabDrag.dragging === listed.id && 'relative z-10 border-foreground/20 bg-muted text-foreground shadow-md',
                  renaming === listed.id && 'w-48',
                )}
                onClick={() => changeView((current) => showTab(current, listed.id))}
                onDoubleClick={() => setRenaming(listed.id)}
                onKeyDown={(event) => {
                  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
                  if (event.key === 'Delete') {
                    event.preventDefault();
                    closeTab(listed);
                    return;
                  }
                  const to = tabIndexFor(event.key, layout.tabs.indexOf(listed), layout.tabs.length);
                  if (to === undefined) return;
                  event.preventDefault();
                  changeView((current) => showTab(current, layout.tabs[to].id));
                  tabDrag.rail.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
                }}>
                {renaming !== listed.id && <>
                  {icon}
                  {first && <span aria-hidden className='contents'>{mark(first)}</span>}
                  <span className='truncate'>{name}</span>
                </>}
              </div>
            );
          })}
        </div>
        {orderedTabs.map((listed, index) => (
          renaming === listed.id
            ? <div key={listed.id} className='relative self-center px-1.5' style={{ gridColumn: index + 1, gridRow: 1 }}>
                <NameInput label='Tab name' name={listed.title ?? ''} placeholder={tabName({ ...listed, title: undefined })} className='w-full'
                  onKeep={(next) => update((current) => renameTab(current, listed.id, next))} onDone={() => setRenaming(undefined)} />
              </div>
            : <Button key={listed.id} size='icon-xs' variant='ghost' aria-label={`Close tab ${tabName(listed)}`} title='Close tab'
                tabIndex={listed.id === tab.id ? 0 : -1} style={{ gridColumn: index + 1, gridRow: 1 }}
                className={cn('relative mr-1 place-self-center justify-self-end rounded-full opacity-60 hover:opacity-100 focus-visible:opacity-100 pointer-coarse:mr-0.5 pointer-coarse:size-8', tabDrag.dragging && 'invisible')}
                onClick={() => closeTab(listed)}>
                <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
              </Button>
        ))}
      </div>
      <Button size='icon' variant='ghost' aria-label='New tab' title='New tab' data-tab-drop='new' className='rounded-full pointer-coarse:size-11' onClick={(event) => openTab({ element: event.currentTarget })}>
        <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
      </Button>
    </>
  );
  const swipe = useSwipe(stepBlock);

  return (
    <section aria-label={bot ? `Bot ${bot.name}` : `Session ${sessionName}`} data-slot='session-view' data-session={session.key} data-bot={bot?.id}
      onFocusCapture={() => { if (request) setRequest(undefined); }}
      onPointerDownCapture={() => { if (request) setRequest(undefined); }}
      className='flex min-h-0 min-w-0 flex-1 flex-col'>
      {/* No line under it but on the iPhone: Blocks have edges of their own. */}
      <ThreadHeader leading={leading} divided={phone}>
        {bot ? <BotHeading bot={bot} unread={model.unread} onOpen={onOpenBot} /> : phone ? phoneTabRail : tabRail}
        {!phone && <SessionTools />}
      </ThreadHeader>
      {bot?.startingThread && (
        <p role='status' data-slot='bot-starting' className='shrink-0 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground'>
          Starting a new thread: the current one saves its notes first, then the new one takes over here.
        </p>
      )}
      {(error ?? model.error) && (
        <Alert variant='destructive' className='m-2 w-auto has-data-[slot=alert-action]:pr-8'>
          <AlertDescription>{error ?? model.error}</AlertDescription>
          {error && (
            <Button size='icon-xs' variant='ghost' aria-label='Dismiss' className='absolute top-1.5 right-1.5' onClick={() => setError(undefined)}>
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
            </Button>
          )}
        </Alert>
      )}
      {phone
        ? (
          <BlockCommands>
            {focused && (
              // One Block at a time. The rail always belongs to the one in front.
              <div {...swipe}>
                <BlockRail block={focused} among={tabBlocks(tab)} focusedId={focused.id} locked={locked?.id}
                  actions={blockActions} title={title} mark={mark} icon={icon} body={body} menu={menu} rename={rename} inTab={inTab} marksFocus={false} />
              </div>
            )}
            {focused
              ? <div key={focused.id} data-block-id={focused.id} tabIndex={-1} role='tabpanel' className='flex min-h-0 min-w-0 flex-1 flex-col'>{body(focused)}</div>
              : empty}
          </BlockCommands>
        )
        : <TabBlocks tab={tab} focusedId={focused?.id} zoomedId={zoomed?.id} actions={blockActions} title={title} mark={mark} icon={icon} body={body} menu={menu} rename={rename} inTab={inTab} marksFocus={shown.length > 1} empty={empty}
            locked={locked?.id} allows={locked ? (block, target) => botAllows(layout, locked.id, block, target) : undefined} />}

      {portals}
      {appTarget && canKeep && <WindowPicker host={host?.name ?? 'Mac'} load={() => actions.listScreens!(session.hostId)}
        keep={{ hostId: session.hostId, session: appOwner, saved: layoutBlocks(layout), replacing: 'replace' in appTarget ? appTarget.replace.id : undefined }}
        onClose={() => setAppTarget(undefined)} onPick={keep} />}
      {windowTarget && canScreens && <WindowPicker host={host?.name ?? 'Mac'} load={() => actions.listScreens!(session.hostId)}
        onClose={() => setWindowTarget(undefined)} onPick={(window) => {
          setWindowTarget(undefined);
          showScreen(screenBlock(window), windowTarget);
        }} />}
      {durableTarget && <DurableThreads controller={controller}
        visible={new Set(layoutBlocks(layout).flatMap((block) => threadReference(block, session.hostId)?.threadId ?? []))}
        onClose={() => setDurableTarget(undefined)} onPick={({ authority: { hostId, threadId }, computeHostId, name }) => {
          const block = remoteThreadBlock(hostId, threadId);
          block.props = { ...block.props, computeHostId, name };
          update((current) => remoteBlockOfThread(current, hostId, threadId) ? current : place(current, block, durableTarget));
          setPending({ block: block.id });
          setDurableTarget(undefined);
        }} />}
      {nativeTarget && model.native && <NativePicker client={model.native}
        visible={new Set(layoutBlocks(layout).flatMap((block) => nativeOf(block) ?? []))}
        onClose={() => setNativeTarget(undefined)} onPick={(id) => {
          const block = nativeBlock(id);
          update((current) => layoutBlocks(current).some((b) => nativeOf(b) === id) ? current : place(current, block, nativeTarget));
          setPending({ block: block.id });
          setNativeTarget(undefined);
        }} />}
      <NewBlockMenu
        onNative={!bot && model.native ? () => {
          setNativeTarget(adding?.target ?? here());
          setAdding(undefined);
        } : undefined}
        onDurable={!bot && model.canPlaceDurable && actions.listPlacements && actions.createDurable ? () => {
          setDurableTarget(adding?.target ?? here());
          setAdding(undefined);
        } : undefined}
        open={adding !== undefined}
        anchor={adding?.anchor}
        onOpenChange={(open) => { if (!open) setAdding(undefined); }}
        threads={bot ? [] : hidden.filter(({ state }) => state !== 'closed')}
        remote={remote}
        closed={bot ? [] : hidden.filter(({ state }) => state === 'closed')}
        terminals={hiddenTerminals}
        elsewhere={bot ? { threads: [], terminals: elsewhere.terminals } : elsewhere}
        canTerminals={canTerminals}
        screenIssue={host?.screenIssue}
        agents={bot ? [] : model.agents[session.hostId] ?? []}
        onNewThread={(agentId) => {
          const target = adding?.target ?? here();
          setAdding(undefined);
          void startThreadWith(agentId, target);
        }}
        onNewTerminal={() => {
          const target = adding?.target;
          setAdding(undefined);
          void startTerminal(target);
        }}
        onThread={(thread) => {
          if (thread.hostId === session.hostId) showThread(thread.threadId, adding?.target);
          else {
            const block = remoteThreadBlock(thread.hostId, thread.threadId);
            const target = adding?.target ?? here();
            update((current) => remoteBlockOfThread(current, thread.hostId, thread.threadId) ? current : place(current, block, target));
            setPending({ block: block.id });
          }
          setAdding(undefined);
        }}
        onTerminal={(terminal) => {
          showTerminal(terminal.id, adding?.target);
          setAdding(undefined);
        }}
        onDesktop={canDesktop ? () => {
          showScreen(desktopBlock(), adding?.target);
          setAdding(undefined);
        } : undefined}
        onApp={canKeep ? () => {
          setAppTarget({ at: adding?.target ?? here() });
          setAdding(undefined);
        } : undefined}
        onWindow={canScreens ? () => {
          setWindowTarget(adding?.target ?? here());
          setAdding(undefined);
        } : undefined}
      />
      <AlertDialog open={confirm !== undefined} onOpenChange={(open) => { if (!open) setConfirm(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirm?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it open</AlertDialogCancel>
            <AlertDialogAction variant='destructive' onClick={() => {
              confirm?.run();
              setConfirm(undefined);
            }}>{confirm?.action}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
