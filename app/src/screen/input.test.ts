import { describe, expect, it } from 'vitest';
import { type ScreenInputMessage, TAP_TIME, TouchInput, keyMessage, modifiersOf, pictureFraction, pointerButton, wheelDistance } from './input';

// A picture 200 by 100 CSS pixels, with bars of 50 to its left and right in a Block 300 wide.
const PLACED = { left: 50, top: 0, width: 200, height: 100 };

const key = (init: Partial<KeyboardEvent>) => ({
  key: '', code: '', repeat: false, isComposing: false, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...init,
});
const keepsNone = () => false;

describe('where on the picture a point is', () => {
  it('is a fraction of the picture, from its top left', () => {
    expect(pictureFraction({ x: 50, y: 0 }, PLACED)).toEqual({ x: 0, y: 0 });
    expect(pictureFraction({ x: 150, y: 25 }, PLACED)).toEqual({ x: 0.5, y: 0.25 });
    expect(pictureFraction({ x: 250, y: 100 }, PLACED)).toEqual({ x: 1, y: 1 });
  });

  it('is nowhere in the bars around it, unless a drag that left it asks for its edge', () => {
    expect(pictureFraction({ x: 20, y: 50 }, PLACED)).toBeUndefined();
    expect(pictureFraction({ x: 20, y: 50 }, PLACED, true)).toEqual({ x: 0, y: 0.5 });
    expect(pictureFraction({ x: 400, y: -30 }, PLACED, true)).toEqual({ x: 1, y: 0 });
    expect(pictureFraction({ x: 100, y: 50 }, undefined)).toBeUndefined();
    expect(pictureFraction({ x: 100, y: 50 }, { left: 0, top: 0, width: 0, height: 0 })).toBeUndefined();
  });
});

describe('buttons, modifiers and the wheel', () => {
  it('names buttons and modifiers as the Mac does', () => {
    expect([0, 1, 2, 3].map(pointerButton)).toEqual(['left', 'middle', 'right', 'left']);
    expect(modifiersOf({ shiftKey: true, ctrlKey: true, altKey: true, metaKey: true })).toEqual(['shift', 'control', 'option', 'command']);
    expect(modifiersOf({ shiftKey: false, ctrlKey: false, altKey: false, metaKey: false })).toEqual([]);
  });

  it('turns a wheel’s pixels, lines and pages into fractions of the picture, down positive', () => {
    expect(wheelDistance({ deltaX: 0, deltaY: 50, deltaMode: 0 }, PLACED)).toEqual({ dx: 0, dy: 0.5 });
    expect(wheelDistance({ deltaX: -20, deltaY: 0, deltaMode: 0 }, PLACED)).toEqual({ dx: -0.1, dy: 0 });
    expect(wheelDistance({ deltaX: 0, deltaY: 3, deltaMode: 1 }, PLACED)).toEqual({ dx: 0, dy: 0.48 });
    expect(wheelDistance({ deltaX: 0, deltaY: -1, deltaMode: 2 }, PLACED)).toEqual({ dx: 0, dy: -1 });
  });
});

describe('keys', () => {
  it('sends a character typed without Command or Control as text, as this keyboard typed it', () => {
    expect(keyMessage(key({ key: 'a', code: 'KeyA' }), keepsNone)).toEqual({ text: { text: 'a' } });
    expect(keyMessage(key({ key: 'A', code: 'KeyA', shiftKey: true }), keepsNone)).toEqual({ text: { text: 'A' } });
    // Option's characters, and a layout's own: the character, not the key.
    expect(keyMessage(key({ key: 'é', code: 'KeyE', altKey: true }), keepsNone)).toEqual({ text: { text: 'é' } });
    expect(keyMessage(key({ key: 'z', code: 'KeyY' }), keepsNone)).toEqual({ text: { text: 'z' } });
    expect(keyMessage(key({ key: ' ', code: 'Space' }), keepsNone)).toEqual({ text: { text: ' ' } });
  });

  it('sends any other key by its place, with what’s held, and says when it repeats', () => {
    expect(keyMessage(key({ key: 'Enter', code: 'Enter' }), keepsNone)).toEqual({ key: { action: 'press', code: 'Enter' } });
    expect(keyMessage(key({ key: 'c', code: 'KeyC', metaKey: true }), keepsNone)).toEqual({ key: { action: 'press', code: 'KeyC', modifiers: ['command'] } });
    expect(keyMessage(key({ key: 'a', code: 'KeyA', ctrlKey: true }), keepsNone)).toEqual({ key: { action: 'press', code: 'KeyA', modifiers: ['control'] } });
    expect(keyMessage(key({ key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true, repeat: true }), keepsNone))
      .toEqual({ key: { action: 'press', code: 'ArrowLeft', repeat: true, modifiers: ['shift'] } });
    expect(keyMessage(key({ key: 'Backspace', code: 'Backspace' }), keepsNone)).toEqual({ key: { action: 'press', code: 'Backspace' } });
  });

  it('sends nothing for a modifier alone, a key being composed, or one the app keeps', () => {
    expect(keyMessage(key({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }), keepsNone)).toBeUndefined();
    expect(keyMessage(key({ key: 'Meta', code: 'MetaLeft', metaKey: true }), keepsNone)).toBeUndefined();
    expect(keyMessage(key({ key: 'Dead', code: 'KeyE', altKey: true }), keepsNone)).toBeUndefined();
    expect(keyMessage(key({ key: 'a', code: 'KeyA', isComposing: true }), keepsNone)).toBeUndefined();
    expect(keyMessage(key({ key: 't', code: 'KeyT', metaKey: true }), (event) => event.metaKey && event.code === 'KeyT')).toBeUndefined();
  });
});

describe('touches', () => {
  const touched = () => {
    const sent: ScreenInputMessage[] = [];
    return { sent, touch: new TouchInput((message) => sent.push(message)) };
  };

  it('clicks where a finger tapped', () => {
    const { sent, touch } = touched();
    touch.down(1, { x: 150, y: 50 }, PLACED, 0);
    touch.move(1, { x: 153, y: 52 }, PLACED);
    touch.up(1, { x: 153, y: 52 }, PLACED, 120);
    expect(sent).toEqual([
      { pointer: { action: 'down', x: 0.5, y: 0.5, clicks: 1 } },
      { pointer: { action: 'up', x: 0.5, y: 0.5, clicks: 1 } },
    ]);
  });

  it('drags from where a finger that moves touched', () => {
    const { sent, touch } = touched();
    touch.down(1, { x: 50, y: 0 }, PLACED, 0);
    touch.move(1, { x: 150, y: 50 }, PLACED);
    touch.move(1, { x: 400, y: 50 }, PLACED);
    touch.up(1, { x: 400, y: 50 }, PLACED, 2000);
    expect(sent).toEqual([
      { pointer: { action: 'down', x: 0, y: 0, clicks: 1 } },
      { pointer: { action: 'move', x: 0.5, y: 0.5 } },
      { pointer: { action: 'move', x: 1, y: 0.5 } },
      { pointer: { action: 'up', x: 1, y: 0.5, clicks: 1 } },
    ]);
  });

  it('maps a quick second and third tap near the first to Mac click counts', () => {
    const { sent, touch } = touched();
    for (const [x, time] of [[150, 0], [146, 100], [150, 250], [185, 370], [185, 1900]]) {
      touch.down(1, { x, y: 50 }, PLACED, time);
      touch.up(1, { x, y: 50 }, PLACED, time + 30);
    }
    expect(sent.map((event) => 'pointer' in event ? event.pointer.clicks : undefined))
      .toEqual([1, 1, 2, 2, 3, 3, 1, 1, 1, 1]);
  });

  it('retains the original drag when another finger briefly touches the screen', () => {
    const { sent, touch } = touched();
    touch.down(1, { x: 50, y: 50 }, PLACED, 0);
    touch.move(1, { x: 150, y: 50 }, PLACED);
    touch.down(2, { x: 200, y: 50 }, PLACED, 50);
    touch.up(2, { x: 200, y: 50 }, PLACED, 90);
    touch.up(1, { x: 150, y: 50 }, PLACED, 170);
    expect(sent).toEqual([
      { pointer: { action: 'down', x: 0, y: 0.5, clicks: 1 } },
      { pointer: { action: 'move', x: 0.5, y: 0.5 } },
      { pointer: { action: 'up', x: 0.5, y: 0.5, clicks: 1 } },
    ]);
  });

  it('scrolls with two fingers by how far their middle moves, and clicks nothing', () => {
    const { sent, touch } = touched();
    touch.down(1, { x: 100, y: 60 }, PLACED, 0);
    touch.down(2, { x: 200, y: 60 }, PLACED, 10);
    // Both move up 20: a fifth of the picture, showing what is below.
    touch.move(1, { x: 100, y: 40 }, PLACED);
    touch.move(2, { x: 200, y: 40 }, PLACED);
    touch.up(1, { x: 100, y: 40 }, PLACED, 100);
    touch.up(2, { x: 200, y: 40 }, PLACED, 110);
    expect(sent).toEqual([
      { scroll: { x: 0.5, y: 0.6, dx: 0, dy: 0, phase: 'began' } },
      { scroll: { x: 0.5, y: 0.5, dx: -0, dy: 0.1, phase: 'changed' } },
      { scroll: { x: 0.5, y: 0.4, dx: -0, dy: 0.1, phase: 'changed' } },
      // The middle is the finger left once the other lifts.
      { scroll: { x: 0.75, y: 0.4, dx: 0, dy: 0, phase: 'ended' } },
    ]);
  });

  it('sends nothing for a finger held too long, or a tap in the bars', () => {
    const { sent, touch } = touched();
    touch.down(1, { x: 150, y: 50 }, PLACED, 0);
    touch.up(1, { x: 150, y: 50 }, PLACED, TAP_TIME + 1);
    touch.down(2, { x: 10, y: 50 }, PLACED, 1000);
    touch.up(2, { x: 10, y: 50 }, PLACED, 1050);
    expect(sent).toEqual([]);
  });

  it('lets go of a drag the system took back', () => {
    const { sent, touch } = touched();
    touch.down(1, { x: 50, y: 0 }, PLACED, 0);
    touch.move(1, { x: 150, y: 50 }, PLACED);
    touch.cancel(1, PLACED);
    expect(sent.at(-1)).toEqual({ pointer: { action: 'up', x: 0.5, y: 0.5, clicks: 1 } });
  });
});
