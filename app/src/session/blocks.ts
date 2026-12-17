// The Block types the app has (ADR 0031): a reverse-DNS name each, and what its props point at.
// An owned thread closes with its Block. A remote thread stays on its Host and can be shown in
// another. A terminal is one to one with its Block: closing the Block ends it (WVE-203). A screen
// shows a window or Virtual Desktop (ADR 0040). An App Block keeps one window on its own
// display between views and returns it when the Block closes (ADR 0042).
import { HOST_PROTOCOL, type ScreenWindow, type SessionBlock, type SessionLayout } from '@/host/protocol';
import type { ScreenProps } from '@/screen/screens';
import { type Target, findBlock, layoutBlocks, newId, placeBlock } from './layout';

// A native Block is only a view. The Thread's home and route can change
// without writing a layout or adding anything to the Host's ownership.
export const NATIVE_BLOCK = 'weave.native-thread';
export const nativeBlock = (threadId: string, id = newId()): SessionBlock =>
  ({ id, type: NATIVE_BLOCK, props: { threadId } });
export const nativeOf = (block: SessionBlock) => prop(block, NATIVE_BLOCK, 'threadId');
// The Computer controller owns lifetime and publication, even for Terminals.
export const PROCESS_BLOCK = 'weave.process';
export const processBlock = (processId: string, id = newId()): SessionBlock =>
  ({ id, type: PROCESS_BLOCK, props: { processId } });
export const processOf = (block: SessionBlock) => prop(block, PROCESS_BLOCK, 'processId');
export const THREAD_BLOCK = 'weave.thread';
// An older app renders an unknown Block as text. It must never interpret a
// remote id as a thread owned by this Session, even if the two ids coincide.
export const REMOTE_THREAD_BLOCK = 'weave.remote-thread';
export const remoteThreadBlock = (hostId: string, threadId: string, id = newId()): SessionBlock =>
  ({ id, type: REMOTE_THREAD_BLOCK, props: { hostId, threadId } });
export const TERMINAL_BLOCK = 'weave.terminal';
export const SCREEN_BLOCK = HOST_PROTOCOL.screens.blockType;
export const APP_BLOCK = HOST_PROTOCOL.screens.appBlockType;
export const isScreen = ({ type }: SessionBlock) => type === SCREEN_BLOCK || type === APP_BLOCK;

export const threadBlock = (threadId: string, id = newId()): SessionBlock => ({ id, type: THREAD_BLOCK, props: { threadId } });
export const terminalBlock = (terminalId: string, id = newId()): SessionBlock => ({ id, type: TERMINAL_BLOCK, props: { terminalId } });

export const screenBlock = (window: Pick<ScreenWindow, 'id' | 'title' | 'app' | 'pid'>, id = newId()): SessionBlock =>
  ({ id, type: SCREEN_BLOCK, props: { window: window.id, title: window.title, app: window.app, pid: window.pid } });

/** One assignment, independent of the app's other windows. Never recreate a binding on replay. */
export const appBlock = (window: ScreenWindow, id = newId()): SessionBlock => ({
  id, type: APP_BLOCK,
  props: {
    binding: crypto.randomUUID().replaceAll('-', ''), window: window.id, pid: window.pid,
    title: window.title, app: window.app, ...(window.bundleId ? { bundleId: window.bundleId } : {}),
  },
});

/** Zero is kCGNullWindowID, never a window or the Mac’s physical display. */
export const desktopBlock = (id = newId()): SessionBlock =>
  ({ id, type: SCREEN_BLOCK, props: { window: 0, ownDisplay: true, desktop: true } });

/** Local consent follows one precisely identified source, never any Block with the same id. */
export function screenSource(hostId: string, block: SessionBlock) {
  const props = screenOf(block);
  return props && JSON.stringify([hostId, block.id, props.window, props.pid, props.ownDisplay, props.binding]);
}

const prop = (block: SessionBlock, type: string, name: string) => {
  const value = block.type === type ? block.props?.[name] : undefined;
  return typeof value === 'string' && value ? value : undefined;
};

/** The local thread a Session owns. Remote views never enter sessions/add. */
export const threadOf = (block: SessionBlock) => prop(block, THREAD_BLOCK, 'threadId');
/** Both kinds of Thread Block address a single authority. No malformed remote
 * reference ever falls back to a local thread. */
export function threadReference(block: SessionBlock, localHost: string) {
  const local = threadOf(block);
  if (local) return { hostId: localHost, threadId: local };
  const hostId = prop(block, REMOTE_THREAD_BLOCK, 'hostId');
  const threadId = prop(block, REMOTE_THREAD_BLOCK, 'threadId');
  if (hostId && threadId && hostId !== localHost && !hostId.includes('/')) return { hostId, threadId };
}

export const remoteBlockOfThread = (layout: SessionLayout, hostId: string, threadId: string) =>
  layoutBlocks(layout).find((block) => prop(block, REMOTE_THREAD_BLOCK, 'hostId') === hostId
    && prop(block, REMOTE_THREAD_BLOCK, 'threadId') === threadId);

/** The terminal a Block shows, if it shows one. */
export const terminalOf = (block: SessionBlock) => prop(block, TERMINAL_BLOCK, 'terminalId');

/** The window a screen's Block shows, if it names one. */
export function screenOf(block: SessionBlock): ScreenProps | undefined {
  if (!isScreen(block)) return undefined;
  const { window, title, app, pid, desktop, ownDisplay, binding, bundleId } = block.props ?? {};
  if (typeof window !== 'number' || !Number.isInteger(window) || window < 0 || window > 0xffffffff) return undefined;
  const validOwner = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
  if (block.type === APP_BLOCK) {
    if (!validOwner || !window || desktop !== undefined || (ownDisplay !== undefined && ownDisplay !== true)
        || typeof binding !== 'string' || !/^[0-9a-f]{32}$/.test(binding)
        || typeof title !== 'string' || typeof app !== 'string' || (bundleId != null && typeof bundleId !== 'string')) return undefined;
    return { window, pid, binding, title, app, ownDisplay: true };
  }
  if (binding !== undefined) return undefined;
  if (window === 0) {
    return desktop === true && ownDisplay === true
      ? { window, app: 'Virtual Desktop', title: '', desktop: true, ownDisplay: true } : undefined;
  }
  if (desktop) return undefined;
  return {
    window,
    ...(validOwner ? { pid } : {}),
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
