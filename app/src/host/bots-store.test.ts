// The store's Bots (WVE-178) against a scripted Dispatcher: watched where it offers that, the
// changes it tells before the watch's answer made again on that answer, watched again after a
// reconnect; listed where it only keeps them; nothing where it keeps none.
import { describe, expect, it } from 'vitest';
import type { TransportEvents } from './connection';
import { DISPATCHER, type SocketOpener } from './dispatcher';
import { HOST_PROTOCOL } from './protocol';
import type { Bot, Occurrence, Schedule } from './protocol';
import { HostStore } from './host-store';
import { type DispatcherRecord, memoryStorage } from './storage';

const PAIRED: DispatcherRecord = { dispatcherId: 'dispatcher-1', name: 'homelab', url: 'wss://homelab', deviceId: 'd-1', keyId: 'k' };
const { bots: BOTS, botsHome: BOTS_HOME, botsWatch: BOTS_WATCH, botsAvatar: BOTS_AVATAR, botsRead: BOTS_READ } = HOST_PROTOCOL.dispatcher.features;

const bot = (id: string, name: string, change: Partial<Bot> = {}): Bot => ({
  id, name, agentId: 'claude', hostId: 'host-1', hostName: 'mac', connected: true, home: `/home/jaco/bots/${name.toLowerCase()}`,
  policy: { otherwise: 'ask' }, zone: 'UTC', pauseAfter: 43_200_000, threads: [], state: 'idle', createdAt: 0, updatedAt: 0, ...change,
});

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
  const listed = { id: 'o-1', state: 'finished', outcome: 'failed', why: 'Sign in again.', threadId: 't-1', at: 42, late: true };

  it.each([
    { features: [BOTS], filter: {} },
    { features: [BOTS, BOTS_HOME], filter: { bot: 'b-1' } },
  ])('limits schedules and their recent runs to this Bot, with $features', async ({ features, filter }) => {
    const requests: unknown[] = [];
    const dispatcher = scriptedDispatcher(features, (method, params) => {
      if (method === 'bots/list') return { bots: [bot('b-1', 'Scout')] };
      requests.push([method, params]);
      if (method === 'schedules/list') return { schedules: [
        { ...schedule, prompt: [...schedule.prompt, { type: 'image', mimeType: 'image/png', data: 'mock' }] },
        { ...schedule, id: 's-2', botId: 'b-2' }, { ...schedule, id: 's-3', botId: null },
      ] };
      if (method === 'occurrences/list') return { occurrences: [
        last, { ...last, scheduleId: 's-2' }, { id: 'o-0', scheduleId: 's-1', scheduledAt: 12, state: 'skipped', why: 'Busy.', manual: true },
      ] };
    });
    const store = storeFor(dispatcher.socket);
    try {
      await store.start();
      await settle();
      const schedules = await store.actions.botSchedules!('b-1');
      expect(schedules).toEqual([{
        id: 's-1', name: 'Morning check', wakeUp: false, cron: schedule.cron, zone: schedule.zone, missed: 'skip',
        prompt: 'Review the builds. [image]', nextAt: 100, next: 'Friday 07:15', last: listed,
      }]);
      expect(await store.actions.scheduleRuns!(schedules[0].id)).toEqual([
        listed, { id: 'o-0', state: 'skipped', why: 'Busy.', manual: true, at: 12 },
      ]);
      expect(requests).toEqual([['schedules/list', filter], ['occurrences/list', { schedule: 's-1', limit: 10 }]]);
    } finally {
      store.stop();
    }
  });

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

  it('sends only the Bot and the schedule, choosing either an instant or a cron expression', async () => {
    const requests: unknown[] = [];
    const time = Date.now() + 86_400_000;
    const dispatcher = scriptedDispatcher([BOTS, BOTS_HOME], (method, params) => {
      if (method === 'bots/list') return { bots: [bot('b-1', 'Scout')] };
      if (method === 'schedules/add') {
        requests.push(params);
        return { schedule: requests.length === 1 ? { ...schedule, cron: '', at: time, nextAt: time } : schedule };
      }
    });
    const store = storeFor(dispatcher.socket);
    try {
      await store.start();
      await settle();
      const fields = { name: schedule.name, prompt: 'Review the builds.', zone: schedule.zone, missed: 'skip' as const };
      const wire = { bot: 'b-1', name: fields.name, prompt: schedule.prompt, zone: fields.zone, missed: fields.missed, overlap: 'skip' };
      expect(await store.actions.addBotSchedule!('b-1', { ...fields, at: time })).toMatchObject({ at: time, cron: '', prompt: fields.prompt });
      expect(await store.actions.addBotSchedule!('b-1', { ...fields, cron: schedule.cron })).toMatchObject({ cron: schedule.cron });
      expect(requests).toEqual([{ ...wire, at: time }, { ...wire, cron: schedule.cron }]);
      dispatcher.close();
      await expect(store.actions.addBotSchedule!('b-1', { ...fields, at: time })).rejects.toThrow(/couldn't create the schedule.*can't be reached/i);
      await expect(store.actions.scheduleRuns!('s-1')).rejects.toThrow(/couldn't load recent runs.*can't be reached/i);
    } finally {
      store.stop();
    }
  });
});

describe("the store's Bots", () => {
  it('watches them, making what was told before the answer again on it, and keeps them up to date', async () => {
    const dispatcher = scriptedDispatcher([BOTS, BOTS_HOME, BOTS_WATCH], (method, _params, notify) => {
      if (method !== 'bots/watch') return undefined;
      // A change the Dispatcher told before it answered, which the answer's list doesn't have yet.
      notify('bots/updated', { bot: bot('b-1', 'Scout', { state: 'working', thread: 't-1' }) });
      notify('bots/updated', { bot: bot('b-3', 'Newcomer') });
      return { bots: [bot('b-1', 'Scout'), bot('b-2', 'Archivist')] };
    });
    const store = storeFor(dispatcher.socket);
    await store.start();
    await settle();
    const model = store.snapshot();
    expect(model.bots?.map(({ name, state, thread }) => [name, state, thread])).toEqual([
      ['Archivist', 'idle', undefined],
      ['Newcomer', 'idle', undefined],
      ['Scout', 'working', 't-1'],
    ]);
    expect(model.canAddBots).toBe(true);
    expect(dispatcher.asked.filter((method) => method === 'bots/list')).toEqual([]);

    dispatcher.notify('bots/updated', { bot: bot('b-2', 'Archivist', { state: 'needsYou', connected: false }) });
    dispatcher.notify('bots/removed', { bot: 'b-3' });
    await settle();
    expect(store.snapshot().bots?.map(({ name, state, connected }) => [name, state, connected])).toEqual([
      ['Archivist', 'needsYou', false],
      ['Scout', 'working', true],
    ]);

    // Its connection drops: the store watches them again once it's back.
    dispatcher.close();
    await settle(60);
    expect(dispatcher.asked.filter((method) => method === 'bots/watch')).toHaveLength(2);
    store.stop();
  });

  it('lists them from a Dispatcher that keeps Bots but tells nothing of them, and offers no New Bot without homes', async () => {
    const dispatcher = scriptedDispatcher([BOTS], (method) => method === 'bots/list' ? { bots: [bot('b-1', 'Scout')] } : undefined);
    const store = storeFor(dispatcher.socket);
    await store.start();
    await settle();
    expect(store.snapshot().bots?.map(({ name }) => name)).toEqual(['Scout']);
    expect(store.snapshot().canAddBots).toBeUndefined();
    expect(dispatcher.asked).not.toContain('bots/watch');
    store.stop();
  });

  it('has no Bots from a Dispatcher that keeps none', async () => {
    const dispatcher = scriptedDispatcher([]);
    const store = storeFor(dispatcher.socket);
    await store.start();
    await settle();
    expect(store.snapshot().bots).toBeUndefined();
    expect(dispatcher.asked.filter((method) => method.startsWith('bots/'))).toEqual([]);
    store.stop();
  });

  it("keeps a Bot's avatar, and sends a change to it, where the Dispatcher keeps avatars", async () => {
    const sent: unknown[] = [];
    const answer = (method: string, params: unknown) => {
      if (method === 'bots/watch') return { bots: [bot('b-1', 'Scout', { emoji: '🦉', color: 'purple' }), bot('b-2', 'Plain')] };
      if (method === 'bots/update') {
        sent.push(params);
        return { bot: bot('b-1', 'Scout', { color: 'teal' }) };
      }
      return undefined;
    };
    const dispatcher = scriptedDispatcher([BOTS, BOTS_WATCH, BOTS_AVATAR], answer);
    const store = storeFor(dispatcher.socket);
    await store.start();
    await settle();
    expect(store.snapshot().canSetBotAvatars).toBe(true);
    expect(store.snapshot().bots?.map(({ name, emoji, color }) => ({ name, emoji, color }))).toEqual([
      { name: 'Plain', emoji: undefined, color: undefined },
      { name: 'Scout', emoji: '🦉', color: 'purple' },
    ]);
    await store.actions.updateBot?.('b-1', { emoji: null, color: 'teal' });
    expect(sent).toEqual([{ bot: 'b-1', emoji: null, color: 'teal' }]);
    const scout = store.snapshot().bots?.find(({ id }) => id === 'b-1');
    expect([scout?.emoji, scout?.color]).toEqual([undefined, 'teal']);
    store.stop();

    const older = scriptedDispatcher([BOTS, BOTS_WATCH], answer);
    const before = storeFor(older.socket);
    await before.start();
    await settle();
    expect(before.snapshot().canSetBotAvatars).toBeUndefined();
    before.stop();
  });

  it("asks the Dispatcher to add, change and remove one, saying why when it won't", async () => {
    const dispatcher = scriptedDispatcher([BOTS, BOTS_HOME, BOTS_WATCH], (method, params) => {
      if (method === 'bots/watch') return { bots: [] };
      if (method === 'bots/add') return { bot: bot('b-9', (params as { name: string }).name) };
      if (method === 'schedules/list') return { schedules: [] };
      return undefined;
    });
    const store = storeFor(dispatcher.socket);
    await store.start();
    await settle();
    const added = await store.actions.addBot?.({ name: 'Watcher', hostId: 'host-1', agentId: 'claude', job: '  Watch the builds.  ' });
    expect(added?.name).toBe('Watcher');
    expect(store.snapshot().bots?.map(({ name }) => name)).toEqual(['Watcher']);
    await store.actions.removeBot?.('b-9');
    expect(store.snapshot().bots).toEqual([]);
    expect(await store.actions.botSchedules?.('b-9')).toEqual([]);
    dispatcher.close();
    await expect(store.actions.updateBot?.('b-9', { name: 'Other' })).rejects.toThrow(/can't be reached now/);
    store.stop();
  });

  it("hydrates a Bot's last message and synced read state, and marks it read via bots/markRead (WVE-265)", async () => {
    const sent: unknown[] = [];
    const dispatcher = scriptedDispatcher([BOTS, BOTS_WATCH, BOTS_READ], (method, params) => {
      if (method === 'bots/watch') {
        return {
          bots: [
            bot('b-1', 'Herald', { lastMessage: 'Morning brief: nothing notable', lastMessageAt: 500, lastReadAt: 100 }),
          ],
        };
      }
      if (method === 'bots/markRead') {
        sent.push(params);
        return {
          bot: bot('b-1', 'Herald', { lastMessage: 'Morning brief: nothing notable', lastMessageAt: 500, lastReadAt: 500 }),
        };
      }
      return undefined;
    });
    const store = storeFor(dispatcher.socket);
    await store.start();
    await settle();
    expect(store.snapshot().canMarkBotRead).toBe(true);
    expect(store.snapshot().bots?.[0]).toMatchObject({
      lastMessage: 'Morning brief: nothing notable',
      lastMessageAt: 500,
      lastReadAt: 100,
    });
    await store.actions.markBotRead?.('b-1', 500);
    expect(sent).toEqual([{ bot: 'b-1', readAt: 500 }]);
    expect(store.snapshot().bots?.[0]?.lastReadAt).toBe(500);
    // Synced from another device via bots/watch.
    dispatcher.notify('bots/updated', {
      bot: bot('b-1', 'Herald', { lastMessage: 'Afternoon brief', lastMessageAt: 900, lastReadAt: 500 }),
    });
    await settle();
    expect(store.snapshot().bots?.[0]).toMatchObject({
      lastMessage: 'Afternoon brief',
      lastMessageAt: 900,
      lastReadAt: 500,
    });
    store.stop();
  });
});
