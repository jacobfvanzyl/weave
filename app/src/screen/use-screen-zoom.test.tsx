import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it } from 'vitest';
import { type ScreenInputMessage, pictureFraction } from './input';
import { type Placed, letterbox } from './letterbox';
import { useScreenInput } from './use-screen-input';
import { magnify, moveView, useScreenZoom } from './use-screen-zoom';

const FIT = { left: 0, top: 0, width: 200, height: 100 };
const normal = { scale: 1, centre: { x: 0.5, y: 0.5 } };
const mid = { x: 100, y: 50 };

function View({ control = false, sent, fit = FIT }: { control?: boolean; sent: ScreenInputMessage[]; fit?: Placed | null }) {
  const box = useRef<HTMLDivElement>(null);
  const { scale, placed, setScale } = useScreenZoom(box, fit ?? undefined, !control);
  useScreenInput(box, { enabled: control, placed, send: (message) => sent.push(message), onEscape() {} });
  return <>
    <button onClick={() => setScale(2)}>Enlarge</button>
    <div ref={box} role='group' tabIndex={0} data-scale={scale}
      data-left={placed?.left} data-top={placed?.top} data-width={placed?.width}>
      <div data-screen-over>Notice</div>
    </div>
  </>;
}

const pointer = (box: HTMLElement, type: string, x: number, y: number, id = 1) =>
  box.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch', clientX: x, clientY: y }));

describe('view-only magnification', () => {
  it('keeps a small picture centred until it fills an axis and never reveals space beyond its edge', () => {
    const small = letterbox({ width: 200, height: 100 }, { width: 140, height: 100 }, 2);
    expect(magnify(small, normal)).toBe(small);
    expect(magnify(small, { scale: 2, centre: { x: 0, y: 1 } })).toEqual({ left: 30, top: 0, width: 140, height: 100 });
    const edge = moveView(small, normal, mid, { x: -500, y: -800 }, 8);
    expect(magnify(small, edge)).toEqual({ left: -80, top: -100, width: 280, height: 200 });
    const back = moveView(small, edge, mid, { x: 102, y: 52 });
    expect(magnify(small, back).left).toBeCloseTo(-78);
    expect(magnify(small, back).top).toBeCloseTo(-98);
    expect(moveView(small, back, mid, mid, 0.1)).toEqual(normal);
  });

  it('keeps the same point under the fingers as they spread and move', () => {
    const from = { x: 60, y: 40 };
    const to = { x: 90, y: 60 };
    const moved = moveView(FIT, normal, from, to, 2);
    expect(pictureFraction(to, magnify(FIT, moved))).toEqual(pictureFraction(from, FIT));
    expect(moveView(FIT, moved, mid, mid, Number.NaN)).toBe(moved);
  });

  it('can pinch, keep moving one finger, and cancel a gesture with no input reaching the Host', () => {
    const sent: ScreenInputMessage[] = [];
    render(<View sent={sent} />);
    const box = screen.getByRole('group');
    act(() => {
      pointer(box, 'pointerdown', 60, 50);
      pointer(box, 'pointerdown', 140, 50, 2);
      pointer(box, 'pointermove', 20, 50);
    });
    expect(box.dataset.scale).toBe('1.5');
    act(() => pointer(box, 'pointermove', 180, 50, 2));
    expect(box.dataset.scale).toBe('2');
    expect(Number(box.dataset.left)).toBeCloseTo(-100);
    act(() => {
      pointer(box, 'pointerup', 180, 50, 2);
      pointer(box, 'pointermove', 40, 50);
      pointer(box, 'pointercancel', 40, 50);
      pointer(box, 'pointermove', 99, 50);
    });
    expect(Number(box.dataset.left)).toBeCloseTo(-80);
    expect(sent).toHaveLength(0);
  });

  it('handles menu, wheel and keyboard changes locally and ignores overlaid messages', () => {
    render(<View sent={[]} />);
    const box = screen.getByRole('group');
    fireEvent.click(screen.getByRole('button', { name: 'Enlarge' }));
    expect(box.dataset.width).toBe('400');
    fireEvent.wheel(box, { deltaY: 10 });
    expect(Number(box.dataset.top)).toBeCloseTo(-60);
    fireEvent.keyDown(box, { key: 'ArrowRight' });
    expect(Number(box.dataset.left)).toBeCloseTo(-150);
    fireEvent.doubleClick(screen.getByText('Notice'));
    expect(box.dataset.width).toBe('400');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box.dataset.width).toBe('200');
    fireEvent.doubleClick(box, { clientX: 40, clientY: 20 });
    expect(Number(box.dataset.left)).toBeCloseTo(-40);
    fireEvent.doubleClick(box);
    expect(box.dataset.width).toBe('200');
  });

  it('ends a local drag when control starts, maps the next tap to the visible point and resets on disconnect', () => {
    const sent: ScreenInputMessage[] = [];
    const view = render(<View sent={sent} />);
    const box = screen.getByRole('group');
    fireEvent.click(screen.getByRole('button'));
    act(() => {
      pointer(box, 'pointerdown', 100, 40);
      pointer(box, 'pointermove', 180, 40);
    });
    view.rerender(<View sent={sent} control />);
    act(() => {
      pointer(box, 'pointerup', 180, 40);
      pointer(box, 'pointerdown', 80, 50);
      pointer(box, 'pointerup', 80, 50);
    });
    expect(sent).toEqual([
      { pointer: { action: 'down', x: 0.25, y: 0.5, clicks: 1 } },
      { pointer: { action: 'up', x: 0.25, y: 0.5, clicks: 1 } },
    ]);
    fireEvent.doubleClick(box);
    expect(box.dataset.width).toBe('400');
    view.rerender(<View sent={sent} fit={null} />);
    view.rerender(<View sent={sent} />);
    expect(box.dataset.width).toBe('200');
  });
});
