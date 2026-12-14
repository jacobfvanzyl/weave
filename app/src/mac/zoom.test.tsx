import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { loadFontSize } from '@/terminal/terminals';

vi.hoisted(() => vi.stubGlobal('isTauri', true));
afterAll(() => vi.unstubAllGlobals());

const zoom = vi.fn<(factor: number) => Promise<void>>();
const choose = (id: string) => act(async () => { await emit('menu', id); });

beforeEach(() => {
  history.replaceState(null, '', '/?mock=thread');
  mockWindows('main');
  zoom.mockReset().mockResolvedValue(undefined);
  mockIPC((command, args) => {
    if (command === 'plugin:webview|set_webview_zoom') {
      const { label, value } = args as { label: string; value: number };
      expect(label).toBe('main');
      return zoom(value);
    }
  }, { shouldMockEvents: true });
});

afterEach(() => {
  clearMocks();
  document.documentElement.style.removeProperty('--app-zoom');
  localStorage.clear();
  history.replaceState(null, '', '/');
});

describe('Mac app zoom', () => {
  it('scales the main webview by half an Electron level per menu action and resets exactly', async () => {
    render(<App />);
    await choose('view.zoomIn');
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(Math.sqrt(1.2)));
    await choose('view.zoomIn');
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(1.2));
    await choose('view.zoomOut');
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(Math.sqrt(1.2)));
    await choose('view.actualSize');
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(1));
    expect(zoom).toHaveBeenCalledTimes(4);
  });

  it('also accepts shifted and keypad plus without doubling the menu keys or taking terminal input', async () => {
    render(<App />);
    const press = (key: string, code: string, extra: KeyboardEventInit = {}) =>
      fireEvent.keyDown(window, { metaKey: true, key, code, ...extra });
    expect(press('=', 'Equal')).toBe(true);
    expect(press('≠', 'Equal', { altKey: true })).toBe(true);
    expect(press('+', 'NumpadAdd', { metaKey: false })).toBe(true);
    expect(press('+', 'NumpadAdd', { ctrlKey: true })).toBe(true);
    expect(press('+', 'Equal', { isComposing: true })).toBe(true);
    expect(press('+', 'Equal', { shiftKey: true })).toBe(false);
    expect(press('+', 'NumpadAdd')).toBe(false);
    await waitFor(() => expect(zoom).toHaveBeenCalledTimes(2));
    expect(zoom).toHaveBeenLastCalledWith(1.2);
  });

  it('restores the chosen scale before pairing on a new launch, including a return to Actual Size', async () => {
    const first = render(<App />);
    await choose('view.zoomIn');
    await act(async () => first.unmount());
    zoom.mockClear();
    history.replaceState(null, '', '/?mock=unpaired');
    const next = render(<App />);
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(Math.sqrt(1.2)));
    await choose('view.actualSize');
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(1));
    await act(async () => next.unmount());
    zoom.mockClear();
    render(<App />);
    await choose('view.zoomOut');
    await waitFor(() => expect(zoom).toHaveBeenLastCalledWith(1 / Math.sqrt(1.2)));
  });

  it('scales a dialog without running workspace commands behind it', async () => {
    render(<App />);
    await choose('settings.open');
    const dialog = await screen.findByRole('dialog');
    await choose('palette.open');
    await choose('view.zoomIn');
    expect(zoom).toHaveBeenCalledExactlyOnceWith(Math.sqrt(1.2));
    expect(screen.getAllByRole('dialog')).toEqual([dialog]);
  });

  it('runs the same View commands through the palette without changing terminal text', async () => {
    localStorage.setItem('weave.terminalFontSize', '18');
    render(<App />);
    await choose('palette.open');
    const query = await screen.findByRole('combobox', { name: 'Search work and commands' });
    fireEvent.change(query, { target: { value: '>zoom in' } });
    fireEvent.click(await screen.findByText('Zoom In'));
    await waitFor(() => expect(zoom).toHaveBeenCalledExactlyOnceWith(Math.sqrt(1.2)));
    expect(loadFontSize()).toBe(18);
  });

  it('ignores a broken preference and stops repeated presses at either end of the range', async () => {
    localStorage.setItem('weave.appZoom', '10000');
    render(<App />);
    for (let i = 0; i < 8; i++) await choose('view.zoomIn');
    expect(zoom).toHaveBeenCalledTimes(6);
    expect(zoom).toHaveBeenLastCalledWith(1.2 ** 3);
    for (let i = 0; i < 12; i++) await choose('view.zoomOut');
    expect(zoom).toHaveBeenCalledTimes(16);
    expect(zoom).toHaveBeenLastCalledWith(1.2 ** -2);
    await choose('view.zoomIn');
    expect(zoom).toHaveBeenLastCalledWith(1.2 ** -1.5);
  });

  it('still scales the current window when the preference cannot be written', async () => {
    render(<App />);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full'); });
    try {
      await choose('view.zoomIn');
      await choose('view.zoomIn');
      expect(write).toHaveBeenCalled();
      expect(zoom).toHaveBeenLastCalledWith(1.2);
    } finally {
      write.mockRestore();
    }
  });

  it('orders rapid presses and continues from the last scale the window accepted', async () => {
    let reject!: (error: Error) => void;
    zoom.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      render(<App />);
      await choose('view.zoomIn');
      await choose('view.zoomIn');
      expect(zoom).toHaveBeenCalledTimes(1);
      reject(new Error('unavailable'));
      await waitFor(() => expect(zoom).toHaveBeenCalledTimes(2));
      expect(zoom).toHaveBeenLastCalledWith(Math.sqrt(1.2));
      await choose('view.actualSize');
      expect(zoom).toHaveBeenLastCalledWith(1);
    } finally {
      warning.mockRestore();
    }
  });
});
