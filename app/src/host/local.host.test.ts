// @vitest-environment node
/// <reference types="bun" />
// This computer's own Host, as the Mac's app reaches it (ADR 0032, WVE-204): over its socket,
// as a local client (ADR 0030), with the Dispatcher listing it beside the person's other Hosts,
// which it carries. The local Host keeps working while the Dispatcher is away, and comes back on
// its socket after a restart without it. Against a real dev Dispatcher and two dev Hosts that
// joined it (`testing/dev-dispatcher.ts`); skipped unless the debug `weave` and fake agent are
// built.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionKey } from '@/app/app-controller';
import { place, remoteThreadBlock } from '@/session/blocks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppModel } from '@/app/app-controller';
import { websocketConnector } from './connection';
import type { HostStore } from './host-store';
import { type Routes, webRoutes } from './routes';
import { devStore, startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, devHostHasTerminals, startDevHost, unixConnector, type DevHost } from './testing/dev-host';

const waitFor = async <T,>(find: () => T | undefined | false, what: string, ms = 20_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(20);
  }
};

describe.skipIf(!devHostAvailable())("this computer's own Host, over its socket", () => {
  let dispatcher: DevDispatcher;
  let mac: DevHost;
  let homelab: DevHost;
  let macId: string;
  let homelabId: string;
  let store: HostStore;
  /** The Hosts the store had the Dispatcher carry a connection to, and how often it opened the socket. */
  const carried: string[] = [];
  const socketOpened = { count: 0 };
  /** The terminals' streams the store asked the core for. */
  const streams: { hostId: string; local: boolean }[] = [];
  const model = (): AppModel => store.snapshot();
  const host = (id: string) => model().hosts.find((summary) => summary.id === id);

  beforeAll(async () => {
    [dispatcher, mac, homelab] = await Promise.all([startDevDispatcher(), startDevHost(), startDevHost()]);
    macId = await dispatcher.join(mac, 'mac');
    homelabId = await dispatcher.join(homelab, 'homelab');
    const web = webRoutes((url, subprotocol) => websocketConnector(url, subprotocol));
    const local = unixConnector(mac.socket);
    const routes: Routes = {
      ...web,
      host(options) {
        carried.push(options.hostId);
        return web.host(options);
      },
      local: {
        find: async () => macId,
        connector: (events, signal) => {
          socketOpened.count += 1;
          return local(events, signal);
        },
      },
      terminalStream: async (options) => {
        streams.push(options);
        return `ws://127.0.0.1:1/${streams.length}`;
      },
    };
    ({ store } = devStore({ routes, deviceName: 'Test Mac' }));
    await store.start();
    await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer() });
  }, 60_000);

  afterAll(async () => {
    store?.stop();
    await Promise.all([mac?.stop(), homelab?.stop(), dispatcher?.stop()]);
  });

  it('lists it with the Hosts the Dispatcher carries, and reaches it on its socket alone', async () => {
    await waitFor(() => host(macId)?.status === 'connected' && host(homelabId)?.status === 'connected', 'both Hosts to connect');
    expect(model().hosts.map(({ id }) => id).sort()).toEqual([macId, homelabId].sort());
    // The Dispatcher names it as it does every Host.
    expect(host(macId)?.name).toBe('mac');
    expect(carried).toContain(homelabId);
    expect(carried).not.toContain(macId);
    expect(socketOpened.count).toBe(1);
  });

  it('leaves a turn on the other Host running after its viewing Session ends, until Close thread', async () => {
    const created = await store.actions.createThread({ hostId: homelabId, cwd: homelab.cwd, agentId: 'fake' });
    if (!created) throw new Error('no remote thread');
    const { key } = created;
    const threadId = key.slice(key.indexOf('/') + 1);
    expect(threadId).toMatch(/^wt-/);
    await store.actions.send('/slow 500');
    await waitFor(() => model().open?.[key]?.transcript.turn.status === 'running', 'the remote turn');
    const session = sessionKey(macId, realpathSync(mac.cwd));
    store.actions.selectSession?.(session);
    store.actions.updateLayout?.(session, (layout) => place(layout, remoteThreadBlock(homelabId, threadId)));
    await waitFor(() => model().session?.saved && model().session?.key === session, 'the Mac to keep the view');
    expect(model().session?.own?.threads).toEqual([]);
    const show = async () => {
      store.actions.showThreads?.([key], key, [key]);
      await waitFor(() => model().open?.[key]?.attached, 'the remote view to attach');
      expect(model().open?.[key]?.transcript.turn.status).toBe('running');
    };
    await show();
    store.actions.showThreads?.([], undefined);
    await store.actions.endSession?.(session);
    await show();
    await store.actions.closeThread(key, { fromView: true });
    await waitFor(() => model().threads.find((thread) => thread.key === key)?.state === 'closed', 'explicit close');
  }, 60_000);

  it('reads and replays only the Visual each Thread actually published over the socket and Dispatcher', async () => {
    const threads: string[] = [];
    for (const [hostId, cwd] of [[macId, mac.cwd], [homelabId, homelab.cwd]]) {
      const thread = await store.actions.createThread({ hostId, cwd, agentId: 'fake' });
      if (!thread) throw new Error('No thread');
      threads.push(thread.key);
    }
    store.actions.showThreads?.(threads, threads[1]);
    await waitFor(() => threads.every(key => model().open?.[key]?.attached), 'both Visual Threads');
    const publish = async (key: string, value: number) => {
      const actions = store.actions.forThread!(key);
      const latest = () => model().open?.[key]?.transcript.entries.find(entry => entry.kind === 'visual')?.revisions.at(-1);
      const previous = latest();
      const page = {
        handle: previous?.handle, revision: previous?.revision,
        html: '<b>' + value + ' min</b>', title: 'Replay time', text: value + ' minutes',
      };
      await actions.send('/tool html_render ' + JSON.stringify(page));
      const current = await waitFor(() => {
        const entry = latest();
        return entry && entry.revision === (previous?.revision ?? 0) + 1
          && model().open?.[key]?.transcript.turn.status !== 'running' && entry;
      }, 'published Visual');
      expect(current.text).toBe(page.text);
      expect(current).not.toHaveProperty('html');
      await expect(actions.readVisual!(current)).resolves.toEqual({ html: page.html });
      return current;
    };
    const [one, other] = await Promise.all(threads.map((key, i) => publish(key, i ? 15 : 18)));
    const second = await publish(threads[0], 21);
    expect(second.handle).toBe(one.handle);
    const read = store.actions.forThread!(threads[0]).readVisual!;
    await expect(read(other)).rejects.toThrow(/not published/i);
    await expect(read(one)).resolves.toEqual({ html: '<b>18 min</b>' });
    store.actions.showThreads?.([], undefined);
    await expect(read(one)).rejects.toThrow();
    store.actions.showThreads?.(threads, threads[0]);
    await waitFor(() => threads.every(key => model().open?.[key]?.attached), 'both Visual Threads to reopen');
    const reopened = model().open?.[threads[0]]?.transcript.entries.filter(entry => entry.kind === 'visual');
    expect(reopened).toMatchObject([{ revisions: [one, second] }]);
    await expect(store.actions.forThread!(threads[0]).readVisual!(second)).resolves.toEqual({ html: '<b>21 min</b>' });
    for (const key of threads) await store.actions.closeThread(key);
  }, 90_000);

  it('reads identical file references on the producing Host even when the other Thread has focus', async () => {
    const name = 'a file.txt';
    const keys: string[] = [];
    for (const [hostId, cwd, body] of [[macId, mac.cwd, 'local'], [homelabId, homelab.cwd, 'carried']] as const) {
      writeFileSync(join(cwd, name), body);
      const created = await store.actions.createThread({ hostId, cwd, agentId: 'fake' });
      if (!created) throw new Error('no thread');
      keys.push(created.key);
    }
    store.actions.showThreads?.(keys, keys[1]);
    await waitFor(() => keys.every((key) => model().open?.[key]?.attached), 'both Threads');
    const previews = keys.map((key) => store.actions.forThread!(key).previewFile!);
    expect(host(macId)?.canPreview).toBe(true);
    expect(host(homelabId)?.canPreview).toBe(true);
    const [local, carried] = await Promise.all(previews.map((inspect) => inspect(name)));
    expect(local.data).toBeUndefined();
    await expect(previews[1](name, { ticket: local.ticket! })).rejects.toThrow(/expired/i);
    for (const [index, meta] of [local, carried].entries()) {
      const bytes = await previews[index](name, { ticket: meta.ticket! });
      expect(atob(bytes.data!)).toBe(index ? 'carried' : 'local');
      expect(bytes.revision).toBe(meta.revision);
    }
    store.actions.showThreads?.([], undefined);
    await expect(previews[0](name)).rejects.toThrow(/thread|attach/i);
    for (const key of keys) await store.actions.closeThread(key);
  }, 60_000);

  it('reviews equal paths against separate Git histories over the local socket and Dispatcher', async () => {
    const keys: string[] = [];
    const name = 'read me';
    for (const [hostId, root, label] of [[macId, mac.cwd, 'local'], [homelabId, homelab.cwd, 'carried']] as const) {
      const cwd = join(root, 'reviews');
      mkdirSync(cwd);
      const git = (...args: string[]) => {
        expect(Bun.spawnSync(['git', '-C', cwd, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).exitCode).toBe(0);
      };
      git('init', '-q', '-b', 'main');
      writeFileSync(join(cwd, name), label);
      git('add', name);
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial');
      writeFileSync(join(cwd, name), label + ' changed');
      const created = await store.actions.createThread({ hostId, cwd, agentId: 'fake' });
      if (!created) throw new Error('no thread');
      keys.push(created.key);
    }
    store.actions.showThreads?.(keys, keys[1]);
    await waitFor(() => keys.every((key) => model().open?.[key]?.attached), 'both reviews');
    const readers = keys.map((key) => store.actions.forThread!(key).reviewChanges!);
    expect(host(macId)?.canReviewGit).toBe(true);
    expect(host(homelabId)?.canReviewGit).toBe(true);
    const [local, carried] = await Promise.all(readers.map((review) => review({ kind: 'working' }, name)));
    expect(local.comparison).toMatchObject({ before: 'local', after: 'local changed' });
    expect(carried.comparison).toMatchObject({ before: 'carried', after: 'carried changed' });
    expect(local.comparison?.revision).not.toEqual(carried.comparison?.revision);
    await expect(readers[0]({ kind: 'commit', oid: carried.head! })).rejects.toThrow();
    store.actions.showThreads?.([], undefined);
    await expect(readers[1]({ kind: 'working' })).rejects.toThrow(/thread|attach/i);
    for (const key of keys) await store.actions.closeThread(key);
  }, 60_000);

  it.skipIf(!devHostHasTerminals())("opens a terminal's stream where the core offers it: on this Mac's socket, or carried", async () => {
    for (const [hostId, cwd, local] of [[macId, mac.cwd, true], [homelabId, homelab.cwd, false]] as const) {
      const created = await store.actions.createThread({ hostId, cwd, agentId: 'fake' });
      store.actions.selectSession?.(created?.sessionKey);
      await waitFor(() => model().session?.hostId === hostId && model().session?.terminals, "the Session's terminals");
      const id = await store.actions.newTerminal();
      // The Host's ticket, and the core's address in place of the Dispatcher's: nothing to carry.
      const ticket = await store.actions.attachTerminal(id);
      expect(ticket).toEqual({ url: `ws://127.0.0.1:1/${streams.length}`, ticket: expect.any(String) });
      expect(streams.at(-1)).toEqual({ hostId, local });
      await store.actions.closeTerminal(id);
    }
    store.actions.selectSession?.(undefined);
  });

  it('keeps working while the Dispatcher is away, and the Hosts it carries wait for it', async () => {
    await dispatcher.down();
    await waitFor(() => model().dispatcher?.status === 'reconnecting', 'the store to see the Dispatcher go');
    await waitFor(() => host(homelabId)?.status !== 'connected', 'homelab to drop with the Dispatcher');
    expect(host(macId)?.status).toBe('connected');
    await store.actions.createThread({ hostId: macId, cwd: mac.cwd, agentId: 'fake' });
    await waitFor(() => model().threads.some((thread) => thread.hostId === macId), 'a thread on this Mac');
  });

  it('comes back on its socket when it restarts, the Dispatcher still away', async () => {
    const before = socketOpened.count;
    await mac.restart();
    await waitFor(() => host(macId)?.status === 'connected' && socketOpened.count > before, 'this Mac to reconnect on its socket');
    expect(model().dispatcher?.status).not.toBe('connected');
    expect(carried).not.toContain(macId);
  });

  it('has the Dispatcher carry the others again once it comes back', async () => {
    await dispatcher.up();
    await waitFor(() => model().dispatcher?.status === 'connected', 'the Dispatcher to come back');
    await waitFor(() => host(homelabId)?.status === 'connected', 'homelab to reconnect through it');
    expect(host(macId)?.status).toBe('connected');
    expect(carried).not.toContain(macId);
  });
});
