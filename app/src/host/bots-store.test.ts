// The store's Bots (WVE-178) against a scripted Dispatcher: watched where it offers that, the
// changes it tells before the watch's answer made again on that answer, watched again after a
// reconnect; listed where it only keeps them; nothing where it keeps none.
import { describe, expect, it } from 'vitest';
import type { TransportEvents } from './connection';
import { DISPATCHER, type SocketOpener } from './dispatcher';
import { HOST_PROTOCOL } from './protocol';
import type { Occurrence, Schedule } from './protocol';
import { HostStore } from './host-store';
import { type DispatcherRecord, memoryStorage } from './storage';

const PAIRED: DispatcherRecord = { dispatcherId: 'dispatcher-1', name: 'homelab', url: 'wss://homelab', deviceId: 'd-1', keyId: 'k' };
const { bots: BOTS, botsHome: BOTS_HOME, botsWatch: BOTS_WATCH, botsAvatar: BOTS_AVATAR, botsRead: BOTS_READ } = HOST_PROTOCOL.dispatcher.features;

/** A Dispatcher's API with `features`, whose answers `answer` may change; `told` sends a notification. */
function scriptedDispatcher(features: string[], answer: (method: string, params: unknown, notify: (method: string, params: unknown) => void) => unknown = () => undefined) {
  let api: TransportEvents | undefined;
  const asked: string[] = [];
  const notify = (method: string, params: unknown) => api?.message(JSON.stringify({ jsonrpc: '2.0', method, params }));
  const socket: SocketOpener = (_url, subprotocol) => async (transport) => {
    if (subprotocol !== DISPATCHER.subprotocol) throw new Error('no Hosts here');
    api = transport;
    let open = true;
    return {
      send(text: string) {
        const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: unknown };
        asked.push(method);
        const result = method === 'dispatcher/challenge'
          ? { dispatcherId: PAIRED.dispatcherId, nonce: 'n', expiresAt: 0 }
          : method === 'dispatcher/hello'
            ? { protocol: DISPATCHER.protocol, version: '0', id: PAIRED.dispatcherId, device: { id: 'd-1', name: 'iPad' }, features }
            : method === 'hosts/list'
              ? { hosts: [] }
              : answer(method, params, notify) ?? {};
        queueMicrotask(() => { if (open) transport.message(JSON.stringify({ jsonrpc: '2.0', id, result })); });
      },
      close() { open = false; },
    };
  };
  return { socket, asked, notify, close: () => api?.closed({ code: 1006 }) };
}

const storeFor = (socket: SocketOpener) => new HostStore({
  storage: memoryStorage(PAIRED),
  keyFor: () => ({ publicKey: async () => ({ kty: 'EC', crv: 'P-256', x: '', y: '' }), sign: async () => 'signature', forget: async () => {} }),
  newKey: () => Promise.reject(new Error('no pairing here')),
  socket,
  client: { name: 'test', version: '0' },
  deviceName: 'iPad',
  backoff: [5],
  schedule: (notify) => queueMicrotask(notify),
});

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the shared inbox', () => {
  it('coalesces changes during watch, refreshes on resume and replaces the watch after disconnect', async () => {
    const item = { id: 'inbox-1', hostId: 'h', request: { threadId: 't', pendingId: 'p', createdAt: 1, kind: 'permission' }, live: true };
    const dispatcher = scriptedDispatcher([HOST_PROTOCOL.dispatcher.features.inbox], (method, _, notify) => {
      if (method === 'inbox/watch') {
        notify('inbox/changed', {});
        notify('inbox/changed', {});
        return { items: [] };
      }
      if (method === 'inbox/list') return { items: [item] };
    });
    const store = storeFor(dispatcher.socket);
    const reads = () => dispatcher.asked.filter((method) => method.startsWith('inbox/'));
    try {
      await store.start();
      await settle();
      expect(reads()).toEqual(['inbox/watch', 'inbox/list']);
      expect(store.snapshot().inbox).toEqual({ current: true, items: [item] });
      await store.refresh();
      await settle();
      expect(reads()).toEqual(['inbox/watch', 'inbox/list', 'inbox/list']);
      dispatcher.close();
      expect(store.snapshot().inbox).toEqual({ current: false, items: [item] });
      await expect(store.actions.getInboxItem!('inbox-1')).rejects.toThrow(/offline/);
      await settle(60);
      expect(reads().slice(3)).toEqual(['inbox/watch', 'inbox/list']);
      expect(store.snapshot().inbox?.current).toBe(true);
    } finally {
      store.stop();
    }
  });
});

describe("a Bot's schedules", () => {
  const last: Occurrence = {
    id: 'o-1', scheduleId: 's-1', state: 'finished', outcome: 'failed', why: 'Sign in again.',
    threadId: 't-1', scheduledAt: 42, recordedAt: 43, late: true,
  };
  const schedule: Schedule = {
    id: 's-1', name: 'Morning check', botId: 'b-1', hostId: 'host-1', hostName: 'mac', agentId: 'claude',
    cwd: '/bots/scout', policy: { otherwise: 'ask' }, zone: 'Africa/Johannesburg', cron: '15 7 * * 1-5',
    prompt: [{ type: 'text', text: 'Review the builds.' }], missed: 'skip', overlap: 'skip', failures: 1,
    createdAt: 1, nextAt: 100, next: 'Friday 07:15', last,
  };
  it('lists and submits schedules by native Thread ID without requesting a Host Bot', async () => {
    const thread = 'wt-0123456789012345678901';
    const fields = { name: 'Builds', prompt: 'Review the builds.', cron: '@daily', zone: 'UTC', missed: 'skip' as const };
    const native: Schedule = { ...fields, thread, id: 's-2', overlap: 'skip', createdAt: 1, failures: 0 };
    const requests: unknown[] = [];
    const dispatcher = scriptedDispatcher(['nativeThreadsV2', 'nativeDirectoryV1', 'nativeTriggersV1'], (method, params) => {
      requests.push([method, params]);
      if (method === 'schedules/list') return { schedules: [
        { ...native, bot: 'Scout' }, { ...native, thread: 'wt-0123456789012345678902', id: 's-3' }, { ...schedule, thread },
      ] };
      if (method === 'schedules/add') return { schedule: native };
    });
    const store = storeFor(dispatcher.socket);
    try {
      await store.start();
      await settle();
      expect(await store.actions.botSchedules!(thread)).toMatchObject([{ id: native.id, prompt: fields.prompt }]);
      expect(await store.actions.addBotSchedule!(thread, fields)).toMatchObject({ id: native.id, prompt: fields.prompt });
      expect(requests).toEqual([
        ['schedules/list', {}],
        ['schedules/add', { ...fields, thread, prompt: [{ type: 'text', text: fields.prompt }], overlap: 'skip' }],
      ]);
    } finally {
      store.stop();
    }
  });

});
