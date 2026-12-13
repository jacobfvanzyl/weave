import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { LayerPlace } from './layer';
import { useLayerPlace } from './use-layer-place';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('keeps the native picture out of a readout that wraps after placement has settled', async () => {
  const observed = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private resize: () => void) {}
    observe(target: Element) { observed.set(target, this.resize); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() {
      for (const [node, callback] of observed) if (callback === this.resize) observed.delete(node);
    }
  });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => frames.push(draw));
  const settle = () => {
    for (let i = 0; i < 25 && frames.length; i++) frames.shift()?.(i * 16);
    expect(frames).toHaveLength(0);
  };
  const view = document.createElement('div');
  document.body.append(view);
  view.getBoundingClientRect = () => new DOMRect(0, 0, 360, 250);
  const box = { current: view };
  const places: LayerPlace[] = [];
  const layer = { place: (place: LayerPlace) => places.push(place), close() {} };
  const { unmount } = renderHook(() => useLayerPlace(layer, box, { left: 0, top: 0, width: 360, height: 250 }));
  settle();
  const meter = document.createElement('p');
  meter.dataset.screenOver = '';
  meter.textContent = '9.8 ms';
  let height = 18;
  meter.getBoundingClientRect = () => new DOMRect(0, 250 - height, 360, height);
  await act(async () => { view.append(meter); });
  settle();
  expect(places.at(-1)?.pieces).toEqual([{ x: 0, y: 0, width: 360, height: 232 }]);

  // Only the text node changed. The viewport, the Block and the frame did not resize.
  const count = places.length;
  height = 36;
  await act(async () => {
    if (meter.firstChild) meter.firstChild.nodeValue = '102.3 ms';
    observed.get(meter)?.();
  });
  settle();
  expect(places.at(-1)?.pieces).toEqual([{ x: 0, y: 0, width: 360, height: 214 }]);
  observed.get(meter)?.();
  settle();
  expect(places).toHaveLength(count + 1);
  await act(async () => { meter.remove(); });
  settle();
  expect(observed.has(meter)).toBe(false);
  expect(places.at(-1)?.pieces).toEqual([{ x: 0, y: 0, width: 360, height: 250 }]);
  unmount();
  expect(observed.size).toBe(0);
});
