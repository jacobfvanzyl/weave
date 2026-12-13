import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMockController } from '@/app/use-mock-controller';
import { AppShell } from '@/components/app-shell';
import { useMacShell } from './shell';

const native = vi.hoisted(() => ({
  permission: vi.fn(async () => 'denied'),
  notify: vi.fn(),
  action: vi.fn(async (_callback: (response: { actionId: string; notification: { extra: { item: string } } }) => void) =>
    ({ unregister() {} })),
}));
vi.mock('./routes', async (original) => ({
  ...await original<typeof import('./routes')>(), inShell: () => false, onMac: () => true,
}));
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: async () => false, requestPermission: native.permission,
  onAction: native.action, sendNotification: native.notify,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => {} }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ show: async () => {}, unminimize: async () => {}, setFocus: async () => {} }),
}));

function Mac({ arrived }: { arrived: boolean }) {
  const { model, actions } = useMockController('inbox');
  const items = model.inbox!.items.filter((item) => arrived || item.id !== 'second');
  const controller = { model: { ...model, inbox: { current: true, items } }, actions };
  useMacShell(controller);
  return <AppShell controller={controller} />;
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it('opens the request from Home with Mac notifications denied', async () => {
  const { rerender } = render(<Mac arrived={false} />);
  rerender(<Mac arrived />);
  await waitFor(() => expect(native.permission).toHaveBeenCalledOnce());
  expect(native.notify).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Permission 2/ }));
  await waitFor(() => expect(document.activeElement?.getAttribute('data-request-id')).toBe('focus-permission'));
});

it('alerts once with only an opaque item reference and handles the tap without answering', async () => {
  native.permission.mockResolvedValueOnce('granted');
  const { rerender } = render(<Mac arrived={false} />);
  rerender(<Mac arrived />);
  rerender(<Mac arrived />);
  await waitFor(() => expect(native.notify).toHaveBeenCalledOnce());
  expect(native.notify.mock.calls[0][0]).toEqual({
    title: 'Weave', body: 'A permission request is waiting.', extra: { item: 'second' },
  });
  act(() => native.action.mock.calls[0][0]({ actionId: 'tap', notification: native.notify.mock.calls[0][0] }));
  await waitFor(() => expect(document.activeElement?.getAttribute('data-request-id')).toBe('focus-permission'));
  expect(screen.getAllByRole('group', { name: 'Permission request' })).toHaveLength(2);
});
