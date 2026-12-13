// Magnification belongs to this viewer. The Host still sees the Block's actual size.
// The canvas, the Mac's layer and hit testing all use the same picture rectangle.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { type Point, pictureFraction } from './input';
import type { Placed } from './letterbox';

type View = { scale: number; centre: Point };
const FIT: View = { scale: 1, centre: { x: 0.5, y: 0.5 } };
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const middle = (fit: Placed) => ({ x: fit.left + fit.width / 2, y: fit.top + fit.height / 2 });

/** The picture is centred on an axis until it fills that axis. Beyond that, keep both edges outside the box. */
export function magnify(fit: Placed, view: View): Placed {
  if (view.scale === 1) return fit;
  const width = fit.width * view.scale;
  const height = fit.height * view.scale;
  const at = middle(fit);
  const start = (half: number, length: number, centre: number) =>
    length < half * 2 ? half - length / 2 : clamp(half - length * centre, 2 * half - length, 0);
  return { width, height, left: start(at.x, width, view.centre.x), top: start(at.y, height, view.centre.y) };
}

/** Keep the point under the fingers in place while the fingers move apart or together. */
export function moveView(fit: Placed, view: View, from: Point, to: Point, factor = 1): View {
  if (!Number.isFinite(factor)) return view;
  const scale = clamp(view.scale * factor, 1, 4);
  if (scale === 1) return FIT;
  const anchor = pictureFraction(from, magnify(fit, view), true);
  if (!anchor) return view;
  const mid = middle(fit);
  const centre = {
    x: anchor.x + (mid.x - to.x) / (fit.width * scale),
    y: anchor.y + (mid.y - to.y) / (fit.height * scale),
  };
  // Store the clamped centre so dragging back from an edge moves immediately.
  return { scale, centre: pictureFraction(mid, magnify(fit, { scale, centre }), true) ?? FIT.centre };
}

function gesture(points: Map<number, Point>) {
  const [a, b] = points.values();
  return b
    ? { at: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: Math.hypot(a.x - b.x, a.y - b.y) }
    : { at: a, span: 0 };
}

export function useScreenZoom(box: RefObject<HTMLElement | null>, fit: Placed | undefined, viewOnly: boolean, resizing = false) {
  const [view, setView] = useState(FIT);
  const zoomed = useRef(false);
  zoomed.current = view.scale > 1;
  const ready = !!fit && fit.width > 0 && fit.height > 0;
  useEffect(() => {
    if (!ready && !resizing) setView(FIT);
  }, [ready, resizing]);
  const setScale = useCallback((scale: number) => {
    if (resizing && Number.isFinite(scale)) {
      setView((was) => scale <= 1 ? FIT : { ...was, scale: Math.min(4, scale) });
      return;
    }
    if (!viewOnly || !fit) return;
    const point = middle(fit);
    setView((was) => moveView(fit, was, point, point, scale / was.scale));
  }, [fit, viewOnly, resizing]);

  // Release all gestures at the boundary with Control or when the picture changes size.
  // While controlling, the existing input handler owns the picture, including two-finger scroll.
  const left = fit?.left, top = fit?.top, width = fit?.width, height = fit?.height;
  useLayoutEffect(() => {
    const target = box.current;
    if (!target || !viewOnly || !width || !height || left == null || top == null) return;
    const picture = { width, height, left, top };
    const centre = middle(picture);
    const pointers = new Map<number, Point>();
    const offset = (event: MouseEvent) => {
      const rect = target.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const overlay = (event: Event) => event.target instanceof Element && event.target.closest('[data-screen-over]');
    const down = (event: PointerEvent) => {
      if (event.button !== 0 || pointers.size >= 2 || overlay(event)) return;
      pointers.set(event.pointerId, offset(event));
      target.setPointerCapture?.(event.pointerId);
    };
    const move = (event: PointerEvent) => {
      if (!pointers.has(event.pointerId)) return;
      const before = gesture(pointers);
      pointers.set(event.pointerId, offset(event));
      const after = gesture(pointers);
      const factor = before.span > 2 && after.span > 2 ? after.span / before.span : 1;
      setView((was) => moveView(picture, was, before.at, after.at, factor));
    };
    const end = (event: PointerEvent) => pointers.delete(event.pointerId);
    const clear = () => pointers.clear();
    const twice = (event: MouseEvent) => {
      if (overlay(event)) return;
      event.preventDefault();
      const at = offset(event);
      setView((was) => was.scale > 1 ? FIT : moveView(picture, was, at, at, 2));
    };
    const wheel = (event: WheelEvent) => {
      if (overlay(event) || (!event.ctrlKey && !zoomed.current)) return;
      event.preventDefault();
      const point = offset(event);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? centre.y * 2 : 1;
      const x = event.deltaX * unit, y = event.deltaY * unit;
      if (event.ctrlKey) setView((was) => moveView(picture, was, point, point, Math.exp(-y / 200)));
      else setView((was) => moveView(picture, was, centre, { x: centre.x - x, y: centre.y - y }));
    };
    const key = (event: KeyboardEvent) => {
      if (event.target !== target || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      const to = { ...centre };
      switch (event.key) {
        case 'ArrowLeft': to.x += centre.x / 2; break;
        case 'ArrowRight': to.x -= centre.x / 2; break;
        case 'ArrowUp': to.y += centre.y / 2; break;
        case 'ArrowDown': to.y -= centre.y / 2; break;
        case 'Escape': case '0': setView(FIT); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (to.x !== centre.x || to.y !== centre.y) setView((was) => moveView(picture, was, centre, to));
    };
    target.addEventListener('pointerdown', down);
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
    target.addEventListener('lostpointercapture', end);
    target.addEventListener('dblclick', twice);
    target.addEventListener('wheel', wheel, { passive: false });
    target.addEventListener('keydown', key);
    window.addEventListener('blur', clear);
    return () => {
      target.removeEventListener('pointerdown', down);
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
      target.removeEventListener('lostpointercapture', end);
      target.removeEventListener('dblclick', twice);
      target.removeEventListener('wheel', wheel);
      target.removeEventListener('keydown', key);
      window.removeEventListener('blur', clear);
    };
  }, [box, viewOnly, width, height, left, top]);

  return { scale: view.scale, setScale, placed: fit ? magnify(fit, view) : undefined };
}
