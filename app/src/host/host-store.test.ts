// The Host store against a scripted Dispatcher and Host, for what a dev Host can't produce on
// demand, such as a newer version of an agent being out, or what the Dispatcher says of a Host.
import { describe, expect, it } from 'vitest';
import { sessionKey, threadKey } from '@/app/app-controller';
import { appBlock, place, screenOf, terminalBlock, threadBlock, threadOf } from '@/session/blocks';
import { sessionSummaries } from '@/session/sessions';
import { indexWork } from '@/session/work-index';
import { layoutBlocks, placeBlock, removeBlock } from '@/session/layout';
import type { TransportEvents } from './connection';
import { APP_PROTOCOL } from './connection';
import { DISPATCHER, type SocketOpener } from './dispatcher';
import { HOST_PROTOCOL } from './protocol';
import { webRoutes } from './routes';
import { HostStore, type HostStoreOptions } from './host-store';
import type { AgentSummary, DispatcherHost, ThreadState } from './protocol';
import { type DispatcherRecord, memoryStorage } from './storage';

const HOST = 'host-1';
const THREAD = 's-1';
const DISPATCHER_ID = 'dispatcher-1';

type Answer = { result: unknown } | { error: { code: number; message: string; data?: unknown } };
type Reply = Answer | Promise<Answer> | 'silent';
type Answers = Record<string, (params: unknown) => Reply | undefined>;

function delayedReply() {
  let finish!: (answer: Answer) => void;
  const result = new Promise<Answer>((resolve) => { finish = resolve; });
  return { result, finish };
}

/** What the Dispatcher lists of the scripted Host. */
const listed = (host: Partial<DispatcherHost> = {}): DispatcherHost => ({
  hostId: HOST, name: 'mac', deviceId: 'dispatcher-device', pairedAt: 0, joinedAt: 0, connected: true, status: 'reachable', pending: 0, ...host,
});

/** Messages over a fake WebSocket: each request answered by `answer`, unless it says nothing. */
function fakeSocket(transport: TransportEvents, answer: (method: string, params: unknown) => Reply) {
  let open = true;
  return {
    send(text: string) {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: unknown };
      const answered = answer(method, params);
      if (answered === 'silent') return;
      void Promise.resolve(answered).then((reply) => { if (open) transport.message(JSON.stringify({ jsonrpc: '2.0', id, ...reply })); });
    },
    close() { open = false; },
  };
}

/**
 * A Dispatcher and the one Host it carries connections to, which answer what the store asks, the
 * Host with the agents `agents` gives at the time; `answers` overrides what either answers a
 * method, and one answering `'silent'` answers nothing.
 */
function scriptedHost(agents: () => AgentSummary[], answers: Answers = {}) {
  let events: TransportEvents | undefined;
  let api: TransportEvents | undefined;
  /** What the store asked the Host, after the Dispatcher carried the connection. */
  const asked: string[] = [];
  const params: Record<string, unknown[]> = {};
  /** What the store asked the Dispatcher's API. */
  const askedDispatcher: string[] = [];
  /** Connections carried to the Host, and how many tries to leave opening until they're abandoned. */
  const connects = { opened: 0, hang: 0, api: 0 };
  const dispatcher = { hosts: [listed()], refuse: false };
  const state = {
    threadId: THREAD,
    agent: { id: 'claude', name: 'Claude', initialize: { protocolVersion: 1 }, release: { name: 'claude-agent-acp', version: '0.86.0' } },
    cwd: '/work',
    state: 'open',
    activity: 'idle',
    clients: 1,
    blank: false,
    policy: {},
    journal: { id: 'j-1', head: 0 },
    update: { agentId: 'claude', name: '@agentclientprotocol/claude-agent-acp', running: '0.86.0', latest: '0.94.0' },
  } satisfies Partial<ThreadState> as unknown as ThreadState;
  const preamble: Record<string, () => Answer> = {
    'dispatcher/challenge': () => ({ result: { dispatcherId: DISPATCHER_ID, nonce: 'n', expiresAt: 0 } }),
    'dispatcher/hello': () => dispatcher.refuse
      ? { error: { code: HOST_PROTOCOL.errors.unauthenticated, message: "this device couldn't be authenticated" } }
      : { result: { protocol: DISPATCHER.protocol, version: '0', id: DISPATCHER_ID, device: { id: 'd-1', name: 'iPad' } } },
  };
  const results: Record<string, () => unknown> = {
    'hosts/list': () => ({ hosts: dispatcher.hosts }),
    'dispatcher/status': () => ({ name: 'homelab' }),
    'host/hello': () => ({ protocol: 3, clientId: 'c1', host: { id: HOST, version: '0', pid: 1, startedAt: 0 }, features: [], acp: { protocolVersion: 1 }, device: { id: 'd-1', name: 'iPad' } }),
    'agents/list': () => ({ agents: agents() }),
    'threads/list': () => ({ threads: [{ info: { sessionId: THREAD, cwd: '/work' }, agentId: 'claude', state: 'open', activity: 'idle', clients: 1, headless: false }] }),
    'thread/attach': () => ({ ...state, replay: { from: 1, reset: true } }),
  };
  const answer = (method: string, given: unknown): Reply =>
    answers[method]?.(given) ?? preamble[method]?.() ?? { result: results[method]?.() ?? {} };
  const socket: SocketOpener = (_url, subprotocol) => async (transport, signal) => {
    if (subprotocol === DISPATCHER.subprotocol) {
      connects.api += 1;
      api = transport;
      return fakeSocket(transport, (method, given) => {
        askedDispatcher.push(method);
        return answer(method, given);
      });
    }
    if (connects.hang > 0) {
      connects.hang -= 1;
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
    }
    connects.opened += 1;
    events = transport;
    return fakeSocket(transport, (method, given) => {
      if (method === 'hosts/open') {
        const override = answers[method]?.(given);
        if (override) return override;
        const host = dispatcher.hosts.find(({ hostId }) => hostId === (given as { host: string }).host);
        return host?.connected
          ? { result: { hostId: host.hostId, name: host.name } }
          : { error: { code: HOST_PROTOCOL.errors.hostUnavailable, message: 'unavailable', data: { status: host?.status ?? 'unreachable', why: host?.why ?? "It isn't connected." } } };
      }
      if (!(method in preamble)) {
        asked.push(method);
        (params[method] ??= []).push(given);
      }
      return answer(method, given);
    });
  };
  const notify = (method: string, params: unknown) => events?.message(JSON.stringify({ jsonrpc: '2.0', method, params }));
  /** The Host closes the latest connection carried to it, with a WebSocket close code. */
  const close = (code: number, reason = '') => events?.closed({ code, reason });
  /** The Dispatcher closes its API's latest connection. */
  const closeApi = (code: number, reason = '') => api?.closed({ code, reason });
  return { socket, asked, askedDispatcher, params, connects, notify, close, closeApi, state, dispatcher };
}

const screenHost = (answers: Answers = {}) => scriptedHost(() => [], {
  'host/hello': () => ({ result: {
    protocol: 3, clientId: 'c1', host: { id: HOST, version: '0', pid: 1, startedAt: 0 },
    features: [HOST_PROTOCOL.features.screens, HOST_PROTOCOL.features.screensDesktop, HOST_PROTOCOL.features.screensAppWindows],
    acp: { protocolVersion: 1 }, device: { id: 'd-1', name: 'iPad' },
  } }),
  'screens/permissions': () => ({ result: { screenRecording: true, accessibility: false } }),
  'screens/list': () => ({ result: { windows: [] } }),
  'screens/attach': () => ({ result: { ticket: 'local' } }),
  ...answers,
});

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

const PAIRED: DispatcherRecord = { dispatcherId: DISPATCHER_ID, name: 'homelab', url: 'wss://homelab', deviceId: 'd-1', keyId: 'k' };

const storeFor = (socket: SocketOpener, options: Partial<HostStoreOptions> = {}) => new HostStore({
  storage: memoryStorage(PAIRED),
  keyFor: () => ({ publicKey: async () => ({ kty: 'EC', crv: 'P-256', x: '', y: '' }), sign: async () => 'signature', forget: async () => {} }),
  newKey: () => Promise.reject(new Error('no pairing here')),
  socket,
  client: { name: 'test', version: '0' },
  deviceName: 'iPad',
  schedule: (notify) => queueMicrotask(notify),
  ...options,
});

describe('HostStore', () => {
  it.each(['older Dispatcher', 'browser'] as const)('explains an unavailable screen route before listing windows or issuing tickets (%s)', async (mode) => {
    const host = screenHost();
    const routes = webRoutes(host.socket);
    if (mode === 'older Dispatcher') routes.screenStream = async () => 'ws://fixture.invalid';
    const storage = memoryStorage({ ...PAIRED, name: 'Dispatcher on homelab' });
    const store = storeFor(host.socket, { routes, storage });
    try {
      await store.start();
      await settle();
      expect(store.snapshot().dispatcher?.name).toBe('homelab');
      expect((await storage.load())?.name).toBe('Dispatcher on homelab');
      const { canScreens, screenIssue } = store.snapshot().hosts[0];
      expect(canScreens).toBe(true);
      expect(screenIssue).toMatch(mode === 'browser' ? /Weave app/ : /Dispatcher on homelab/);
      await expect(store.actions.listScreens!(HOST)).rejects.toMatchObject({ kind: 'unavailable', message: screenIssue });
      await expect(store.actions.attachScreen!(HOST, 8, 100)).rejects.toMatchObject({ kind: 'unavailable', message: screenIssue });
      await expect(store.actions.attachScreen!(HOST, 0)).rejects.toMatchObject({ kind: 'unavailable', message: screenIssue });
      expect(await store.actions.screenPermissions!(HOST)).toEqual({ screenRecording: true, accessibility: false });
      expect(host.asked.filter((method) => method.startsWith('screens/'))).toEqual(['screens/permissions']);
    } finally { store.stop(); }
  });

  it.each(['released', 'retained', 'denied again', 'no recording', 'no accessibility'] as const)(
    'rechecks access after an App attach refusal without choosing another window (%s)', async (condition) => {
      const denied = { error: { code: HOST_PROTOCOL.errors.screenPermission, message: 'Allow recording.' } };
      const permission = { screenRecording: condition !== 'no recording', accessibility: condition !== 'no accessibility' };
      let requests = 0;
      const host = screenHost({
        'screens/permissions': () => ({ result: permission }),
        'screens/attach': () => {
          if (++requests === 1 || condition === 'denied again') return denied;
          if (condition === 'released') return { error: { code: HOST_PROTOCOL.errors.unknownWindow, message: 'Gone.' } };
          return { result: { ticket: 'existing' } };
        },
      });
      const store = storeFor(host.socket, { routes: {
        ...webRoutes(host.socket),
        local: { find: async () => HOST, connector: host.socket('local', 'local') },
        screenStream: async () => 'ws://local.invalid',
      } });
      const choice = { window: 30, pid: 80, binding: 'a'.repeat(32) };
      try {
        await store.start();
        await settle();
        const attached = store.actions.attachScreen!(HOST, choice.window, choice.pid, choice.binding);
        if (condition === 'retained') await expect(attached).resolves.toMatchObject({ ticket: 'existing' });
        else if (condition === 'released') await expect(attached).rejects.toMatchObject({ kind: 'unknownWindow' });
        else if (condition === 'denied again') await expect(attached).rejects.toMatchObject({ kind: 'unavailable' });
        else await expect(attached).rejects.toMatchObject({
          kind: 'permission', message: condition === 'no recording' ? expect.stringMatching(/recording/i) : expect.stringMatching(/Accessibility/),
        });
        expect(host.params['screens/permissions']).toEqual([{}]);
        expect(host.params['screens/attach']).toEqual(permission.screenRecording && permission.accessibility ? [choice, choice] : [choice]);
        expect(host.asked).not.toContain('screens/keepWindow');
        expect(host.asked).not.toContain('screens/list');
      } finally { store.stop(); }
    },
  );

  it('still reaches this Mac’s local stream when its Dispatcher cannot carry one', async () => {
    const host = screenHost();
    const store = storeFor(host.socket, { routes: {
      ...webRoutes(host.socket),
      local: { find: async () => HOST, connector: host.socket('local', 'local') },
      screenStream: async ({ local }) => local ? 'ws://local.invalid' : 'ws://remote.invalid',
    } });
    try {
      await store.start();
      await settle();
      expect(store.snapshot().hosts[0].screenIssue).toBeUndefined();
      expect(await store.actions.listScreens!(HOST)).toEqual([]);
      expect(await store.actions.attachScreen!(HOST, 0)).toEqual({ url: 'ws://local.invalid', ticket: 'local' });
    } finally { store.stop(); }
  });

});
describe('HostStore and the Dispatcher', () => {
  it('pairs with the Dispatcher and keeps the one record', async () => {
    const host = scriptedHost(() => []);
    const storage = memoryStorage();
    const forgotten: string[] = [];
    const store = storeFor(host.socket, {
      storage,
      keyFor: (keyId) => ({ publicKey: async () => ({ kty: 'EC', crv: 'P-256', x: '', y: '' }), sign: async () => 'signature', forget: async () => { forgotten.push(keyId); } }),
      newKey: async () => ({ keyId: 'new', key: { publicKey: async () => ({ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }), sign: async () => 'signature', forget: async () => { forgotten.push('new'); } } }),
    });
    await store.start();
    // Not paired yet: the pairing screen.
    expect(store.snapshot()).toMatchObject({ hosts: [], threads: [] });
    expect(store.snapshot().dispatcher).toBeUndefined();
    expect(store.snapshot().starting).toBeUndefined();
    expect(forgotten).toEqual([]);

    await store.actions.pairDispatcher({ url: 'https://homelab.example.ts.net:7342', code: 'abcd-efgh', name: 'Test iPad' });
    expect(host.askedDispatcher).toEqual(['dispatcher/hello', 'dispatcher/status', 'hosts/list']);
    expect(store.snapshot().dispatcher).toEqual({ id: DISPATCHER_ID, name: 'homelab', url: 'wss://homelab.example.ts.net:7342', status: 'connected' });
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST, name: 'mac', status: 'connected' }]);
    expect(storage.current()).toEqual({
      dispatcherId: DISPATCHER_ID, name: 'homelab', url: 'wss://homelab.example.ts.net:7342', deviceId: 'd-1', keyId: 'new',
      hosts: [{ id: HOST, name: 'mac' }],
    });
    store.stop();
  });

  it("says why a Host the Dispatcher can't reach isn't connected, and connects once it lists it connected", async () => {
    const host = scriptedHost(() => []);
    host.dispatcher.hosts = [listed({ connected: false, status: 'unreachable', why: 'Its connection dropped 2 minutes ago.' })];
    const store = storeFor(host.socket, { backoff: [20] });
    await store.start();
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST, status: 'unreachable', error: 'Its connection dropped 2 minutes ago.' }]);
    expect(host.connects.opened).toBe(0);

    host.dispatcher.hosts = [listed()];
    await settle(60);
    expect(host.connects.opened).toBe(1);
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST, status: 'connected' }]);
    store.stop();
  });

  it('says why when the Dispatcher no longer reaches a Host it listed, and lists again', async () => {
    const host = scriptedHost(() => []);
    const store = storeFor(host.socket, { backoff: [20] });
    await store.start();
    host.dispatcher.hosts = [listed({ connected: false, status: 'unreachable', why: 'It went away.' })];
    host.close(1006);
    await settle(60);
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST, status: 'unreachable', error: 'It went away.' }]);
    expect(host.askedDispatcher.filter((method) => method === 'hosts/list').length).toBeGreaterThan(1);
    store.stop();
  });

  it('drops a Host the Dispatcher no longer lists, with its threads', async () => {
    const host = scriptedHost(() => []);
    const store = storeFor(host.socket);
    await store.start();
    expect(store.snapshot().hosts).toHaveLength(1);
    expect(host.params['threads/list']).toBeUndefined();
    expect(host.params['threads/watch']).toBeUndefined();
    expect(host.params['agents/list']).toBeUndefined();
    host.dispatcher.hosts = [];
    await store.refresh();
    expect(store.snapshot().hosts).toEqual([]);
    expect(store.snapshot().threads).toEqual([]);
    store.stop();
  });

  it("keeps the Hosts it last listed while the Dispatcher can't be reached, and connects again once it can", async () => {
    const host = scriptedHost(() => []);
    let down = true;
    const socket: SocketOpener = (url, subprotocol) => async (events, signal) => {
      if (down) throw new Error('connection refused');
      return host.socket(url, subprotocol)(events, signal);
    };
    const store = storeFor(socket, { storage: memoryStorage({ ...PAIRED, hosts: [{ id: HOST, name: 'mac' }] }), backoff: [20] });
    await store.start();
    expect(store.snapshot().dispatcher).toMatchObject({ status: 'reconnecting', error: expect.stringContaining("Couldn't reach the Dispatcher") });
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST, name: 'mac' }]);
    expect(host.connects.opened).toBe(0);

    down = false;
    await settle(60);
    expect(store.snapshot().dispatcher?.status).toBe('connected');
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST, status: 'connected' }]);

    // It drops: the Hosts stay as it last listed them, and it comes back.
    down = true;
    host.closeApi(1006);
    await settle(5);
    expect(store.snapshot().dispatcher?.status).toBe('reconnecting');
    expect(store.snapshot().hosts).toMatchObject([{ id: HOST }]);
    down = false;
    await settle(60);
    expect(store.snapshot().dispatcher?.status).toBe('connected');
    store.stop();
  });

  it("stops trying when the Dispatcher refuses the device, and says to pair again", async () => {
    const host = scriptedHost(() => []);
    host.dispatcher.refuse = true;
    const store = storeFor(host.socket, { backoff: [5] });
    await store.start();
    expect(store.snapshot().dispatcher).toMatchObject({ status: 'refused', error: expect.stringContaining('Pair it again') });
    await settle(30);
    expect(host.connects.api).toBe(1);
    await store.refresh();
    expect(host.connects.api).toBe(1);
    store.stop();
  });

  it('forgets the pairing when the Dispatcher revokes the device (4000), and says to pair again', async () => {
    const host = scriptedHost(() => []);
    const storage = memoryStorage(PAIRED);
    const forgotten: string[] = [];
    const store = storeFor(host.socket, {
      storage,
      keyFor: (keyId) => ({
        publicKey: async () => ({ kty: 'EC', crv: 'P-256', x: '', y: '' }),
        sign: async () => 'signature',
        forget: async () => { forgotten.push(keyId); },
      }),
      backoff: [5],
    });
    await store.start();
    store.actions.selectThread(threadKey(HOST, THREAD));
    await settle();
    expect(store.snapshot().thread).toBeUndefined();

    host.close(HOST_PROTOCOL.websocket.closeRevoked, 'the device was revoked');
    await settle(30);
    expect(store.snapshot().dispatcher).toMatchObject({ status: 'revoked', error: expect.stringContaining('Pair it again') });
    expect(store.snapshot().hosts).toEqual([]);
    expect(store.snapshot().threads).toEqual([]);
    expect(store.snapshot().thread).toBeUndefined();
    expect(forgotten).toEqual(['k']);
    expect(storage.current()).toBeUndefined();
    // Nothing to connect with: coming to the front, or asking, tries nothing.
    await store.refresh();
    await store.actions.reconnectDispatcher();
    expect(host.connects.api).toBe(1);
    expect(host.connects.opened).toBe(1);
    store.stop();
  });

  it('forgets the Dispatcher and its key when asked', async () => {
    const host = scriptedHost(() => []);
    const storage = memoryStorage(PAIRED);
    const forgotten: string[] = [];
    const store = storeFor(host.socket, {
      storage,
      keyFor: (keyId) => ({ publicKey: async () => ({ kty: 'EC', crv: 'P-256', x: '', y: '' }), sign: async () => 'signature', forget: async () => { forgotten.push(keyId); } }),
    });
    await store.start();
    await store.actions.forgetDispatcher();
    expect(store.snapshot().dispatcher).toBeUndefined();
    expect(store.snapshot().hosts).toEqual([]);
    expect(forgotten).toEqual(['k']);
    expect(storage.current()).toBeUndefined();
    store.stop();
  });
});

describe('HostStore reconnecting', () => {
  it("says why the Host refused the device's hello, and doesn't try again (4002)", async () => {
    const host = scriptedHost(() => [], {
      'host/hello': () => {
        setTimeout(() => host.close(HOST_PROTOCOL.websocket.closeUnauthenticated, 'not authenticated'));
        return { error: { code: HOST_PROTOCOL.errors.unauthenticated, message: "this device couldn't be authenticated" } };
      },
    });
    const store = storeFor(host.socket, { backoff: [5] });
    await store.start();
    await settle(30);
    expect(store.snapshot().hosts).toMatchObject([{
      status: 'disconnected',
      error: "The Host refused this device (this device couldn't be authenticated).",
    }]);
    await store.refresh();
    expect(host.connects.opened).toBe(1);
    store.stop();
  });

  it('tries again after a close during hello, unless the Host gave up on the hello (4002)', async () => {
    let code = 1006;
    const host = scriptedHost(() => [], {
      'host/hello': () => {
        setTimeout(() => host.close(code));
        return 'silent';
      },
    });
    const store = storeFor(host.socket, { backoff: [5] });
    await store.start();
    await settle(30);
    expect(host.connects.opened).toBeGreaterThan(1);
    expect(store.snapshot().hosts[0].status).toBe('reconnecting');

    code = HOST_PROTOCOL.websocket.closeUnauthenticated;
    await settle(30);
    const opened = host.connects.opened;
    expect(store.snapshot().hosts[0]).toMatchObject({ status: 'disconnected', error: expect.stringContaining('refused this device') });
    await settle(30);
    expect(host.connects.opened).toBe(opened);
    store.stop();
  });

  it('shows a Host that shares no protocol version as needing another version of the app, with its range', async () => {
    let range = { min: APP_PROTOCOL.max + 1, max: APP_PROTOCOL.max + 2 };
    const host = scriptedHost(() => [], {
      'host/hello': () => ({ error: { code: HOST_PROTOCOL.errors.incompatibleProtocol, message: 'no common version', data: range } }),
    });
    const store = storeFor(host.socket, { backoff: [5] });
    await store.start();
    const app = APP_PROTOCOL.min === APP_PROTOCOL.max ? `version ${APP_PROTOCOL.min}` : `versions ${APP_PROTOCOL.min} to ${APP_PROTOCOL.max}`;
    expect(store.snapshot().hosts).toMatchObject([{
      status: 'incompatible',
      error: `This Host needs a newer version of the app: it speaks protocol versions ${range.min} to ${range.max}; this app speaks ${app}.`,
    }]);
    await settle(30);
    expect(host.connects.opened).toBe(1);

    range = { min: APP_PROTOCOL.min - 1, max: APP_PROTOCOL.min - 1 };
    await store.actions.reconnectHost(HOST);
    expect(store.snapshot().hosts[0].error).toBe(
      `This Host needs an older version of the app, or a newer weave on its computer: it speaks protocol version ${range.min}; this app speaks ${app}.`,
    );
    store.stop();
  });

  it('replaces a connection that no longer answers when the app comes to the front, and keeps one that does', async () => {
    let silent = false;
    const host = scriptedHost(() => [], { 'host/status': () => silent ? 'silent' : undefined });
    const store = storeFor(host.socket, { probeTimeout: 20 });
    await store.start();
    await store.refresh();
    expect(host.connects.opened).toBe(1);

    // Silent, as over a network that's gone.
    silent = true;
    const refreshing = store.refresh();
    silent = false;
    await refreshing;
    expect(host.connects.opened).toBe(2);
    expect(store.snapshot().hosts[0].status).toBe('connected');
    expect(store.snapshot().error).toBeUndefined();
    store.stop();
  });

  it('tries again at once when the app comes to the front, rather than waiting out the backoff', async () => {
    const host = scriptedHost(() => []);
    const store = storeFor(host.socket, { backoff: [60_000] });
    await store.start();
    host.close(1006);
    await settle();
    expect(store.snapshot().hosts[0].status).toBe('reconnecting');
    await store.refresh();
    expect(host.connects.opened).toBe(2);
    expect(store.snapshot().hosts[0].status).toBe('connected');
    store.stop();
  });

  it('gives up on a try that never opens, and tries again', async () => {
    const host = scriptedHost(() => []);
    host.connects.hang = 1;
    const store = storeFor(host.socket, { connectTimeout: 20, backoff: [5] });
    await store.start();
    expect(store.snapshot().hosts[0]).toMatchObject({ status: 'reconnecting', error: expect.stringContaining("didn't answer") });
    await settle(30);
    expect(store.snapshot().hosts[0].status).toBe('connected');
    expect(host.connects.opened).toBe(1);
    store.stop();
  });
});

describe('HostStore terminals', () => {
  const hello = (features: string[]) => () => ({
    result: { protocol: 3, clientId: 'c1', host: { id: HOST, version: '0', pid: 1, startedAt: 0 }, features, acp: { protocolVersion: 1 }, device: { id: 'd-1', name: 'iPad' } },
  });
  const terminal = (id: string, extra: Record<string, unknown> = {}) => ({ id, scope: '/work', size: { cols: 80, rows: 24 }, startedAt: 1, ...extra });

  it("lists the Session on screen's terminals and keeps them up to date, until it's left", async () => {
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': () => ({ result: { scope: '/work', terminals: [terminal('t-1', { openedFrom: THREAD, command: { running: true, command: 'cargo test' } })] } }),
      'terminals/new': (params) => ({ result: { terminal: terminal('t-3', { openedFrom: (params as { openedFrom: string }).openedFrom }) } }),
      'terminals/attach': () => ({ result: { ticket: 'k2Vx', expiresAt: 30_000 } }),
      'terminals/setLabel': (params) => ({ result: { terminal: terminal('t-3', { label: (params as { label?: string }).label }) } }),
    });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(sessionKey(HOST, '/work'));
    store.actions.selectThread(threadKey(HOST, THREAD));
    await settle();
    expect(store.snapshot().hosts[0].canTerminals).toBe(true);
    expect(host.params['terminals/watch']).toEqual([{ directory: '/work' }]);
    expect(store.snapshot().session?.terminals).toEqual([
      { id: 't-1', scope: '/work', openedFrom: THREAD, size: { cols: 80, rows: 24 }, command: { running: true, command: 'cargo test' }, startedAt: 1 },
    ]);

    // Another client's terminal in the worktree, a change, and one of another worktree's.
    host.notify('terminals/updated', { terminal: terminal('t-2', { title: 'nvim' }) });
    host.notify('terminals/updated', { terminal: terminal('t-1', { command: { running: false, exitCode: 1 } }) });
    host.notify('terminals/updated', { terminal: { ...terminal('t-9'), scope: '/elsewhere' } });
    await settle();
    expect(store.snapshot().session?.terminals?.map(({ id, title, command }) => ({ id, title, command }))).toEqual([
      { id: 't-1', title: undefined, command: { running: false, exitCode: 1 } },
      { id: 't-2', title: 'nvim', command: undefined },
    ]);
    host.notify('terminals/removed', { id: 't-1', scope: '/work', exitCode: 0 });
    await settle();
    expect(store.snapshot().session?.terminals?.map(({ id }) => id)).toEqual(['t-2']);

    // A new one is the Session's, in its directory.
    expect(await store.actions.newTerminal()).toBe('t-3');
    expect(host.params['terminals/new']).toEqual([{ directory: '/work' }]);
    expect(store.snapshot().session?.terminals?.map(({ id }) => id)).toEqual(['t-2', 't-3']);
    // Its stream is on the Host's own listener.
    expect(await store.actions.attachTerminal('t-3')).toEqual({ url: 'wss://homelab', ticket: 'k2Vx', carry: { dispatcherId: DISPATCHER_ID, deviceId: 'd-1', keyId: 'k', host: HOST } });
    await store.actions.renameTerminal('t-3', '  tests ');
    expect(store.snapshot().session?.terminals?.find(({ id }) => id === 't-3')?.label).toBe('tests');
    await store.actions.renameTerminal('t-3', '');
    expect(host.params['terminals/setLabel']).toEqual([{ id: 't-3', label: 'tests' }, { id: 't-3' }]);

    // Leaving the thread keeps them; leaving the Session lets them go.
    store.actions.selectThread(undefined);
    await settle();
    expect(host.asked).not.toContain('terminals/unwatch');
    store.actions.selectSession?.(undefined);
    await settle();
    expect(host.params['terminals/unwatch']).toEqual([{ scope: '/work' }]);
    expect(store.snapshot().session).toBeUndefined();
    store.stop();
  });

  it('keeps late terminal messages from A out of B while B is still opening', async () => {
    const watch = delayedReply();
    const create = delayedReply();
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': (params) => (params as { directory: string }).directory === '/work'
        ? { result: { scope: '/work', terminals: [terminal('A')] } } : watch.result,
      'terminals/new': () => create.result,
    });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(sessionKey(HOST, '/work'));
    await settle();
    const started = store.actions.newTerminal();
    store.actions.selectSession?.(sessionKey(HOST, '/other'));
    host.notify('terminals/updated', { terminal: terminal('A', { title: 'finished' }) });
    create.finish({ result: { terminal: terminal('created-in-A') } });
    await started;
    await settle();
    expect(store.snapshot().session?.directory).toBe('/other');
    expect(store.snapshot().session?.terminals).toBeUndefined();
    expect(host.asked).not.toContain('sessions/set');
    expect(host.asked).not.toContain('sessions/end');
    watch.finish({ result: { scope: '/other', terminals: [terminal('B', { scope: '/other' })] } });
    await settle();
    expect(store.snapshot().session?.terminals?.map((term) => term.id)).toEqual(['B']);
    store.stop();
  });

  it('adds a terminal created during a pending watch only after the full list arrives', async () => {
    const watch = delayedReply();
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': () => watch.result,
      'terminals/new': () => ({ result: { terminal: terminal('fresh') } }),
    });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(sessionKey(HOST, '/work/subdir'));
    expect(await store.actions.newTerminal()).toBe('fresh');
    host.notify('terminals/updated', { terminal: terminal('fresh', { title: 'ready' }) });
    await settle();
    expect(store.snapshot().session?.terminals).toBeUndefined();
    watch.finish({ result: { scope: '/work', terminals: [terminal('existing')] } });
    await settle();
    expect(store.snapshot().session?.terminals?.map((term) => [term.id, term.title])).toEqual([
      ['existing', undefined], ['fresh', 'ready'],
    ]);
    store.stop();
  });

  it('keeps updates from another device while the terminal watch is opening', async () => {
    const watch = delayedReply();
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': () => watch.result,
    });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(sessionKey(HOST, '/work'));
    host.notify('terminals/updated', { terminal: terminal('remote', { title: 'running' }) });
    host.notify('terminals/removed', { id: 'ended', scope: '/work' });
    host.notify('terminals/updated', { terminal: terminal('elsewhere', { scope: '/other' }) });
    await settle();
    expect(store.snapshot().session?.terminals).toBeUndefined();
    watch.finish({ result: { scope: '/work', terminals: [terminal('ended'), terminal('original')] } });
    await settle();
    expect(store.snapshot().session?.terminals?.map(({ id }) => id)).toEqual(['original', 'remote']);
    store.stop();
  });

  it('confirms only actual terminal exits and repairs a missed remote addition in the same Session', async () => {
    const check = delayedReply();
    let count = 0;
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': () => ++count === 1 ? { result: { scope: '/work', terminals: [] } } : check.result,
    });
    const store = storeFor(host.socket);
    await store.start();
    const key = sessionKey(HOST, '/work');
    store.actions.selectSession?.(key);
    await settle();
    const one = store.actions.confirmTerminalExits(key, ['remote', 'gone']);
    const two = store.actions.confirmTerminalExits(key, ['remote', 'racing']);
    host.notify('terminals/updated', { terminal: terminal('racing') });
    await settle();
    check.finish({ result: { scope: '/work', terminals: [terminal('remote')] } });
    expect(await one).toEqual(['gone']);
    expect(await two).toEqual([]);
    expect(count).toBe(2);
    expect(store.snapshot().session?.terminals?.map(({ id }) => id)).toEqual(['remote', 'racing']);
    expect(host.asked).not.toContain('sessions/set');
    expect(host.asked).not.toContain('sessions/end');
    store.stop();
  });

  it('does not use a check started before a new split arrived to prune that split', async () => {
    const old = delayedReply();
    let count = 0;
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals, HOST_PROTOCOL.features.sessions]),
      'sessions/watch': () => ({ result: { sessions: [] } }),
      'terminals/watch': () => {
        count += 1;
        if (count === 2) return old.result;
        return { result: { scope: '/work', terminals: count > 2 ? [terminal('new')] : [] } };
      },
    });
    const store = storeFor(host.socket);
    await store.start();
    const key = sessionKey(HOST, '/work');
    store.actions.selectSession?.(key);
    await settle();
    const first = store.actions.confirmTerminalExits(key, ['old']);
    host.notify('sessions/updated', { session: {
      directory: '/work', revision: 2, createdAt: 1, threads: [], terminals: ['new'],
      layout: { version: 2, tabs: [{ id: 't', root: { kind: 'block', ...terminalBlock('new', 'b') } }] },
    } });
    await settle();
    const second = store.actions.confirmTerminalExits(key, ['new']);
    old.finish({ result: { scope: '/work', terminals: [] } });
    expect(await first).toEqual([]);
    expect(await second).toEqual([]);
    expect(count).toBe(3);
    expect(store.snapshot().session?.terminals?.map(({ id }) => id)).toEqual(['new']);
    store.stop();
  });

  it.each(['left', 'failed', 'different scope'])('does not confirm exits when the check is invalid (%s)', async (reason) => {
    const check = delayedReply();
    let first = true;
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': () => first ? { result: { scope: '/work', terminals: [] } } : check.result,
    });
    const store = storeFor(host.socket);
    await store.start();
    const key = sessionKey(HOST, '/work');
    store.actions.selectSession?.(key);
    await settle();
    first = false;
    const confirmed = store.actions.confirmTerminalExits(key, ['maybe']);
    if (reason === 'left') store.actions.selectSession?.(undefined);
    check.finish(reason === 'failed' ? { error: { code: -32603, message: 'Offline' } }
      : { result: { scope: reason === 'different scope' ? '/other' : '/work', terminals: [] } });
    expect(await confirmed).toEqual([]);
    expect(host.asked).not.toContain('sessions/end');
    store.stop();
  });

  it.each([true, false])('releases an obsolete watch only after resolving whether it shares the new scope (%s)', async (same) => {
    const a = delayedReply();
    const b = delayedReply();
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.terminals]),
      'terminals/watch': (params) => (params as { directory: string }).directory === '/work/a' ? a.result : b.result,
    });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(sessionKey(HOST, '/work/a'));
    store.actions.selectSession?.(sessionKey(HOST, same ? '/work/b' : '/other'));
    a.finish({ result: { scope: '/work', terminals: [] } });
    await settle();
    expect(host.asked).not.toContain('terminals/unwatch');
    b.finish({ result: { scope: same ? '/work' : '/other', terminals: [] } });
    await settle();
    expect(host.params['terminals/unwatch'] ?? []).toEqual(same ? [] : [{ scope: '/work' }]);
    store.stop();
  });

  it("doesn't ask a Host without terminals for them", async () => {
    const host = scriptedHost(() => []);
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(sessionKey(HOST, '/work'));
    await settle();
    expect(host.asked).not.toContain('terminals/watch');
    expect(store.snapshot().hosts[0].canTerminals).toBeUndefined();
    expect(store.snapshot().session).not.toHaveProperty('terminals');
    store.stop();
  });

  it("says a worktree's terminals keep it, as its threads do", async () => {
    const busy = (data: unknown) => () => ({ error: { code: HOST_PROTOCOL.errors.worktreeBusy, message: 'busy', data } });
    const removal = async (data: unknown) => {
      const host = scriptedHost(() => [], { 'worktrees/remove': busy(data) });
      const store = storeFor(host.socket);
      await store.start();
      await settle();
      const removed = store.actions.removeWorktree({ hostId: HOST, path: '/work.feature' });
      await expect(removed).rejects.toThrow();
      store.stop();
      return removed.catch((error: Error) => error.message);
    };
    expect(await removal({ threads: [THREAD], terminals: [] }))
      .toBe('A thread in it is running a turn or waiting on you. Let it finish, or stop it, first.');
    expect(await removal({ threads: [], terminals: ['t-1'] }))
      .toBe('A terminal in it is running a command. Let it finish, or stop it, first.');
    expect(await removal({ threads: [THREAD], terminals: ['t-1'] }))
      .toBe('A thread in it is running a turn or waiting on you, and a terminal in it is running a command. Let them finish, or stop them, first.');
  });
});

describe('HostStore Sessions', () => {
  const hello = (features: string[]) => () => ({
    result: { protocol: 3, clientId: 'c1', host: { id: HOST, version: '0', pid: 1, startedAt: 0 }, features, acp: { protocolVersion: 1 }, device: { id: 'd-1', name: 'iPad' } },
  });
  const KEY = sessionKey(HOST, '/work');
  const blocks = (store: HostStore) => layoutBlocks(store.snapshot().session!.layout).map((block) => threadOf(block) ?? block.type);

  /**
   * A Host that keeps Sessions and what's in them: it saves what's set under the next revision,
   * unless told to conflict, and counts what's added as the Session's.
   */
  const sessionsHost = (kept: { revision: number; layout?: unknown; threads?: string[]; ended?: boolean } = { revision: 0 }, apps = false) => {
    const conflicts = { next: 0 };
    const host = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.sessions, HOST_PROTOCOL.features.sessionsAdd, ...(apps ? [
        HOST_PROTOCOL.features.screens, HOST_PROTOCOL.features.screensDisplay,
        HOST_PROTOCOL.features.screensAppWindows, HOST_PROTOCOL.features.screensSurfaces,
      ] : [])]),
      'screens/keepWindow': () => ({ result: { ok: true } }),
      'screens/attach': () => ({ result: { ticket: 'local' } }),
      'sessions/watch': () => ({ result: { sessions: kept.revision > 0 || kept.layout ? [{ directory: '/work', revision: kept.revision, layout: kept.layout ?? null, createdAt: 1, threads: kept.threads ?? [], terminals: [] }] : [] } }),
      'sessions/get': () => kept.ended ? { error: { code: HOST_PROTOCOL.errors.noSession, message: 'no Session', data: 'there is no Session at /work' } } : ({ result: { session: { directory: '/work', revision: kept.revision, layout: kept.layout ?? null, createdAt: 1, threads: kept.threads ?? [] } } }),
      'sessions/add': (params) => {
        const { threads = [] } = params as { threads?: string[] };
        if (threads.includes('gone')) return { error: { code: -32602, message: 'Invalid params', data: "the thread gone isn't in /work" } };
        kept.threads = [...new Set([...(kept.threads ?? []), ...threads])];
        return { result: { session: { directory: '/work', revision: kept.revision, layout: kept.layout ?? null, createdAt: 1, updatedAt: 2, threads: kept.threads, terminals: [] } } };
      },
      'sessions/set': (params) => {
        const { layout, ifRevision } = params as { layout: unknown; ifRevision?: number };
        if (conflicts.next > 0 || (ifRevision !== undefined && ifRevision !== kept.revision)) {
          conflicts.next = Math.max(0, conflicts.next - 1);
          return { error: { code: HOST_PROTOCOL.errors.revisionConflict, message: 'another client saved first', data: { revision: kept.revision } } };
        }
        kept.revision += 1;
        kept.layout = layout;
        return { result: { session: { directory: '/work', revision: kept.revision, layout, createdAt: 1, updatedAt: 2, threads: kept.threads ?? [] } } };
      },
    });
    return { host, kept, conflicts };
  };
  /** A layout another device saved: its Blocks docked side by side. */
  const sideBySide = (...shown: ReturnType<typeof threadBlock>[]) => ({
    version: 2,
    tabs: [{ id: 't', root: shown.length === 1 ? { kind: 'block', ...shown[0] } : { kind: 'row', children: shown.map((block) => ({ kind: 'block', ...block })) } }],
  });

  const safari = { id: 20, pid: 42, onScreen: true, title: 'Docs', app: 'Safari', width: 1000, height: 700, scale: 2 };
  it('saves the chosen App Block through a revision conflict, then keeps exactly that window before any view', async () => {
    const { host, conflicts } = sessionsHost({ revision: 1, layout: sideBySide(threadBlock(THREAD, 't1')) }, true);
    const layers = { open: async () => { throw new Error('Only the viewer opens a layer'); } };
    const store = storeFor(host.socket, { routes: {
      ...webRoutes(host.socket),
      local: { find: async () => HOST, connector: host.socket('local', 'local') },
      screenStream: async () => 'ws://local.invalid', screenLayers: layers,
    } });
    try {
      await store.start();
      await settle();
      expect(store.snapshot().hosts[0].canAppWindows).toBe(true);
      conflicts.next = 1;
      const block = appBlock(safari, 'my-app');
      await store.actions.keepWindow!(KEY, block, (layout) => place(layout, block));
      const choice = { window: 20, pid: 42, binding: screenOf(block)!.binding };
      expect(host.params['screens/keepWindow']).toEqual([{ ...choice, directory: '/work' }]);
      expect(host.asked.filter((name) => name === 'sessions/set' || name.startsWith('screens/')))
        .toEqual(['sessions/set', 'sessions/set', 'screens/keepWindow']);
      expect(await store.actions.attachScreen!(HOST, 20, 42, choice.binding))
        .toEqual({ url: 'ws://local.invalid', ticket: 'local', layers });
      expect(host.params['screens/attach']).toEqual([choice]);
    } finally { store.stop(); }
  });

  it.each(['removed', 'disconnected', 'replaced'] as const)('never keeps a window for a Block %s before the layout save completes', async (event) => {
    const { host } = sessionsHost({ revision: 1, layout: sideBySide(threadBlock(THREAD, 't1')) }, true);
    const store = storeFor(host.socket);
    try {
      await store.start();
      await settle();
      const block = appBlock(safari);
      const action = store.actions.keepWindow!(KEY, block, (layout) => place(layout, block));
      if (event === 'disconnected') host.close(HOST_PROTOCOL.websocket.closeRevoked);
      else {
        const other = appBlock({ ...safari, id: 21 }, block.id);
        store.actions.updateLayout!(KEY, (layout) => {
          const left = removeBlock(layout, block.id);
          return event === 'removed' ? left : place(left, other);
        });
      }
      await expect(action).rejects.toThrow(/could not be saved/);
      await settle();
      expect(host.asked).not.toContain('screens/keepWindow');
    } finally { store.stop(); }
  });

  it('loading a saved App Block never asks the Mac to move, list or stream windows', async () => {
    const { host } = sessionsHost({ revision: 1, layout: sideBySide(appBlock(safari)) }, true);
    const store = storeFor(host.socket);
    try {
      await store.start();
      await settle();
      store.actions.selectSession?.(KEY);
      await settle();
      expect(store.snapshot().session?.layout.tabs).toHaveLength(1);
      expect(host.asked.filter((name) => name.startsWith('screens/'))).toEqual([]);
    } finally { store.stop(); }
  });

  it.each(['revoked', 'forgotten'])('removes saved Session paths, Blocks and ownership when a pairing is %s', async (how) => {
    const { host } = sessionsHost({ revision: 1, layout: sideBySide(threadBlock(THREAD, 'b-1')), threads: [THREAD] });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    expect(store.snapshot().known?.[0]?.layout).toBeDefined();
    if (how === 'revoked') host.close(HOST_PROTOCOL.websocket.closeRevoked);
    else await store.actions.forgetDispatcher();
    await settle();
    const model = store.snapshot();
    expect(model.known).toEqual([]);
    expect(model.session).toBeUndefined();
    expect(indexWork(model, sessionSummaries(model))).toEqual([]);
    store.stop();
  });

  it('keeps Host threads out of search while disconnected and renegotiates ownership on reconnect', async () => {
    let owns = true;
    const threads = [THREAD, 'outside'].map((sessionId) => ({
      info: { sessionId, cwd: '/work' }, agentId: 'claude', state: 'open', activity: 'idle', clients: 0, headless: false,
    }));
    const host = scriptedHost(() => [], {
      'host/hello': () => hello([HOST_PROTOCOL.features.sessions, ...(owns ? [HOST_PROTOCOL.features.sessionsAdd] : [])])(),
      'threads/list': () => ({ result: { threads } }),
      'sessions/watch': () => ({ result: { sessions: [{ directory: '/work', revision: 1, threads: [THREAD], terminals: [], createdAt: 1 }] } }),
    });
    const store = storeFor(host.socket, { backoff: [60_000] });
    const indexed = () => {
      const model = store.snapshot();
      return indexWork(model, sessionSummaries(model)).filter((item) => item.kind === 'Thread').map((item) => item.key).sort();
    };
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    expect(indexed()).toEqual([]);
    host.close(1006);
    await settle();
    expect(store.snapshot().hosts[0].status).not.toBe('connected');
    expect(store.snapshot().session?.own?.threads).toEqual([THREAD]);
    expect(indexed()).toEqual([]);
    owns = false;
    await store.actions.reconnectHost(HOST);
    await settle();
    expect(store.snapshot().session?.own).toBeUndefined();
    expect(indexed()).toEqual([]);
    store.stop();
  });

  it('shows a Session with no layout as an empty tab, saves one once it has a Block, and has its Host count what Blocks show as its own', async () => {
    const { host, kept } = sessionsHost();
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    expect(host.asked).toContain('sessions/watch');
    // Nothing is placed for the person: its directory's thread is no Block of it, nor its own.
    expect(store.snapshot().session).toMatchObject({ key: KEY, hostId: HOST, directory: '/work', saved: false, own: { threads: [], terminals: [] } });
    expect(blocks(store)).toEqual([]);
    expect(host.asked).not.toContain('sessions/set');

    store.actions.updateLayout?.(KEY, (layout) => placeBlock(layout, threadBlock(THREAD, 'b-1'), { tab: layout.tabs[0].id }));
    // Here at once, and on the Host under the revision it was made on.
    expect(blocks(store)).toEqual([THREAD]);
    await settle();
    expect(host.params['sessions/set']).toEqual([{ directory: '/work', layout: kept.layout, ifRevision: 0 }]);
    expect(store.snapshot().session).toMatchObject({ saved: true });

    // What a Block shows is the Session's from then on: asked once each, and one that's gone not again.
    store.actions.addToSession?.(KEY, { threads: [THREAD, 'gone'], terminals: [] });
    await settle();
    store.actions.addToSession?.(KEY, { threads: [THREAD, 'gone'], terminals: [] });
    await settle();
    expect(host.params['sessions/add']).toEqual([{ directory: '/work', threads: [THREAD] }, { directory: '/work', threads: ['gone'] }]);
    expect(store.snapshot().session).toMatchObject({ saved: true, own: { threads: [THREAD], terminals: [] } });
    expect(blocks(store)).toEqual([THREAD]);
    // The list has it with its layout, as every Session's, for the sidebar's Threads view (WVE-231).
    expect(store.snapshot().known).toEqual([{ hostId: HOST, directory: '/work', threads: [THREAD], terminals: [], keepsOwn: true, updatedAt: 2, layout: store.snapshot().session?.layout }]);
    store.stop();
  });

  it("takes another device's layout, and makes its own change again on top of one saved first", async () => {
    const { host, kept, conflicts } = sessionsHost({ revision: 1, layout: sideBySide(threadBlock(THREAD, 'b-1')), threads: [THREAD] });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    const own = layoutBlocks(store.snapshot().session!.layout)[0];
    expect(blocks(store)).toEqual([THREAD]);

    // Another device arranged it: this one shows that.
    const theirs = sideBySide(own, threadBlock('s-9', 'b-9'));
    kept.revision = 4;
    kept.layout = theirs;
    host.notify('sessions/updated', { session: { directory: '/work', revision: 4, layout: theirs, createdAt: 1 } });
    await settle();
    expect(blocks(store)).toEqual([THREAD, 's-9']);

    // It saves again before this device's change arrives: the change is made on what it saved.
    const newer = sideBySide(own, threadBlock('s-9', 'b-9'), threadBlock('s-10', 'b-10'));
    kept.revision = 5;
    kept.layout = newer;
    store.actions.updateLayout?.(KEY, (layout) => placeBlock(layout, threadBlock('s-2', 'b-2'), { beside: own.id, side: 'right' }));
    expect(blocks(store)).toEqual([THREAD, 's-2', 's-9']);
    await settle();
    expect(host.params['sessions/set'].map((params) => (params as { ifRevision: number }).ifRevision)).toEqual([4, 5]);
    expect(host.asked.filter((method) => method === 'sessions/get')).toHaveLength(1);
    expect(blocks(store)).toEqual([THREAD, 's-2', 's-9', 's-10']);
    expect(conflicts.next).toBe(0);

    // The Session ends, as with its worktree: nothing of it is left.
    host.notify('sessions/ended', { directory: '/work' });
    await settle();
    expect(store.snapshot().known).toEqual([]);
    expect(blocks(store)).toEqual([]);
    store.stop();
  });

  it("drops a change to a Session another device ended first, and shows no empty tab among others", async () => {
    const layout = { version: 2, tabs: [{ id: 'e' }, { id: 't', root: { kind: 'block', ...threadBlock(THREAD, 'b-1') } }] };
    const { host, kept } = sessionsHost({ revision: 3, layout, threads: [THREAD] });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    // A tab left empty before tabs were made by their first Block (WVE-228).
    expect(store.snapshot().session?.layout.tabs.map(({ id }) => id)).toEqual(['t']);

    // Its last Block went on another device, which ended it; this one hasn't heard when it saves.
    kept.ended = true;
    kept.revision = 0;
    kept.layout = undefined;
    store.actions.updateLayout?.(KEY, (current) => placeBlock(current, threadBlock('s-2', 'b-2'), { tab: 't' }));
    await settle();
    // Not made again from this device's change.
    expect(host.params['sessions/set']).toHaveLength(1);
    expect(store.snapshot().known).toEqual([]);
    expect(blocks(store)).toEqual([]);
    store.stop();
  });

  it('keeps a layout to itself on a Host from before Sessions', async () => {
    const host = scriptedHost(() => []);
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    expect(host.asked).not.toContain('sessions/watch');
    store.actions.updateLayout?.(KEY, (layout) => placeBlock(layout, threadBlock('s-2', 'b-2'), { tab: layout.tabs[0].id }));
    await settle();
    expect(blocks(store)).toEqual(['s-2']);
    expect(host.asked).not.toContain('sessions/set');
    // It keeps nothing of what's whose either: everything in the directory is the Session's.
    expect(store.snapshot().session).not.toHaveProperty('own');
    expect(store.snapshot().session?.saved).toBe(false);
    store.stop();
  });

  it('ends a Session on its Host, for good, and says why the Host wouldn’t', async () => {
    const { host, kept } = sessionsHost({ revision: 2, layout: { version: 1, tabs: [{ id: 't' }] } });
    const store = storeFor(host.socket);
    await store.start();
    store.actions.selectSession?.(KEY);
    await settle();
    // Only a Host whose `sessions/end` closes what's in the Session says so.
    expect(store.snapshot().hosts[0].canEndSessions).toBeUndefined();
    expect(store.snapshot().known).toHaveLength(1);
    await store.actions.endSession?.(KEY);
    expect(host.params['sessions/end']).toEqual([{ directory: '/work' }]);
    // Gone here at once: off the list, and off the screen.
    expect(store.snapshot().known).toEqual([]);
    expect(store.snapshot().session).toBeUndefined();
    expect(kept.revision).toBe(2);
    store.stop();

    const busy = scriptedHost(() => [], {
      'host/hello': hello([HOST_PROTOCOL.features.sessions, HOST_PROTOCOL.features.sessionsEnd]),
      'sessions/end': () => ({ error: { code: HOST_PROTOCOL.errors.sessionBusy, message: 'busy', data: { threads: [], terminals: ['t-1'] } } }),
    });
    const refused = storeFor(busy.socket);
    await refused.start();
    await settle();
    expect(refused.snapshot().hosts[0].canEndSessions).toBe(true);
    await expect(refused.actions.endSession?.(KEY)).rejects.toThrow('A terminal in it is running a command. Let it finish, or stop it, first.');
    refused.stop();
  });

  it("lists the person's Projects from a Dispatcher that keeps them", async () => {
    const host = scriptedHost(() => [], {
      'dispatcher/hello': () => ({ result: { protocol: DISPATCHER.protocol, version: '0', id: DISPATCHER_ID, device: { id: 'd-1', name: 'iPad' }, features: [DISPATCHER.features.projects] } }),
      'projects/list': () => ({ result: { projects: [{ id: 'p-1', name: 'weave', kind: 'git', locations: [{ hostId: HOST, path: '/work' }], createdAt: 1, updatedAt: 1 }] } }),
    });
    const store = storeFor(host.socket);
    await store.start();
    await settle();
    expect(host.askedDispatcher).toContain('projects/list');
    expect(store.snapshot().projects).toEqual([{ id: 'p-1', name: 'weave', kind: 'git', locations: [{ hostId: HOST, path: '/work' }] }]);
    expect(store.snapshot().canManageProjects).toBe(true);
    store.stop();

    // One that doesn't isn't asked.
    const plain = scriptedHost(() => []);
    const without = storeFor(plain.socket);
    await without.start();
    await settle();
    expect(plain.askedDispatcher).not.toContain('projects/list');
    expect(without.snapshot()).not.toHaveProperty('projects');
    expect(without.snapshot()).not.toHaveProperty('canManageProjects');
    without.stop();
  });

  it('adds, changes and removes a Project through the Dispatcher, and lists it at once', async () => {
    const weave = { id: 'p-1', name: 'weave', kind: 'git', remote: 'github.com/veezee/weave', locations: [{ hostId: HOST, path: '/work' }], createdAt: 1, updatedAt: 1 };
    const sent: Record<string, unknown> = {};
    const host = scriptedHost(() => [], {
      'dispatcher/hello': () => ({ result: { protocol: DISPATCHER.protocol, version: '0', id: DISPATCHER_ID, device: { id: 'd-1', name: 'iPad' }, features: [DISPATCHER.features.projects] } }),
      'projects/list': () => ({ result: { projects: [weave] } }),
      'projects/add': (params) => {
        sent.add = params;
        const { name, location } = params as { name: string; location: { hostId: string; path: string; kind: string } };
        return name === 'weave'
          ? { error: { code: -32602, message: "there's a Project called weave already" } }
          : { result: { project: { id: 'p-2', name, kind: location.kind, locations: [{ hostId: location.hostId, path: location.path }], createdAt: 2, updatedAt: 2 } } };
      },
      'projects/update': (params) => {
        sent.update = params;
        return { result: { project: { ...weave, name: (params as { name?: string }).name ?? weave.name, locations: [] } } };
      },
      'projects/remove': (params) => {
        sent.remove = params;
        return { result: {} };
      },
      'worktrees/list': () => ({ result: { repo: '/work', remote: 'github.com/veezee/weave', worktrees: [{ path: '/work', branch: 'main', primary: true }] } }),
    });
    const store = storeFor(host.socket);
    await store.start();
    await settle();
    const names = () => store.snapshot().projects?.map(({ name }) => name);

    // Where a directory lies in git, with the remote a clone is known by.
    const found = await store.actions.listWorktrees({ hostId: HOST, path: '/work/tui' });
    expect(found).toMatchObject({ repo: '/work', remote: 'github.com/veezee/weave' });

    const added = await store.actions.addProject?.({ name: 'odin', location: { hostId: HOST, path: '/srv/odin', kind: 'directory' } });
    expect(sent.add).toEqual({ name: 'odin', location: { hostId: HOST, path: '/srv/odin', kind: 'directory' } });
    expect(added).toEqual({ id: 'p-2', name: 'odin', kind: 'directory', locations: [{ hostId: HOST, path: '/srv/odin' }] });
    expect(names()).toEqual(['odin', 'weave']);
    // A refusal is in the Dispatcher's words.
    await expect(store.actions.addProject?.({ name: 'weave', location: { hostId: HOST, path: '/x', kind: 'directory' } })).rejects.toThrow("there's a Project called weave already");

    const renamed = await store.actions.updateProject?.('p-1', { name: 'loom', removeHost: HOST });
    expect(sent.update).toEqual({ project: 'p-1', name: 'loom', removeHost: HOST });
    expect(renamed).toMatchObject({ id: 'p-1', name: 'loom', locations: [] });
    expect(names()).toEqual(['loom', 'odin']);

    await store.actions.removeProject?.('p-2');
    expect(sent.remove).toEqual({ project: 'p-2' });
    expect(names()).toEqual(['loom']);
    store.stop();
  });

});
