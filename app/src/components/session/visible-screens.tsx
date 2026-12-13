// The last viewer leaving a Virtual Desktop restores its windows. Keep a visible Screen's
// viewer at the Session level while zoom, drag or dock replaces the layout around it. A Block
// hidden or removed still unmounts immediately. LiveScreen keys the stream by its actual source.
import { type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionBlock } from '@/host/protocol';
import { SCREEN_BLOCK } from '@/session/blocks';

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
