import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { watchSoftKeyboard } from './app/use-soft-keyboard';

describe('mobile viewport', () => {
  it('allows pinch zoom and preserves the safe area', async () => {
    const html = await readFile(resolve(process.cwd(), 'index.html'), 'utf8');
    const document = new DOMParser().parseFromString(html, 'text/html');
    const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');

    expect(viewport?.content).toContain('viewport-fit=cover');
    expect(viewport?.content).toContain('initial-scale=1.0');
    expect(viewport?.content).not.toMatch(/maximum-scale|minimum-scale|user-scalable=no/);
  });

  it('distinguishes pinch zoom from a keyboard and never resets the pan while zoomed', () => {
    const root = document.documentElement;
    const viewport = Object.assign(new EventTarget(), { height: 400, scale: 2, offsetTop: 130 });
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('navigator', { maxTouchPoints: 5 });
    vi.stubGlobal('visualViewport', viewport);
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const stop = watchSoftKeyboard();
    try {
      expect(root).not.toHaveAttribute('data-keyboard');
      viewport.height = 240;
      viewport.dispatchEvent(new Event('resize'));
      expect(root.style.getPropertyValue('--app-height')).toBe('480px');
      expect(scroll).not.toHaveBeenCalled();
      viewport.scale = 1;
      viewport.height = 480;
      viewport.dispatchEvent(new Event('scroll'));
      expect(scroll).toHaveBeenCalledWith(0, 0);
      viewport.height = 800;
      viewport.dispatchEvent(new Event('resize'));
      expect(root.style.getPropertyValue('--app-height')).toBe('');
    } finally {
      stop();
      scroll.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
