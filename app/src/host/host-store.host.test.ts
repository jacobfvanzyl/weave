// @vitest-environment node
/// <reference types="bun" />
// The app's Host store against a real dev Dispatcher and a dev Host that joined it
// (`testing/dev-dispatcher.ts`, ADR 0030): pairing with the Dispatcher, the Hosts it lists, the
// thread list and a thread's transcript, replayed and then live, all through the Dispatcher.
// Skipped unless the debug `weave` is built.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostConnection, type HostEvent } from './connection';
import type { HostStore } from './host-store';
import { devStore, startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, startDevHost, unixConnector, type DevHost } from './testing/dev-host';

describe.skipIf(!devHostAvailable())('the Host store with a dev Dispatcher and Host', () => {
  let dispatcher: DevDispatcher;
  let host: DevHost;
  let hostId: string;
  let local: HostConnection;
  const localEvents: HostEvent[] = [];
  let store: HostStore;
  let storage: ReturnType<typeof devStore>['storage'];
  let forgotten: string[];
  beforeAll(async () => {
    [dispatcher, host] = await Promise.all([startDevDispatcher(), startDevHost()]);
    hostId = await dispatcher.join(host, 'studio');
    local = await HostConnection.connect({
      connector: unixConnector(host.socket),
      client: { name: 'weave-app-test', version: '0' },
      credentials: { method: 'local' },
      onEvent: (event) => localEvents.push(event),
    });
    ({ store, storage, forgotten } = devStore({ deviceName: 'Test iPhone' }));
    await store.start();
  }, 60_000);

  afterAll(async () => {
    store?.stop();
    local?.close();
    await host?.stop();
    await dispatcher?.stop();
  });

  it("shows the pairing screen until it's paired", () => {
    expect(store.snapshot()).toMatchObject({ hosts: [], threads: [] });
    expect(store.snapshot().dispatcher).toBeUndefined();
  });

  it("pairs with the Dispatcher, then lists its Hosts without starting any agents", async () => {
    await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer(), name: 'Test iPhone' });
    const model = store.snapshot();
    expect(model.dispatcher).toMatchObject({ url: dispatcher.url, status: 'connected' });
    expect(model.hosts).toMatchObject([{ id: hostId, name: 'studio', status: 'connected' }]);
    // The Dispatcher pairs the device, and the Host keeps no record of it: it pairs with nothing
    // (WVE-197), and says no `devices` feature.
    const { devices } = await (await dispatcher.local()).request('devices/list', {});
    expect(devices.map(({ name }) => name)).toEqual(['Test iPhone']);
    expect(local.hello.features).not.toContain('devices');
    expect(local.hello.features).not.toContain('threadRuntimeV1');
    expect(model.threads).toEqual([]);
  });

  it('pairs again in place of the pairing before', async () => {
    const before = storage.current()!;
    await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer(), name: 'Test iPhone' });
    expect(storage.current()?.deviceId).not.toBe(before.deviceId);
    expect(forgotten).toEqual([before.keyId]);
    expect(store.snapshot().hosts).toMatchObject([{ id: hostId, status: 'connected' }]);
  });

  it('forgets the Dispatcher and its key', async () => {
    const { keyId } = storage.current()!;
    await store.actions.forgetDispatcher();
    expect(store.snapshot().dispatcher).toBeUndefined();
    expect(store.snapshot().hosts).toEqual([]);
    expect(store.snapshot().threads).toEqual([]);
    expect(store.snapshot().thread).toBeUndefined();
    expect(storage.current()).toBeUndefined();
    expect(forgotten.at(-1)).toBe(keyId);
  });
});
