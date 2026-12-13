import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AppController } from '@/app/app-controller';
import { usePush } from './push';

const native = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  listen: vi.fn(async (_name: string, _read: () => void) => () => {}),
  open: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }));
vi.mock('./routes', () => ({ onIos: () => true }));
vi.mock('@/app/open-thread', () => ({ requestOpenInbox: native.open }));

it('routes a cold tap to the inbox, asks only on Enable and withdraws permission changes', async () => {
  const updatePush = vi.fn();
  const controller = { model: { canRegisterPush: true }, actions: { updatePush } } as unknown as AppController;
  const device = { topic: 'com.veezee.weave', environment: 'sandbox' };
  native.invoke.mockResolvedValueOnce({ ...device, status: 'available', item: 'i-123' });
  const { result } = renderHook(() => usePush(controller));
  await waitFor(() => expect(result.current?.status).toBe('available'));
  expect(native.open).toHaveBeenCalledWith('i-123');
  expect(native.invoke).toHaveBeenLastCalledWith('check_push', { ask: false });
  expect(native.invoke).not.toHaveBeenCalledWith('check_push', { ask: true });
  result.current?.enable();
  expect(native.invoke).toHaveBeenLastCalledWith('check_push', { ask: true });
  const changed = native.listen.mock.calls[0]![1];
  native.invoke.mockResolvedValueOnce({ ...device, status: 'registered', token: 'abcd', item: 'weave://approve' });
  await act(async () => changed());
  expect(native.open).toHaveBeenCalledTimes(1);
  expect(updatePush).toHaveBeenLastCalledWith({ ...device, token: 'abcd' });
  native.invoke.mockResolvedValueOnce({ ...device, status: 'denied' });
  await act(async () => changed());
  expect(updatePush).toHaveBeenLastCalledWith(device);
  expect(result.current?.status).toBe('denied');
});
