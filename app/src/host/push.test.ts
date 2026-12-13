import { expect, it, vi } from 'vitest';
import type { DispatcherConnection } from './dispatcher';
import { HOST_PROTOCOL, type RegisterPushRequest } from './protocol';
import { PushRegistration } from './push';

const device = { topic: 'com.veezee.weave', environment: 'sandbox' } as const;
function paired(supports = true) {
  const request = vi.fn(async (_method: string, _registration: RegisterPushRequest) => ({}));
  const features = supports ? [HOST_PROTOCOL.dispatcher.features.push] : [];
  return { request, connection: { request, hello: { features } } as unknown as DispatcherConnection };
}

it('sends the current token only after pairing and only to a capable Dispatcher', async () => {
  const push = new PushRegistration();
  const older = paired(false);
  push.update({ ...device, token: 'aabb' });
  push.connect(older.connection);
  expect(older.request).not.toHaveBeenCalled();
  const current = paired();
  push.connect(current.connection);
  expect(current.request).toHaveBeenCalledWith('push/register', { ...device, token: 'aabb' });
  push.update({ ...device, token: 'ccdd' });
  push.update(device);
  await vi.waitFor(() => expect(current.request).toHaveBeenCalledTimes(2));
  expect(current.request).toHaveBeenLastCalledWith('push/register', device);
  push.disconnect();
  const next = paired();
  push.connect(next.connection);
  expect(next.request).toHaveBeenCalledWith('push/register', device);
});

it('waits for an outstanding registration before withdrawing on forget, and drops a scheduled retry', async () => {
  vi.useFakeTimers();
  try {
    const push = new PushRegistration();
    const current = paired();
    current.request.mockRejectedValueOnce(new Error('offline'));
    push.connect(current.connection);
    push.update({ ...device, token: 'abcd' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(current.request).toHaveBeenCalledTimes(2);
    push.update({ ...device, token: '1234' });
    expect(await push.withdraw()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(current.request).toHaveBeenCalledTimes(4);
    expect(current.request).toHaveBeenLastCalledWith('push/register', device);
  } finally {
    vi.useRealTimers();
  }
});
