// A screen Block's input for its window (WVE-236; `input.ts` says what each event becomes): the
// mouse, a pen and the wheel on the picture, the touches of the iPad and iPhone, and the keys and
// pastes while the Block has the keyboard. The Block asks the Host for control explicitly
// and enables these handlers only while this viewer holds it.
import { type RefObject, useEffect, useRef, useState } from 'react';
import { MAX_TEXT, type Point, type ScreenInputMessage, TouchInput, keyMessage, modifiersOf, pictureFraction, pointerButton, wheelDistance } from './input';
import type { Placed } from './letterbox';

/** How soon, and how near, a press must follow the last to count as its double or triple click. */
export const CLICK_TIME = 500;
export const CLICK_SLOP = 4;

export type ScreenInputOptions = {
  /** The Host passes input and says it reaches the window. */
  enabled: boolean;
  /** Where the picture is in the Block. */
  placed: Placed | undefined;
  send(message: ScreenInputMessage): void;
  /** Escape belongs to Weave while control is on, so the keyboard always has a way out. */
  onEscape?(): void;
};

export function useScreenInput(box: RefObject<HTMLElement | null>, options: ScreenInputOptions) {
  const { enabled } = options;
  const [focused, setFocused] = useState(false);
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const element = box.current;
    if (!element || !enabled) return;
    const send = (message: ScreenInputMessage) => latest.current.send(message);
    const placed = () => latest.current.placed;
    const offset = (event: { clientX: number; clientY: number }): Point => {
      const bounds = element.getBoundingClientRect();
      return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    };
    // What's drawn over the picture (a notice, its buttons) keeps its own events.
    const over = (event: Event) => event.target instanceof Element && event.target.closest('[data-screen-over]') !== null;
    const touches = new TouchInput(send);

    /** The button held down, and the press it began, for clicks counted and the release. */
    let pressed: { button: number; clicks: number } | undefined;
    let last: { button: number; at: number; point: Point; clicks: number } | undefined;
    /** A move waiting for the next frame, so one goes per frame however fast the pointer moves. */
    let moving: { point: Point; modifiers: ReturnType<typeof modifiersOf> } | undefined;
    let frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      const next = moving;
      moving = undefined;
      if (next) send({ pointer: { action: 'move', ...next.point, ...(next.modifiers.length > 0 ? { modifiers: next.modifiers } : {}) } });
    };

    const down = (event: PointerEvent) => {
      if (over(event)) return;
      element.focus({ preventScroll: true });
      if (event.pointerType === 'touch') {
        event.preventDefault();
        touches.down(event.pointerId, offset(event), placed(), event.timeStamp);
        return;
      }
      if (pressed) return;
      const at = offset(event);
      const point = pictureFraction(at, placed());
      if (!point) return;
      event.preventDefault();
      element.setPointerCapture?.(event.pointerId);
      flush();
      const again = last && last.button === event.button && event.timeStamp - last.at < CLICK_TIME
        && Math.hypot(at.x - last.point.x, at.y - last.point.y) <= CLICK_SLOP;
      const clicks = again && last ? Math.min(3, last.clicks + 1) : 1;
      last = { button: event.button, at: event.timeStamp, point: at, clicks };
      pressed = { button: event.button, clicks };
      const modifiers = modifiersOf(event);
      send({ pointer: { action: 'down', ...point, ...buttonOf(event.button), clicks, ...(modifiers.length > 0 ? { modifiers } : {}) } });
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        touches.move(event.pointerId, offset(event), placed());
        return;
      }
      // Hovering is the window's only over the picture; a drag follows past its edge.
      const point = pictureFraction(offset(event), placed(), pressed !== undefined);
      if (!point) return;
      moving = { point, modifiers: modifiersOf(event) };
      if (!frame) frame = requestAnimationFrame(flush);
    };
    /** Lets go of the button held, at `at`. */
    const release = (at: Point, modifiers: ReturnType<typeof modifiersOf>) => {
      if (!pressed) return;
      const { button, clicks } = pressed;
      pressed = undefined;
      flush();
      const point = pictureFraction(at, placed(), true);
      if (point) send({ pointer: { action: 'up', ...point, ...buttonOf(button), clicks, ...(modifiers.length > 0 ? { modifiers } : {}) } });
    };
    const up = (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        touches.up(event.pointerId, offset(event), placed(), event.timeStamp);
        return;
      }
      if (pressed?.button === event.button) release(offset(event), modifiersOf(event));
    };
    const cancel = (event: PointerEvent) => {
      if (event.pointerType === 'touch') touches.cancel(event.pointerId, placed());
      else release(offset(event), []);
    };
    const wheel = (event: WheelEvent) => {
      if (over(event)) return;
      const where = placed();
      const point = where && pictureFraction(offset(event), where);
      if (!where || !point) return;
      event.preventDefault();
      const { dx, dy } = wheelDistance(event, where);
      if (dx === 0 && dy === 0) return;
      const modifiers = modifiersOf(event);
      send({ scroll: { ...point, dx, dy, ...(modifiers.length > 0 ? { modifiers } : {}) } });
    };
    // A right click is the window's: the page's own menu would cover it.
    const menu = (event: MouseEvent) => { if (!over(event)) event.preventDefault(); };
    const key = (event: KeyboardEvent) => {
      if (over(event) || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && latest.current.onEscape) {
        event.preventDefault();
        event.stopPropagation();
        latest.current.onEscape();
        return;
      }
      const message = keyMessage(event);
      if (!message) return;
      event.preventDefault();
      event.stopPropagation();
      send(message);
    };
    // A paste (⌘V, which the Mac's menu bar takes) types this device's clipboard into the window.
    const paste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      const characters = [...text];
      for (let at = 0; at < characters.length; at += MAX_TEXT) send({ text: { text: characters.slice(at, at + MAX_TEXT).join('') } });
    };
    const focus = () => setFocused(true);
    const blur = () => {
      setFocused(false);
      // Release the pointer while this stream still has control.
      if (pressed && last) release(last.point, []);
    };

    element.addEventListener('pointerdown', down);
    element.addEventListener('pointermove', move);
    element.addEventListener('pointerup', up);
    element.addEventListener('pointercancel', cancel);
    element.addEventListener('wheel', wheel, { passive: false });
    element.addEventListener('contextmenu', menu);
    element.addEventListener('keydown', key);
    element.addEventListener('paste', paste);
    element.addEventListener('focus', focus);
    element.addEventListener('blur', blur);
    if (document.activeElement === element) focus();
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('pointerdown', down);
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', up);
      element.removeEventListener('pointercancel', cancel);
      element.removeEventListener('wheel', wheel);
      element.removeEventListener('contextmenu', menu);
      element.removeEventListener('keydown', key);
      element.removeEventListener('paste', paste);
      element.removeEventListener('focus', focus);
      element.removeEventListener('blur', blur);
      if (document.activeElement === element) blur();
      setFocused(false);
    };
  }, [box, enabled]);

  return { focused: enabled && focused };
}

const buttonOf = (button: number) => {
  const named = pointerButton(button);
  return named === 'left' ? {} : { button: named };
};
