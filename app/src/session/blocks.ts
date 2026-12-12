// The Block types the app has (ADR 0031): a reverse-DNS name each, and what its props point at.
// A thread exists apart from its Block: closing the Block closes it, and it can be shown again in
// another. A terminal is one to one with its Block: closing the Block ends it (WVE-203). A screen
// shows a window of the Host's computer, which closing the Block leaves alone (WVE-236).
import { HOST_PROTOCOL, type ScreenWindow, type SessionBlock, type SessionLayout } from '@/host/protocol';
import type { ScreenProps } from '@/screen/screens';
import { type Target, findBlock, layoutBlocks, newId, placeBlock } from './layout';

export const THREAD_BLOCK = 'weave.thread';
export const TERMINAL_BLOCK = 'weave.terminal';
export const SCREEN_BLOCK = HOST_PROTOCOL.screens.blockType;

export const threadBlock = (threadId: string, id = newId()): SessionBlock => ({ id, type: THREAD_BLOCK, props: { threadId } });
export const terminalBlock = (terminalId: string, id = newId()): SessionBlock => ({ id, type: TERMINAL_BLOCK, props: { terminalId } });

export const screenBlock = (window: Pick<ScreenWindow, 'id' | 'title' | 'app' | 'pid'>, id = newId()): SessionBlock =>
  ({ id, type: SCREEN_BLOCK, props: { window: window.id, title: window.title, app: window.app, pid: window.pid } });

/** Zero is kCGNullWindowID, never a window or the Mac’s physical display. */
export const desktopBlock = (id = newId()): SessionBlock =>
  ({ id, type: SCREEN_BLOCK, props: { window: 0, ownDisplay: true, desktop: true } });

/** Local consent follows one precisely identified source, never any Block with the same id. */
export function screenSource(hostId: string, block: SessionBlock) {
  const props = screenOf(block);
  return props && JSON.stringify([hostId, block.id, props.window, props.pid, props.ownDisplay]);
}

const prop = (block: SessionBlock, type: string, name: string) => {
  const value = block.type === type ? block.props?.[name] : undefined;
  return typeof value === 'string' && value ? value : undefined;
};

/** The thread a Block shows, if it shows one. */
export const threadOf = (block: SessionBlock) => prop(block, THREAD_BLOCK, 'threadId');
/** The terminal a Block shows, if it shows one. */
export const terminalOf = (block: SessionBlock) => prop(block, TERMINAL_BLOCK, 'terminalId');

/** The window a screen's Block shows, if it names one. */
export function screenOf(block: SessionBlock): ScreenProps | undefined {
  if (block.type !== SCREEN_BLOCK) return undefined;
  const { window, title, app, pid, desktop, ownDisplay } = block.props ?? {};
  if (typeof window !== 'number' || !Number.isInteger(window) || window < 0 || window > 0xffffffff) return undefined;
  if (window === 0) {
    return desktop === true && ownDisplay === true
      ? { window, app: 'Virtual Desktop', title: '', desktop: true, ownDisplay: true } : undefined;
  }
  if (desktop) return undefined;
  return {
    window,
    ...(typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff ? { pid } : {}),
    title: typeof title === 'string' ? title : '',
    app: typeof app === 'string' ? app : '',
    ...(ownDisplay === true ? { ownDisplay: true } : {}),
  };
}

/** The Block that shows the thread `threadId`, if the layout has one. */
export const blockOfThread = (layout: SessionLayout, threadId: string) =>
  layoutBlocks(layout).find((block) => threadOf(block) === threadId);
/** The Block that shows the terminal `terminalId`, if the layout has one. */
export const blockOfTerminal = (layout: SessionLayout, terminalId: string) =>
  layoutBlocks(layout).find((block) => terminalOf(block) === terminalId);

/**
 * The layout with `block` at `target`, or docked in its first tab when the target has gone, as
 * after another device rearranged it: what the person placed still shows.
 */
export function place(layout: SessionLayout, block: SessionBlock, target?: Target): SessionLayout {
  const placed = target ? placeBlock(layout, block, target) : layout;
  if (findBlock(placed, block.id)) return placed;
  return placeBlock(layout, block, { tab: layout.tabs[0].id });
}

/** The layout showing the thread: in a new Block at `target`, unless a Block already shows it. */
export function showThread(layout: SessionLayout, threadId: string, blockId: string, target?: Target): SessionLayout {
  return blockOfThread(layout, threadId) ? layout : place(layout, threadBlock(threadId, blockId), target);
}

/** The layout showing the terminal: in a new Block at `target`, unless a Block already shows it. */
export function showTerminal(layout: SessionLayout, terminalId: string, blockId: string, target?: Target): SessionLayout {
  return blockOfTerminal(layout, terminalId) ? layout : place(layout, terminalBlock(terminalId, blockId), target);
}
