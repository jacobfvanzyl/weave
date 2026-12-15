// @vitest-environment node
/// <reference types="bun" />
// happy-dom's WebSocket fails the Dispatcher's upgrade; this file uses Bun's own, as the app uses WebKit's.
// The TypeScript client against a dev Dispatcher and a dev Host that joined it
// (`testing/dev-dispatcher.ts`, ADR 0030): pairing with the Dispatcher, proving the device,
// listing the Hosts, and connections it carries to the Host, which list threads and attach after a
// journal position as the Host's own. A local client on the Host's Unix socket makes the threads,
// as the TUI would, and one on the Dispatcher's makes the offers and revokes, as `weave dispatcher
// pair` and `devices revoke` would. Skipped unless the debug `weave` is built.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectError, HostConnection, type HostEvent, websocketConnector } from './connection';
import { webCryptoDeviceKey, type DeviceKey } from './device-key';
import { DISPATCHER, DispatcherConnection, type DispatcherPairing, carriedConnector } from './dispatcher';
import { HOST_PROTOCOL } from './protocol';
import { devHostAvailable, startDevHost, unixConnector, type DevHost } from './testing/dev-host';
import { startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';

const client = { name: 'weave-app-test', version: '0.0.0' };
const socket = (url: string, subprotocol: string) => websocketConnector(url, subprotocol);

const waitFor = async <T>(find: () => T | undefined, what: string, ms = 15_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(20);
  }
};

describe.skipIf(!devHostAvailable())('a device paired with a dev Dispatcher', () => {
  let dispatcher: DevDispatcher;
  let host: DevHost;
  let local: HostConnection;
  let localEvents: HostEvent[];
  let key: DeviceKey;
  let pairing: DispatcherPairing;
  let hostId: string;

  /** A connection the Dispatcher carries to the Host, and everything the Host sent it, in order. */
  const carried = async (as: DispatcherPairing = pairing, to = hostId) => {
    const events: HostEvent[] = [];
    const connection = await HostConnection.connect({
      connector: carriedConnector(socket, as, to, client),
      client,
      credentials: { method: 'dispatcher' },
      onEvent: (event) => events.push(event),
    });
    return { connection, events };
  };

  beforeAll(async () => {
    [dispatcher, host] = await Promise.all([startDevDispatcher(), startDevHost()]);
    localEvents = [];
    local = await HostConnection.connect({
      connector: unixConnector(host.socket),
      client,
      credentials: { method: 'local' },
      onEvent: (event) => localEvents.push(event),
    });
    hostId = await dispatcher.join(host, 'studio');
    expect(hostId).toBe(local.hello.host.id);
    key = await webCryptoDeviceKey();
  }, 60_000);

  afterAll(async () => {
    local?.close();
    await host?.stop();
    await dispatcher?.stop();
  });

  it('pairs once with a code, and is that device from then on', async () => {
    const code = await dispatcher.offer();
    const paired = await DispatcherConnection.connect({
      connector: socket(dispatcher.url, DISPATCHER.subprotocol),
      client,
      credentials: { method: 'pair', code, name: 'Test iPad', key },
    });
    expect(paired.hello.device?.name).toBe('Test iPad');
    pairing = { url: dispatcher.url, dispatcherId: paired.hello.id ?? '', deviceId: paired.hello.device?.id ?? '', key };
    expect(pairing.deviceId).not.toBe('');
    paired.close();

    const again = DispatcherConnection.connect({
      connector: socket(dispatcher.url, DISPATCHER.subprotocol),
      client,
      credentials: { method: 'pair', code, name: 'Another', key: await webCryptoDeviceKey() },
    });
    await expect(again).rejects.toMatchObject({ kind: 'unpaired' });
  });

  it('proves the device on every later connection, and lists the Hosts', async () => {
    const proved = await DispatcherConnection.connect({
      connector: socket(dispatcher.url, DISPATCHER.subprotocol),
      client,
      credentials: { method: 'device', ...pairing },
    });
    expect(proved.hello.device).toMatchObject({ id: pairing.deviceId, name: 'Test iPad' });
    const { hosts } = await proved.request('hosts/list', {});
    expect(hosts).toMatchObject([{ hostId, name: 'studio', connected: true, status: 'reachable' }]);
    proved.close();
  });

  it('rejects a device ID supplied by the page and accepts the next registration on the same connection', async () => {
    const device = await DispatcherConnection.connect({
      connector: socket(dispatcher.url, DISPATCHER.subprotocol),
      client,
      credentials: { method: 'device', ...pairing },
    });
    try {
      const app = { topic: 'com.veezee.weave', environment: 'sandbox' } as const;
      const registration = { ...app, token: 'aabb' };
      const invalid = { ...registration, deviceId: 'another-device' };
      await expect(device.request('push/register', invalid)).rejects.toMatchObject({ code: -32602 });
      await expect(device.request('push/register', registration)).resolves.toEqual({});
      await expect(device.request('push/register', app)).resolves.toEqual({});
    } finally {
      device.close();
    }
  });

  it('is refused with the wrong key, or by another Dispatcher', async () => {
    const wrongKey = carried({ ...pairing, key: await webCryptoDeviceKey() });
    await expect(wrongKey).rejects.toBeInstanceOf(ConnectError);
    await expect(wrongKey).rejects.toMatchObject({ kind: 'unpaired' });

    const otherDispatcher = carried({ ...pairing, dispatcherId: 'another-dispatcher' });
    await expect(otherDispatcher).rejects.toMatchObject({ kind: 'unpaired' });
  });

  it('says why when the Dispatcher has no such Host', async () => {
    await expect(carried(pairing, 'no-such-host')).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('is forbidden to administer the Host', async () => {
    const { connection } = await carried();
    await expect(connection.request('host/shutdown', {})).rejects.toMatchObject({ code: HOST_PROTOCOL.errors.forbidden });
    connection.close();
  });

  it('is closed with 4000 when the Dispatcher revokes the device, and the last one turns its WebSocket off', async () => {
    const { connection, events } = await carried();
    const apiClosed: { code?: number }[] = [];
    const api = await DispatcherConnection.connect({
      connector: socket(dispatcher.url, DISPATCHER.subprotocol),
      client,
      credentials: { method: 'device', ...pairing },
      onClosed: (close) => apiClosed.push(close),
    });
    await (await dispatcher.local()).request('devices/revoke', { deviceId: pairing.deviceId });
    const closed = await waitFor(() => events.find((event) => event.type === 'disconnected'), 'the close');
    expect(closed).toMatchObject({ code: HOST_PROTOCOL.websocket.closeRevoked });
    expect(connection.closed).toBe(true);
    await waitFor(() => apiClosed[0], "the API's close");
    expect(apiClosed[0]).toMatchObject({ code: HOST_PROTOCOL.websocket.closeRevoked });
    expect(api.closed).toBe(true);
    expect((await (await dispatcher.local()).request('dispatcher/status', {})).remote).toBeUndefined();
    await expect(carried()).rejects.toMatchObject({ kind: 'connection' });
  });
});
