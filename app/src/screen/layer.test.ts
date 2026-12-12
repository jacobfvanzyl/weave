// The local path's geometry (WVE-236): what of a Block shows past what's drawn over it, and where
// its layer goes.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Rect, intersect, pieces, placeOf, subtract } from './layer';

const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
const area = (rects: Rect[]) => rects.reduce((sum, { width, height }) => sum + width * height, 0);
const overlaps = (rects: Rect[]) => rects.some((a, i) => rects.some((b, j) => i < j && intersect(a, b).width > 0));

describe('what of a Block shows', () => {
  it('is the overlap of two rectangles, or nothing', () => {
    expect(intersect(rect(0, 0, 10, 10), rect(5, 5, 10, 10))).toEqual(rect(5, 5, 5, 5));
    expect(intersect(rect(0, 0, 10, 10), rect(10, 0, 5, 5))).toEqual(rect(0, 0, 0, 0));
  });

  it('is the rectangle less a cut, in pieces that don’t overlap', () => {
    const box = rect(0, 0, 100, 100);
    // A cut in the middle leaves four.
    const left = subtract(box, rect(25, 25, 50, 50));
    expect(left).toHaveLength(4);
    expect(area(left)).toBe(100 * 100 - 50 * 50);
    expect(overlaps(left)).toBe(false);
    // One along an edge leaves one; one outside leaves the rectangle; one over it, nothing.
    expect(subtract(box, rect(0, 80, 100, 40))).toEqual([rect(0, 0, 100, 80)]);
    expect(subtract(box, rect(200, 200, 10, 10))).toEqual([box]);
    expect(subtract(box, rect(-10, -10, 200, 200))).toEqual([]);
  });

  it('is what no cover hides, however they overlap', () => {
    const box = rect(0, 0, 100, 100);
    const shown = pieces(box, [rect(10, 10, 40, 40), rect(30, 30, 40, 40), rect(0, 90, 100, 20)]);
    expect(overlaps(shown)).toBe(false);
    // The covers' union inside the box: 1600 + 1600 - 400 + 1000.
    expect(area(shown)).toBe(10_000 - 3800);
    expect(pieces(box, [rect(0, 0, 100, 100)])).toEqual([]);
    expect(pieces(rect(0, 0, 0, 10), [])).toEqual([]);
  });
});

describe('where a Block’s layer goes', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  /** `element` laid out at `at`, as jsdom lays out nothing. */
  const at = (element: Element, place: Rect) => {
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
      left: place.x, top: place.y, width: place.width, height: place.height,
      x: place.x, y: place.y, right: place.x + place.width, bottom: place.y + place.height, toJSON: () => ({}),
    } as DOMRect);
  };

  const block = () => {
    document.body.innerHTML = `
      <div data-slot="docked-block" style="border-radius: 8px">
        <div data-slot="screen"><p data-screen-over>measured</p></div>
      </div>
      <div data-slot="floating-block"><p>notes</p></div>
      <div data-slot="dropdown-menu-content">menu</div>`;
    const screen = document.querySelector<HTMLElement>('[data-slot="screen"]');
    if (!screen) throw new Error('no screen');
    at(screen, rect(100, 100, 400, 300));
    at(document.querySelector('[data-screen-over]') as Element, rect(104, 380, 392, 16));
    at(document.querySelector('[data-slot="floating-block"]') as Element, rect(450, 100, 200, 100));
    at(document.querySelector('[data-slot="dropdown-menu-content"]') as Element, rect(0, 0, 50, 50));
    return screen;
  };

  it('is the Block’s box with its picture letterboxed in it, its corners rounded as its Block’s', () => {
    const screen = block();
    // Nothing is stacked above it where the floating Block overlaps.
    document.elementFromPoint = () => screen;
    const place = placeOf(screen, rect(0, 25, 400, 250), true);
    expect(place.box).toEqual(rect(100, 100, 400, 300));
    expect(place.picture).toEqual(rect(100, 125, 400, 250));
    expect(place.radius).toBe(8);
    expect(place.visible).toBe(true);
    // The Block's own note is cut out; the menu elsewhere isn't over it.
    expect(area(place.pieces)).toBe(400 * 300 - 392 * 16);
  });

  it('leaves out a floating Block stacked above it', () => {
    const screen = block();
    const floating = document.querySelector('[data-slot="floating-block"] p');
    document.elementFromPoint = () => floating;
    const place = placeOf(screen, rect(0, 25, 400, 250), true);
    expect(area(place.pieces)).toBe(400 * 300 - 392 * 16 - 50 * 100);
    expect(overlaps(place.pieces)).toBe(false);
  });

  it('shows nothing without a picture, or when it isn’t to be seen', () => {
    const screen = block();
    document.elementFromPoint = () => screen;
    expect(placeOf(screen, undefined, true)).toMatchObject({ visible: false, pieces: [] });
    expect(placeOf(screen, rect(0, 0, 10, 10), false)).toMatchObject({ visible: false, pieces: [] });
  });

  it('shows nothing under a dialog over the page', () => {
    const screen = block();
    document.elementFromPoint = () => screen;
    const overlay = document.createElement('div');
    overlay.dataset.slot = 'dialog-overlay';
    document.body.append(overlay);
    at(overlay, rect(0, 0, 2000, 2000));
    expect(placeOf(screen, rect(0, 25, 400, 250), true)).toMatchObject({ visible: false, pieces: [] });
  });
});
