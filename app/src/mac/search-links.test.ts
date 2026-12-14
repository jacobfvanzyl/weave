import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppController } from '@/app/app-controller';
import { useMacShell } from './shell';

const shell = vi.hoisted(() => ({
  current: vi.fn<() => Promise<string[] | null>>(),
  listen: vi.fn<(callback: (urls: string[]) => void) => Promise<() => void>>(),
  show: vi.fn(async () => {}),
  dispose: vi.fn(),
}));
vi.mock('./routes', async (original) => ({
  ...await original<typeof import('./routes')>(), inShell: () => true, onMac: () => false,
}));
vi.mock('@tauri-apps/plugin-deep-link', () => ({ getCurrent: shell.current, onOpenUrl: shell.listen }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ show: shell.show, unminimize: async () => {}, setFocus: async () => {} }),
}));

const controller = { model: { threads: [] } } as unknown as AppController;
afterEach(() => vi.clearAllMocks());

describe('native search links', () => {
  it('reads a search on launch, handles it once and preserves a later one during cleanup', async () => {
    shell.current.mockResolvedValue(['weave://search?q=type%3Abot+is%3Awaiting']);
    shell.listen.mockResolvedValue(shell.dispose);
    const { result, unmount } = renderHook(() => useMacShell(controller));
    await waitFor(() => expect(result.current.searchRequest).toEqual({ query: 'type:bot is:waiting' }));
    const consumed = result.current.onSearchHandled;
    const deliver = shell.listen.mock.calls[0][0];
    act(() => deliver(['weave://search?q=%3E%20New%20Session']));
    expect(shell.show).toHaveBeenCalledTimes(1);
    act(() => deliver(['weave://search?q=is:pinned']));
    act(consumed);
    expect(result.current.searchRequest).toEqual({ query: 'is:pinned' });
    act(result.current.onSearchHandled);
    expect(result.current.searchRequest).toBeUndefined();
    expect(result.current.pairingOffer).toBeUndefined();
    unmount();
    await waitFor(() => expect(shell.dispose).toHaveBeenCalledOnce());
    act(() => deliver(['weave://search']));
    expect(shell.show).toHaveBeenCalledTimes(2);
  });

  it('does not let a slow startup read replace a link the running app already received', async () => {
    let complete!: (urls: string[]) => void;
    shell.current.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    shell.listen.mockResolvedValue(shell.dispose);
    const { result } = renderHook(() => useMacShell(controller));
    act(() => shell.listen.mock.calls[0][0](['weave://search?q=type:screen']));
    await act(async () => complete(['weave://search?q=old']));
    expect(result.current.searchRequest).toEqual({ query: 'type:screen' });
    expect(shell.show).toHaveBeenCalledOnce();
  });
});
