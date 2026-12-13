// The last viewer leaving a Virtual Desktop restores its windows. Keep a visible Screen's
// viewer at the Session level while zoom, drag or dock replaces the layout around it. A Block
// hidden or removed still unmounts immediately. LiveScreen keys the stream by its actual source.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionBlock, SessionLayout } from '@/host/protocol';
import { SCREEN_BLOCK, screenSource } from '@/session/blocks';
import { layoutBlocks } from '@/session/layout';

/** A shared layout can name a source, never grant access to it on this device. */
export function useScreenViews(hostId: string, layout: SessionLayout) {
  const [views, setViews] = useState<ReadonlyMap<string, string>>(new Map());
  const isViewing = (block: SessionBlock) => views.has(block.id) && views.get(block.id) === screenSource(hostId, block);
  const viewing = (block: SessionBlock, enabled: boolean) => {
    const source = enabled && screenSource(hostId, block);
    setViews((current) => {
      const next = new Map(current);
      if (source) next.set(block.id, source);
      else next.delete(block.id);
      return next;
    });
  };

  // Removal or retargeting revokes consent even if another device later
  // restores that source. A new local choice may precede its own layout.
  const lastLayout = useRef(layout);
  useEffect(() => {
    const before = lastLayout.current;
    lastLayout.current = layout;
    if (before === layout || !views.size) return;
    const sources = (snapshot: SessionLayout) => new Map(layoutBlocks(snapshot)
      .filter(({ type }) => type === SCREEN_BLOCK)
      .map((block) => [block.id, screenSource(hostId, block)]));
    const was = sources(before);
    const now = sources(layout);
    setViews((current) => {
      const kept = new Map(current);
      for (const [id, source] of current) {
        if (was.get(id) === source && now.get(id) !== source) kept.delete(id);
      }
      return kept.size === current.size ? current : kept;
    });
  }, [layout, views.size, hostId]);
  return { isViewing, viewing };
}

function outlet() {
  const target = document.createElement('div');
  target.className = 'contents';
  const mount = (slot: HTMLDivElement | null) => {
    if (!slot) return;
    slot.append(target);
    return () => {
      if (target.parentNode === slot) target.remove();
    };
  };
  return { target, mount };
}

export function useVisibleScreens(
  shown: SessionBlock[],
  render: (block: SessionBlock) => ReactNode,
  focused: string | undefined,
  focus: (id: string) => void,
) {
  const screens = shown.filter(({ type }) => type === SCREEN_BLOCK);
  const [previous, setPrevious] = useState(() => new Map<string, ReturnType<typeof outlet>>());
  let outlets = previous;
  if (previous.size !== screens.length || screens.some(({ id }) => !previous.has(id))) {
    outlets = new Map(screens.map(({ id }) => [id, previous.get(id) ?? outlet()]));
    setPrevious(outlets);
  }
  const body = (block: SessionBlock) => {
    const destination = outlets.get(block.id);
    return destination ? <div ref={destination.mount} className='contents' /> : render(block);
  };
  const portals = screens.map((block) => {
    // Portal events follow the React tree, bypassing the docked or floating Block.
    const select = () => { if (focused !== block.id) focus(block.id); };
    return createPortal(
      <div className='contents' onPointerDownCapture={select} onFocusCapture={select}>{render(block)}</div>,
      outlets.get(block.id)!.target,
      block.id,
    );
  });
  return { body, portals };
}
