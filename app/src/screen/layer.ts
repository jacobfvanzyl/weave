// The local path (WVE-236): on the Mac, a window of the Mac's own Host is drawn by the app's core in
// a native layer over the page, from the surfaces the Host's helper hands it, with no codec. The
// page stays in charge: it opens the stream asking for surfaces, hands the core the Mach service
// the Host names, and tells the core where the Block is and what of it shows, as that changes;
// the core does the rest (`src-tauri/src/layers.rs`). The layer takes no events: the page beneath
// it still gets every click, scroll and key over the picture.
//
// The layer sits above the page, so what the page draws over the Block is cut out of it: the
// app's menus, dialogs, sheets and tooltips, floating Blocks above this one, and anything inside
// the Block marked `data-screen-over`. What shows is worked out here as rectangles that don't
// overlap (`pieces`), which the core makes the layer's mask.

/** A rectangle in the page's CSS pixels, from its top left. */
export type Rect = { x: number; y: number; width: number; height: number };

/** Where the core puts a layer (`layers::Place`). */
export type LayerPlace = {
  visible: boolean;
  box: Rect;
  radius: number;
  picture: Rect;
  pieces: Rect[];
  /** The page's viewport, which the core compares with its web view's height for a title bar's inset. */
  viewport: { width: number; height: number };
};

/** What a layer tells the page (`layers::LayerEvent`). */
export type LayerEvent =
  | { type: 'picture'; width: number; height: number }
  | { type: 'shown'; frames: number; missed: number; latencyMs: number }
  | { type: 'ended' };

export type ScreenLayer = {
  place(place: LayerPlace): void;
  close(): void;
};

/** The core's layers, on the Mac only. */
export type ScreenLayers = {
  /** A layer for the surfaces `service` offers, hidden until placed; rejects where the core can't. */
  open(service: string, events: (event: LayerEvent) => void): Promise<ScreenLayer>;
};

const EMPTY: Rect = { x: 0, y: 0, width: 0, height: 0 };

const empty = (rect: Rect) => !(rect.width > 0 && rect.height > 0);

/** Where `a` and `b` overlap; empty where they don't. */
export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : EMPTY;
}

/** `rect` less `cut`: at most four rectangles, which don't overlap. */
export function subtract(rect: Rect, cut: Rect): Rect[] {
  const overlap = intersect(rect, cut);
  if (empty(overlap)) return [rect];
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const pieces: Rect[] = [
    // Above and below the cut, the full width; beside it, its height.
    { x: rect.x, y: rect.y, width: rect.width, height: overlap.y - rect.y },
    { x: rect.x, y: overlap.y + overlap.height, width: rect.width, height: bottom - overlap.y - overlap.height },
    { x: rect.x, y: overlap.y, width: overlap.x - rect.x, height: overlap.height },
    { x: overlap.x + overlap.width, y: overlap.y, width: right - overlap.x - overlap.width, height: overlap.height },
  ];
  return pieces.filter((piece) => !empty(piece));
}

/** What of `shown` isn't under any of `covers`, as rectangles that don't overlap. */
export function pieces(shown: Rect, covers: Rect[]): Rect[] {
  let left = empty(shown) ? [] : [shown];
  for (const cover of covers) {
    if (empty(cover)) continue;
    left = left.flatMap((piece) => subtract(piece, cover));
    if (left.length === 0) break;
  }
  return left;
}

/** Whether two places are the same, so the core isn't told twice. */
export const samePlace = (a: LayerPlace | undefined, b: LayerPlace) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

/**
 * The page's own overlays, which are always above the Session's Blocks: menus, dialogs and their
 * dimming, sheets, tooltips, the frame a dragged Block would drop into, and toasts.
 */
export const OVERLAYS = [
  'dialog-overlay', 'dialog-content', 'alert-dialog-overlay', 'alert-dialog-content', 'sheet-overlay', 'sheet-content',
  'dropdown-menu-content', 'dropdown-menu-sub-content', 'context-menu-content', 'context-menu-sub-content',
  'select-content', 'popover-content', 'tooltip-content', 'hover-card-content', 'drop-frame',
].map((slot) => `[data-slot="${slot}"]`).concat('[data-sonner-toast]', '[data-screen-over]').join(', ');

/** Blocks and the like that may be above this one or below it, as the page stacks them. */
export const STACKED = '[data-slot="floating-block"], [data-slot="minimized-blocks"]';

const rectOf = (element: Element): Rect => {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left, y: top, width, height };
};

const CLIPPING = new Set(['hidden', 'clip', 'auto', 'scroll']);
const clips = (style: CSSStyleDeclaration) => CLIPPING.has(style.overflowX) || CLIPPING.has(style.overflowY) || CLIPPING.has(style.overflow);

/** What of `element` its scrolling and clipping ancestors and the window let show. */
export function clipOf(element: HTMLElement): Rect {
  let shown = intersect(rectOf(element), { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight });
  for (let parent = element.parentElement; parent && !empty(shown); parent = parent.parentElement) {
    if (clips(getComputedStyle(parent))) shown = intersect(shown, rectOf(parent));
  }
  return shown;
}

/** The rounding of the corners of the Block `element` is in, in CSS pixels. */
export function radiusOf(element: HTMLElement): number {
  const block = element.closest('[data-slot="docked-block"], [data-slot="floating-block"]') ?? element;
  return Number.parseFloat(getComputedStyle(block).borderTopLeftRadius) || 0;
}

/** What the page draws over `element`, within `shown`. */
export function coversOf(element: HTMLElement, shown: Rect, root: ParentNode = document): Rect[] {
  const covers: Rect[] = [];
  for (const over of root.querySelectorAll(OVERLAYS)) {
    if (over.contains(element)) continue;
    const cover = intersect(rectOf(over), shown);
    if (!empty(cover)) covers.push(cover);
  }
  for (const other of root.querySelectorAll(STACKED)) {
    if (other.contains(element) || element.contains(other)) continue;
    const cover = intersect(rectOf(other), shown);
    if (empty(cover)) continue;
    // Above this Block where it's what a pointer would hit at the middle of the overlap.
    const hit = document.elementFromPoint(cover.x + cover.width / 2, cover.y + cover.height / 2);
    if (hit && other.contains(hit)) covers.push(cover);
  }
  return covers;
}

/** Where the layer for `element` goes, its picture at `picture` within it, and what shows. */
export function placeOf(element: HTMLElement, picture: Rect | undefined, visible: boolean): LayerPlace {
  const box = rectOf(element);
  const shown = clipOf(element);
  const showing = visible && picture !== undefined && !empty(picture) ? pieces(shown, coversOf(element, shown)) : [];
  return {
    visible: showing.length > 0,
    box,
    radius: radiusOf(element),
    picture: picture ? { x: box.x + picture.x, y: box.y + picture.y, width: picture.width, height: picture.height } : EMPTY,
    pieces: showing,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
}
