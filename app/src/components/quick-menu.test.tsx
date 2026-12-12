import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runShellCommand } from '@/app/commands';
import * as platforms from '@/app/platform';
import { useMockController } from '@/app/use-mock-controller';
import { useQuickMenu } from '@/app/use-quick-menu';
import { AppShell } from './app-shell';

function Workspace({ offline = false, unpaired = false }) {
  const { model, ...rest } = useMockController('list');
  const hosts = offline ? model.hosts.map((host) => ({ ...host, status: 'unreachable' as const })) : model.hosts;
  return <AppShell controller={{ ...rest, model: { ...model, hosts, dispatcher: unpaired ? undefined : model.dispatcher } }} />;
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('the optional menu bar item', () => {
  it('keeps this device setting out of shells without a status menu', () => {
    render(<Workspace />);
    act(() => { runShellCommand('settings.open'); });
    expect(screen.getByText('Larger text')).toBeVisible();
    expect(screen.queryByText('Show Weave in the menu bar')).toBeNull();
  });

  it('starts off, mirrors waiting work without sending titles, and removes unavailable commands', async () => {
    const user = userEvent.setup();
    const update = vi.fn<NonNullable<platforms.Platform['quickMenu']>>().mockResolvedValue();
    vi.spyOn(platforms, 'platform').mockReturnValue({ ...platforms.platform(), quickMenu: update });
    const first = render(<Workspace />);
    expect(update).toHaveBeenCalledWith(null);
    first.rerender(<Workspace offline />);
    first.rerender(<Workspace />);
    expect(update).toHaveBeenCalledTimes(1);
    act(() => { runShellCommand('settings.open'); });
    const toggle = () => screen.getByRole('checkbox', { name: /Show Weave in the menu bar/ });
    expect(toggle()).not.toBeChecked();
    await user.click(toggle());
    expect(toggle()).toBeChecked();
    expect(runShellCommand('work.waiting')).toBe(false);
    const active = { paired: true, waiting: expect.any(Number), canStart: true, canWorktree: true };
    expect(update).toHaveBeenLastCalledWith(active);
    expect(update.mock.lastCall?.[0]?.waiting).toBeGreaterThan(0);
    first.rerender(<Workspace />);
    expect(update).toHaveBeenCalledTimes(2);
    first.rerender(<Workspace offline />);
    expect(update).toHaveBeenLastCalledWith({ paired: true, waiting: 0, canStart: false, canWorktree: false });
    first.rerender(<Workspace unpaired />);
    expect(update).toHaveBeenLastCalledWith({ paired: false, waiting: 0, canStart: false, canWorktree: false });
    first.unmount();
    render(<Workspace />);
    expect(update).toHaveBeenLastCalledWith(active);
    act(() => { runShellCommand('settings.open'); });
    expect(toggle()).toBeChecked();
    await user.click(toggle());
    expect(update).toHaveBeenLastCalledWith(null);
    expect(localStorage.getItem('weave.quickMenu')).toBeNull();
  });

  it('recovers after an update fails and ignores a late error from the previous status', async () => {
    let reject!: () => void;
    const update = vi.fn<NonNullable<platforms.Platform['quickMenu']>>().mockResolvedValue()
      .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
      .mockRejectedValueOnce(new Error('menu unavailable'));
    const { result } = renderHook(() => useQuickMenu(update, { paired: true, waiting: 1, canStart: true, canWorktree: false }));
    act(() => result.current?.setEnabled(true));
    await waitFor(() => expect(result.current?.failed).toBe(true));
    act(() => result.current?.setEnabled(false));
    await waitFor(() => expect(result.current?.failed).toBe(false));
    await act(async () => reject());
    expect(result.current?.failed).toBe(false);
  });
});
