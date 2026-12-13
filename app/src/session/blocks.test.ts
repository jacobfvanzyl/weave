import { describe, expect, it } from 'vitest';
import { appBlock, desktopBlock, screenBlock, screenOf, screenSource } from './blocks';

describe('an App Block points at exactly one assigned window', () => {
  const window = { id: 71, pid: 32, title: 'Draft', app: 'Notes', width: 980, height: 700, scale: 2, onScreen: true };

  it('distinguishes a fresh choice from replay of a saved layout or an ordinary Screen', () => {
    const block = appBlock(window, 'same');
    const saved = screenSource('mac', block);
    expect(screenOf(block)).toEqual({ window: 71, pid: 32, title: 'Draft', app: 'Notes', ownDisplay: true, binding: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(screenSource('mac', JSON.parse(JSON.stringify(block)))).toBe(saved);
    expect(screenSource('mac', appBlock(window, 'same'))).not.toBe(saved);
    expect(screenSource('mac', screenBlock(window, 'same'))).not.toBe(saved);
    expect(screenSource('other', block)).not.toBe(saved);
    expect(screenOf({ ...desktopBlock(), props: block.props })).toBeUndefined();
  });

  it.each([
    { window: 0 }, { window: 0x100000000 }, { window: -1 }, { window: 1.5 },
    { pid: 0 }, { pid: 0x80000000 }, { pid: undefined }, { pid: '32' },
    { binding: '' }, { binding: 'g'.repeat(32) }, { binding: 'A'.repeat(32) },
    { binding: 'a'.repeat(33) }, { binding: undefined }, { title: null }, { app: [] },
    { desktop: true }, { ownDisplay: false }, { bundleId: 3 },
  ])('never falls back to another kind of capture for %j', (invalid) => {
    const block = appBlock(window);
    const changed = { ...block, props: { ...block.props, ...invalid } };
    expect(screenOf(changed)).toBeUndefined();
    expect(screenSource('mac', changed)).toBeUndefined();
  });
});
