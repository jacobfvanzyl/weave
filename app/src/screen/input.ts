// Input for a window in a screen Block (WVE-236; the spec's "Input"), with no I/O: where on the
// picture a pointer is, as fractions of it, so the page needs nothing of the window's size; how far
// a wheel or two fingers scrolled, as fractions too; which keys go to the window and as what; and
// the touches of the iPad and iPhone, where a tap clicks, a finger dragged drags, and two fingers
// scroll. The Host takes them on a Host with `screens_input` and posts them to the window's app
// without moving the Mac's pointer or bringing the window forward.
import { commandForKeys, commandOn, keysOf } from '@/app/commands';
import type { ScreenModifier, ScreenPointerButton, ScreenStreamClientMessage } from '@/host/protocol';
import type { Placed } from './letterbox';

export type ScreenInputMessage = Extract<
  ScreenStreamClientMessage,
  { pointer: unknown } | { scroll: unknown } | { key: unknown } | { text: unknown } | { focus: unknown }
>;

export type Point = { x: number; y: number };

/** The most characters one `text` message types (the protocol's `MAX_TEXT`). */
export const MAX_TEXT = 4096;

/**
 * Where a point in the Block is on the picture `placed` there: fractions, 0 to 1 from its top left.
 * `offset` is the point from the Block's corner, in CSS pixels. Outside the picture, `clamp` gives
 * its nearest edge (a drag that leaves it), and otherwise there's none (a press in the bars).
 */
export function pictureFraction(offset: Point, placed: Placed | undefined, clamp = false): Point | undefined {
  if (!placed || placed.width <= 0 || placed.height <= 0) return undefined;
  const x = (offset.x - placed.left) / placed.width;
  const y = (offset.y - placed.top) / placed.height;
  // The bars around the picture are the Block's, not the window's.
  if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return undefined;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}

/** A pointer's button as the stream names it: 0 the main button, 1 the middle, 2 the secondary. */
export const pointerButton = (button: number): ScreenPointerButton => button === 2 ? 'right' : button === 1 ? 'middle' : 'left';

/** The modifier keys held with an event, as the Mac names them: Alt is Option, Meta is Command. */
export function modifiersOf(event: Pick<KeyboardEvent | MouseEvent, 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>): ScreenModifier[] {
  const held: ScreenModifier[] = [];
  if (event.shiftKey) held.push('shift');
  if (event.ctrlKey) held.push('control');
  if (event.altKey) held.push('option');
  if (event.metaKey) held.push('command');
  return held;
}

const withModifiers = (held: ScreenModifier[]) => (held.length > 0 ? { modifiers: held } : {});

/** CSS pixels in a line and a page of a wheel that counts in them (`deltaMode` 1 and 2). */
const LINE = 16;

/**
 * A wheel's distance as fractions of the picture, as the stream has them: positive `dy` scrolls
 * down. A wheel that counts lines or pages is turned into pixels first.
 */
export function wheelDistance(event: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode'>, placed: Placed): { dx: number; dy: number } {
  const unit = event.deltaMode === 1 ? LINE : event.deltaMode === 2 ? placed.height : 1;
  return { dx: (event.deltaX * unit) / placed.width, dy: (event.deltaY * unit) / placed.height };
}

/** Keys the page has no code for, or that only change the modifiers, which travel with each event. */
const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'Fn', 'FnLock']);

/**
 * What a key pressed while the Block has the keyboard sends to the window, or nothing for one the
 * app keeps:
 *
 * - a key that runs one of the app's commands (⌘T, ⌘W and the rest) stays the app's;
 * - a character typed without Command or Control goes as text, so it is the character this
 *   device's keyboard typed, whatever the Mac's layout (Option's characters too);
 * - any other key goes by its place on the keyboard, with the modifiers held: Return, the arrows,
 *   Delete, Escape, ⌘C, Control-A.
 *
 * A key being composed (an input method, a dead key) sends nothing until it's done. Only presses
 * are sent; the window gets each key's press and release together, so none is left held down if
 * the Block loses the keyboard between them.
 */
export function keyMessage(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'repeat' | 'isComposing' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  appKeeps: (event: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) => boolean = appCommand,
): ScreenInputMessage | undefined {
  if (event.isComposing || event.key === 'Dead' || event.key === 'Process') return undefined;
  if (!event.code || MODIFIER_CODES.has(event.code)) return undefined;
  if (appKeeps(event)) return undefined;
  if ([...event.key].length === 1 && !event.metaKey && !event.ctrlKey) return { text: { text: event.key } };
  return { key: { action: 'press', code: event.code, ...(event.repeat ? { repeat: true } : {}), ...withModifiers(modifiersOf(event)) } };
}

/** Whether a key runs one of the app's commands now. */
export const appCommand = (event: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) => {
  const keys = keysOf(event);
  const id = keys ? commandForKeys(keys) : undefined;
  return id !== undefined && commandOn(id);
};

/** How far a finger may move, in CSS pixels, and still tap; and how long a tap may last. */
export const TAP_SLOP = 10;
export const TAP_TIME = 500;

/** How soon a nearby press may follow the last and count as a double or triple click. */
export const CLICK_TIME = 500;
export const CLICK_SLOP = 4;

type Finger = { id: number; start: Point; at: Point; since: number };

/**
 * The touches on a Block, as they become the window's input. One finger that lifts soon, without
 * moving far, clicks where it touched; one that moves drags from where it touched; a second finger
 * turns them both into a scroll, by how far their middle moves, as a trackpad's two fingers do, and
 * nothing else is sent until both lift. Points are in CSS pixels from the Block's corner, and
 * `placed` where the picture is there.
 */
export class TouchInput {
  #fingers = new Map<number, Finger>();
  #tap?: { point: Point; at: number; clicks: number };
  /** The first finger's press, once it was sent: it moved, so it's a drag. */
  #dragging = false;
  /** Two fingers are down, or were: a scroll, until every finger has lifted. */
  #scrolling = false;
  /** Where the fingers' middle was last. */
  #middle: Point | undefined;
  readonly #send: (message: ScreenInputMessage) => void;

  constructor(send: (message: ScreenInputMessage) => void) {
    this.#send = send;
  }

  down(id: number, at: Point, placed: Placed | undefined, now: number) {
    // Once a drag has begun, a second finger mustn't release it or become an extra click.
    if (this.#dragging) return;
    if (this.#fingers.size === 0) this.#scrolling = false;
    this.#fingers.set(id, { id, start: at, at, since: now });
    if (this.#fingers.size === 2) {
      this.#tap = undefined;
      this.#scrolling = true;
      this.#middle = this.#centre();
      const point = this.#middle && pictureFraction(this.#middle, placed, true);
      if (point) this.#send({ scroll: { ...point, dx: 0, dy: 0, phase: 'began' } });
    }
  }

  move(id: number, at: Point, placed: Placed | undefined) {
    const finger = this.#fingers.get(id);
    if (!finger || !placed) return;
    finger.at = at;
    if (this.#scrolling) {
      const middle = this.#centre();
      if (!middle || !this.#middle) return;
      // Fingers that move up show what is below: a positive distance.
      const dx = -(middle.x - this.#middle.x) / placed.width;
      const dy = -(middle.y - this.#middle.y) / placed.height;
      this.#middle = middle;
      const point = pictureFraction(middle, placed, true);
      if (point && (dx !== 0 || dy !== 0)) this.#send({ scroll: { ...point, dx, dy, phase: 'changed' } });
      return;
    }
    if (this.#fingers.size !== 1) return;
    if (!this.#dragging) {
      if (Math.hypot(at.x - finger.start.x, at.y - finger.start.y) < TAP_SLOP) return;
      const start = pictureFraction(finger.start, placed);
      if (!start) return;
      this.#tap = undefined;
      this.#dragging = true;
      this.#send({ pointer: { action: 'down', ...start, clicks: 1 } });
    }
    const point = pictureFraction(at, placed, true);
    if (point) this.#send({ pointer: { action: 'move', ...point } });
  }

  up(id: number, at: Point, placed: Placed | undefined, now: number) {
    const finger = this.#fingers.get(id);
    if (!finger) return;
    this.#fingers.delete(id);
    if (this.#scrolling) {
      if (this.#fingers.size === 0) {
        const point = this.#middle && pictureFraction(this.#middle, placed, true);
        if (point) this.#send({ scroll: { ...point, dx: 0, dy: 0, phase: 'ended' } });
        this.#middle = undefined;
      } else {
        this.#middle = this.#centre();
      }
      return;
    }
    if (this.#dragging) {
      const point = pictureFraction(at, placed, true);
      if (point) this.#send({ pointer: { action: 'up', ...point, clicks: 1 } });
      this.#dragging = false;
      return;
    }
    const prior = this.#tap;
    this.#tap = undefined;
    const moved = Math.hypot(at.x - finger.start.x, at.y - finger.start.y);
    if (moved >= TAP_SLOP || now - finger.since > TAP_TIME) return;
    const point = pictureFraction(finger.start, placed);
    if (!point) return;
    const clicks = prior && now - prior.at < CLICK_TIME
      && Math.hypot(finger.start.x - prior.point.x, finger.start.y - prior.point.y) <= TAP_SLOP
      ? Math.min(3, prior.clicks + 1) : 1;
    this.#tap = { point: finger.start, at: now, clicks };
    this.#send({ pointer: { action: 'down', ...point, clicks } });
    this.#send({ pointer: { action: 'up', ...point, clicks } });
  }

  /** A touch the system took back: a drag lets go where it was; nothing else is sent. */
  cancel(id: number, placed: Placed | undefined) {
    const finger = this.#fingers.get(id);
    if (!finger) return;
    this.#tap = undefined;
    if (this.#dragging && !this.#scrolling) {
      this.up(id, finger.at, placed, Number.POSITIVE_INFINITY);
      return;
    }
    this.#fingers.delete(id);
    if (this.#scrolling && this.#fingers.size === 0) {
      const point = this.#middle && pictureFraction(this.#middle, placed, true);
      if (point) this.#send({ scroll: { ...point, dx: 0, dy: 0, phase: 'ended' } });
      this.#middle = undefined;
    }
  }

  #centre(): Point | undefined {
    if (this.#fingers.size === 0) return undefined;
    let x = 0;
    let y = 0;
    for (const finger of this.#fingers.values()) {
      x += finger.at.x;
      y += finger.at.y;
    }
    return { x: x / this.#fingers.size, y: y / this.#fingers.size };
  }
}
