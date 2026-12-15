// @vitest-environment node
/// <reference types="bun" />
// Reconnecting against a real dev Dispatcher and the dev Hosts that joined it
// (`testing/dev-dispatcher.ts`), WVE-105 and WVE-196: a network dropped mid-turn, a Host
// restarting under the app, the Dispatcher going away and coming back, a revoked device pairing
// again, and two Hosts at once. Skipped unless the debug `weave` is built.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppModel } from '@/app/app-controller';
import { websocketConnector } from './connection';
import { DISPATCHER, type SocketOpener } from './dispatcher';
import type { HostStore } from './host-store';
import { devStore, startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, startDevHost, type DevHost } from './testing/dev-host';

const waitFor = async <T,>(find: () => T | undefined | false, what: string, ms = 20_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(20);
  }
};

/**
 * WebSockets a test can take away as a network would: nothing more arrives either way, and the
 * app hears of it as an abnormal close. While `offline`, nothing connects.
 */
function network() {
  const live = new Set<() => void>();
  /** Connections opened: to the Dispatcher's API, and carried to a Host. */
  const state = { offline: false, opened: 0, api: 0 };
  const socket: SocketOpener = (url, subprotocol) => async (events, signal) => {
    if (state.offline) throw new Error('the network is down');
    let gone = false;
    let drop = () => {};
    const transport = await websocketConnector(url, subprotocol)({
      message(text) { if (!gone) events.message(text); },
      closed(close) {
        live.delete(drop);
        if (!gone) events.closed(close);
      },
    }, signal);
    if (subprotocol === DISPATCHER.subprotocol) state.api += 1;
    else state.opened += 1;
    drop = () => {
      gone = true;
      live.delete(drop);
      transport.close();
      events.closed({ code: 1006, reason: 'the network went away' });
    };
    live.add(drop);
    return {
      send: (message) => { if (!gone) transport.send(message); },
      close: () => {
        live.delete(drop);
        transport.close();
      },
    };
  };
  return {
    socket,
    state,
    /** Takes the network away from every connection. */
    drop: () => { for (const drop of [...live]) drop(); },
  };
}

const pair = async (store: HostStore, dispatcher: DevDispatcher, name = 'Test iPhone') => {
  await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer(), name });
};

describe.skipIf(!devHostAvailable())('reconnecting through a dev Dispatcher', () => {
  let dispatcher: DevDispatcher;
  let host: DevHost;
  const net = network();
  let store: HostStore;
  let storage: ReturnType<typeof devStore>['storage'];
  let forgotten: string[];
  let hostId: string;

  const model = (): AppModel => store.snapshot();

  beforeAll(async () => {
    [dispatcher, host] = await Promise.all([startDevDispatcher(), startDevHost()]);
    hostId = await dispatcher.join(host, 'studio');
    ({ store, storage, forgotten } = devStore({ socket: net.socket, deviceName: 'Test iPhone', schedule: (notify) => queueMicrotask(notify) }));
    await store.start();
    await pair(store, dispatcher);
    expect(model().hosts).toMatchObject([{ id: hostId, name: 'studio', status: 'connected' }]);
  }, 60_000);

  afterAll(async () => {
    store?.stop();
    await host?.stop();
    await dispatcher?.stop();
  });

  it("says why while the Dispatcher can't reach the Host, and connects again once it can", async () => {
    await host.down();
    const away = await waitFor(() => model().hosts.find(({ id, status }) => id === hostId && status === 'unreachable'), 'the Host to be unreachable');
    expect(away.error).toBeTruthy();
    expect(model().dispatcher?.status).toBe('connected');
    // It joins the Dispatcher again by itself once it's back, and the app lists it connected.
    await host.up();
    await waitFor(() => model().hosts[0]?.status === 'connected', 'the Host to reconnect', 30_000);
  }, 60_000);

  it("keeps the Hosts it last listed while the Dispatcher can't be reached, and goes on once it can", async () => {
    await dispatcher.down();
    await waitFor(() => model().dispatcher?.status === 'reconnecting', 'the app to say the Dispatcher is away');
    expect(model().dispatcher?.error).toBeTruthy();
    expect(model().hosts).toMatchObject([{ id: hostId, name: 'studio' }]);
    expect(storage.current()?.hosts).toEqual([{ id: hostId, name: 'studio' }]);

    await dispatcher.up();
    await waitFor(() => model().dispatcher?.status === 'connected', 'the Dispatcher again', 30_000);
  }, 60_000);

  it('forgets the pairing when the Dispatcher revokes the device, and pairs again', async () => {
    const local = await dispatcher.local();
    const { devices } = await local.request('devices/list', {});
    const device = devices.find(({ name }) => name === 'Test iPhone');
    expect(device).toBeDefined();
    await local.request('devices/revoke', { deviceId: device!.id });

    await waitFor(() => model().dispatcher?.status === 'revoked', 'the app to hear of it');
    expect(model().dispatcher?.error).toContain('Pair it again');
    expect(model().hosts).toEqual([]);
    expect(model().threads).toEqual([]);
    expect(model().thread).toBeUndefined();
    expect(storage.current()).toBeUndefined();
    expect(forgotten).toHaveLength(1);

    await pair(store, dispatcher);
    await waitFor(() => model().hosts[0]?.status === 'connected', 'reconnect to the rejoining Host', 20_000);
    expect(model().dispatcher?.status).toBe('connected');
    expect(model().hosts).toMatchObject([{ id: hostId, status: 'connected' }]);
    expect(storage.current()?.deviceId).not.toBe(device!.id);
  }, 30_000);
});

describe.skipIf(!devHostAvailable())('two dev Hosts through one Dispatcher', () => {
  let dispatcher: DevDispatcher;
  let first: DevHost;
  let second: DevHost;
  let store: HostStore;
  let storage: ReturnType<typeof devStore>['storage'];

  beforeAll(async () => {
    [dispatcher, first, second] = await Promise.all([startDevDispatcher(), startDevHost(), startDevHost()]);
    await dispatcher.join(first, 'mac');
    await dispatcher.join(second, 'homelab');
    ({ store, storage } = devStore({ schedule: (notify) => queueMicrotask(notify) }));
    await store.start();
  }, 60_000);

  afterAll(async () => {
    store?.stop();
    await Promise.all([first?.stop(), second?.stop()]);
    await dispatcher?.stop();
  });

  it('pairs once and reaches each, and drops one the Dispatcher removes', async () => {
    await pair(store, dispatcher);
    const hosts = store.snapshot().hosts;
    expect(hosts.map(({ name }) => name).sort()).toEqual(['homelab', 'mac']);
    expect(hosts.every(({ status }) => status === 'connected')).toBe(true);
    // One pairing, for both.
    expect(storage.current()?.hosts?.map(({ name }) => name).sort()).toEqual(['homelab', 'mac']);
    const kept = hosts.find(({ name }) => name === 'homelab')!;
    await (await dispatcher.local()).request('hosts/remove', { host: 'mac' });
    await waitFor(() => store.snapshot().hosts.length === 1 || undefined, 'the removed Host to go');
    expect(store.snapshot().hosts).toMatchObject([{ id: kept.id, status: 'connected' }]);
  }, 60_000);
});
