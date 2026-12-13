// Keeps a window's native layer where its Block is (WVE-236, the local path; `layer.ts`): the
// Block's box, its picture letterboxed in it as the canvas would be, and what of it shows, told to
// the core whenever they change. Nothing runs on a clock while nothing moves: a change that could
// move the Block (its size, the window's, a scroll, the page's elements and styles, a transition)
// starts a few frames of reading where it is, which stop once it has held still.
import { type RefObject, useEffect, useRef } from 'react';
import type { Placed } from './letterbox';
import { type LayerPlace, type ScreenLayer, placeOf, samePlace } from './layer';

/** Frames the Block must hold still before the reading stops. */
const STILL_FRAMES = 10;

export function useLayerPlace(layer: ScreenLayer | undefined, box: RefObject<HTMLElement | null>, picture: Placed | undefined) {
  const latest = useRef(picture);
  latest.current = picture;
  const told = useRef<LayerPlace>(undefined);
  const settle = useRef<() => void>(undefined);

  useEffect(() => {
    const element = box.current;
    if (!layer || !element) return;
    told.current = undefined;
    let frame = 0;
    let still = 0;
    const read = () => {
      const picture = latest.current;
      const place = placeOf(element, picture ? { x: picture.left, y: picture.top, width: picture.width, height: picture.height } : undefined, true);
      if (samePlace(told.current, place)) return false;
      told.current = place;
      layer.place(place);
      return true;
    };
    const tick = () => {
      frame = 0;
      still = read() ? 0 : still + 1;
      if (still < STILL_FRAMES) frame = requestAnimationFrame(tick);
    };
    const start = () => {
      still = 0;
      if (!frame) frame = requestAnimationFrame(tick);
    };
    settle.current = start;
    read();
    start();
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(start);
    resized?.observe(element);
    resized?.observe(document.documentElement);
    // The meter and the sibling status note can wrap on a text update alone. Neither
    // that text nor the size of an absolutely positioned note changes the Block's box.
    const viewport = element.parentElement ?? element;
    const overlays = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(read);
    let watched = new Set<Element>();
    const watchOverlays = () => {
      if (!overlays) return;
      const next = new Set(viewport.querySelectorAll('[data-screen-over]'));
      for (const node of watched) if (!next.has(node)) overlays.unobserve(node);
      for (const node of next) if (!watched.has(node)) overlays.observe(node);
      watched = next;
    };
    watchOverlays();
    const mutated = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver((changes) => {
      if (changes.some((change) => change.type === 'childList' && viewport.contains(change.target))) watchOverlays();
      start();
    });
    mutated?.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'data-state', 'data-open'] });
    const events = ['scroll', 'transitionrun', 'transitionend', 'animationstart', 'animationend'] as const;
    for (const event of events) document.addEventListener(event, start, true);
    window.addEventListener('resize', start);
    return () => {
      settle.current = undefined;
      if (frame) cancelAnimationFrame(frame);
      resized?.disconnect();
      overlays?.disconnect();
      mutated?.disconnect();
      for (const event of events) document.removeEventListener(event, start, true);
      window.removeEventListener('resize', start);
    };
  }, [layer, box]);

  // A new picture size moves the picture within the Block.
  useEffect(() => {
    settle.current?.();
  }, [picture?.left, picture?.top, picture?.width, picture?.height]);
}
