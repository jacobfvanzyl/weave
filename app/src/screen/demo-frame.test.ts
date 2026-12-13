import { describe, expect, it } from 'vitest';
import { demoWindowAt } from './demo-frame';

const notes = { id: 1, app: 'Notes' };
const calculator = { id: 2, app: 'Calculator' };

describe('the simulated desktop', () => {
  it('only targets the topmost window under the pointer, leaving the background inert', () => {
    const scene = { windows: [notes, calculator], size: { width: 1200, height: 800 }, tiled: false };
    expect(demoWindowAt(scene, { x: 0.5, y: 0.5 })).toBe(2);
    expect(demoWindowAt(scene, { x: 0.25, y: 0.5 })).toBe(1);
    expect(demoWindowAt(scene, { x: 0.2, y: 0.08 })).toBeUndefined();
  });

  it.each([{ width: 820, height: 1180 }, { width: 1440, height: 900 }])('targets an individual tile after a resize to $width × $height', (size) => {
    const scene = { windows: [notes, calculator], size, tiled: true };
    const center = (fraction: number) => size.width > size.height ? { x: fraction, y: 0.5 } : { x: 0.5, y: fraction };
    expect(demoWindowAt(scene, center(0.25))).toBe(1);
    expect(demoWindowAt(scene, center(0.75))).toBe(2);
    expect(demoWindowAt(scene, { x: 0.02, y: 0.02 })).toBeUndefined();
  });
});
