// A window on a display of its own (WVE-236): a screen Block can ask the Host to move its window
// onto a display that exists only in software, sized for the Block, where it keeps drawing off the
// Mac's screen and takes the Block's shape. The Host says where the window is in a `display` frame.
// What a Block's stream last heard is kept here by the Block's id, for its mark beside its name in
// the rail and on its tab, which the Block's body doesn't draw; and this device's pixels per CSS
// pixel, which the Host draws such a window at, as they change.
import { useSyncExternalStore } from 'react';
import type { ScreenDisplay } from '@/host/protocol';

const placements = new Map<string, ScreenDisplay>();
const listeners = new Set<() => void>();

/** Where the window of the screen Block `blockId` is captured, as its stream last heard; none forgets it. */
export function setPlacement(blockId: string, display: ScreenDisplay | undefined) {
  if (placements.get(blockId) === display) return;
  if (display) placements.set(blockId, display);
  else placements.delete(blockId);
  for (const listener of listeners) listener();
}

export const placementOf = (blockId: string) => placements.get(blockId);

const onPlacement = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Where the window of the screen Block `blockId` is captured, while its stream is open. */
export const usePlacement = (blockId: string) => useSyncExternalStore(onPlacement, () => placements.get(blockId), () => undefined);

/** Whether the Host says the window is on a display of its own. */
export const onOwnDisplay = (display: ScreenDisplay | undefined) => display?.virtual === true;

/** The display's size and scale, and the window's on it, for the measurements; none without one. */
export function describeDisplay(display: ScreenDisplay | undefined): string | undefined {
  if (!display?.virtual) return undefined;
  const parts = ['display'];
  if (display.width && display.height) parts.push(`${display.width}×${display.height} px`);
  if (display.scale) parts.push(`@${display.scale}x`);
  if (display.windowWidth && display.windowHeight) parts.push(`· window ${display.windowWidth}×${display.windowHeight} pt`);
  if (display.fitted === false) parts.push('(not the size asked)');
  return parts.join(' ');
}

const currentRatio = () => (typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1);

// A query for the ratio there is now, asked again each time it changes, as when the app's window
// moves to another screen.
const onRatio = (changed: () => void) => {
  if (typeof matchMedia !== 'function') return () => {};
  let query: MediaQueryList | undefined;
  const changes = () => {
    watch();
    changed();
  };
  const watch = () => {
    query?.removeEventListener('change', changes);
    query = matchMedia(`(resolution: ${currentRatio()}dppx)`);
    query.addEventListener?.('change', changes);
  };
  watch();
  return () => query?.removeEventListener('change', changes);
};

/** This device's pixels per CSS pixel, as they change. */
export const useDevicePixelRatio = () => useSyncExternalStore(onRatio, currentRatio, () => 1);
