import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it } from 'vitest';
import type { ScreenInputMessage } from './input';
import type { Placed } from './letterbox';
import { useScreenInput } from './use-screen-input';

// The test environment lays nothing out: the Block's corner is at 0, 0, so client points are the Block's.
const PLACED: Placed = { left: 0, top: 0, width: 200, height: 100 };

function Block({ enabled, sent, leave }: { enabled: boolean; sent: ScreenInputMessage[]; leave?(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const { focused } = useScreenInput(box, { enabled, placed: PLACED, send: (message) => sent.push(message), onEscape: leave });
  return <div ref={box} tabIndex={0} aria-label='Window' role='application' data-focused={focused || undefined}><p data-screen-over>Notice</p></div>;
}

const pointer = (type: string, init: PointerEventInit) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', ...init });

describe('a screen Block’s input', () => {
  it('takes the keyboard while in control and sends presses as fractions of the picture', () => {
    const sent: ScreenInputMessage[] = [];
    render(<Block enabled sent={sent} />);
    const box = screen.getByRole('application', { name: 'Window' });
    act(() => {
      box.dispatchEvent(pointer('pointerdown', { clientX: 50, clientY: 25, button: 0 }));
      box.dispatchEvent(pointer('pointerup', { clientX: 50, clientY: 25, button: 0 }));
    });
    expect(document.activeElement).toBe(box);
    expect(box.dataset.focused).toBe('true');
    expect(sent).toEqual([
      { pointer: { action: 'down', x: 0.25, y: 0.25, clicks: 1 } },
      { pointer: { action: 'up', x: 0.25, y: 0.25, clicks: 1 } },
    ]);
  });

  it('counts a quick second press in the same place as a double click, and names the other buttons', () => {
    const sent: ScreenInputMessage[] = [];
    render(<Block enabled sent={sent} />);
    const box = screen.getByRole('application', { name: 'Window' });
    act(() => {
      for (const _ of [1, 2]) {
        box.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 50, button: 0 }));
        box.dispatchEvent(pointer('pointerup', { clientX: 100, clientY: 50, button: 0 }));
      }
      box.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 50, button: 2, shiftKey: true }));
      box.dispatchEvent(pointer('pointerup', { clientX: 100, clientY: 50, button: 2, shiftKey: true }));
    });
    const presses = sent.filter((message) => 'pointer' in message && message.pointer.action === 'down');
    expect(presses).toEqual([
      { pointer: { action: 'down', x: 0.5, y: 0.5, clicks: 1 } },
      { pointer: { action: 'down', x: 0.5, y: 0.5, clicks: 2 } },
      { pointer: { action: 'down', x: 0.5, y: 0.5, button: 'right', clicks: 1, modifiers: ['shift'] } },
    ]);
    // The page's own menu doesn't cover a right click.
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    box.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
  });

  it('scrolls by the wheel, as fractions of the picture, and types keys while it has the keyboard', () => {
    const sent: ScreenInputMessage[] = [];
    render(<Block enabled sent={sent} />);
    const box = screen.getByRole('application', { name: 'Window' });
    act(() => box.focus());
    sent.length = 0;
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 25 });
    // The test environment's wheel events take no position of their own.
    Object.defineProperties(wheel, { clientX: { value: 100 }, clientY: { value: 50 } });
    act(() => {
      box.dispatchEvent(wheel);
      box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'h', code: 'KeyH' }));
      box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }));
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(sent).toEqual([
      { scroll: { x: 0.5, y: 0.5, dx: 0, dy: 0.25 } },
      { text: { text: 'h' } },
      { key: { action: 'press', code: 'Enter' } },
    ]);
  });

  it('lets go when it loses the keyboard, and leaves what’s drawn over the picture alone', () => {
    const sent: ScreenInputMessage[] = [];
    render(<><Block enabled sent={sent} /><button type='button'>Elsewhere</button></>);
    const box = screen.getByRole('application', { name: 'Window' });
    act(() => {
      box.dispatchEvent(pointer('pointerdown', { clientX: 20, clientY: 20, button: 0 }));
      screen.getByRole('button', { name: 'Elsewhere' }).focus();
    });
    expect(sent).toEqual([
      { pointer: { action: 'down', x: 0.1, y: 0.2, clicks: 1 } },
      // Release a held button before the Host stops accepting input from this stream.
      { pointer: { action: 'up', x: 0.1, y: 0.2, clicks: 1 } },
    ]);
    sent.length = 0;
    act(() => screen.getByText('Notice').dispatchEvent(pointer('pointerdown', { clientX: 20, clientY: 20, button: 0 })));
    expect(sent).toEqual([]);
  });

  it('sends nothing while the Host doesn’t pass input', () => {
    const sent: ScreenInputMessage[] = [];
    render(<Block enabled={false} sent={sent} />);
    const box = screen.getByRole('application', { name: 'Window' });
    act(() => {
      box.focus();
      box.dispatchEvent(pointer('pointerdown', { clientX: 50, clientY: 25, button: 0 }));
      box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a', code: 'KeyA' }));
    });
    expect(sent).toEqual([]);
    expect(box.dataset.focused).toBeUndefined();
  });

  it('reserves Escape for releasing control and ignores a composing Return', () => {
    const sent: ScreenInputMessage[] = [];
    let left = false;
    render(<Block enabled sent={sent} leave={() => { left = true; }} />);
    const box = screen.getByRole('application', { name: 'Window' });
    act(() => {
      box.focus();
      box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, isComposing: true, key: 'Enter', code: 'Enter' }));
      box.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape', code: 'Escape' }));
    });
    expect(left).toBe(true);
    expect(sent).toEqual([]);
  });
});
