import { describe, expect, it } from 'vitest';
import { ConnectError } from '@/host/connection';
import type { DispatcherHello } from '@/host/protocol';
import { type Core, type Incoming, MAC_KEY, macRoutes, macStorage, relayed } from './routes';

/** A channel as Tauri's: the core calls `onmessage` with what the connection says. */
type FakeChannel = { onmessage: (incoming: Incoming) => void };

/** The core, as the page sees it: what it was asked, and the channels it was given. */
function fakeCore(answers: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const channels: FakeChannel[] = [];
  const core: Core = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      const answer = answers[command];
      return (answer ? await answer(args ?? {}) : undefined) as T;
    },
    channel: () => {
      const channel: FakeChannel = { onmessage: () => {} };
      channels.push(channel);
      return channel as never;
    },
  };
  return { core, calls, channels };
}

const sent = (calls: { command: string; args?: Record<string, unknown> }[]) =>
  calls.filter(({ command }) => command === 'relay_send').flatMap(({ args }) => args?.texts as string[]);

describe('a connection the core relays', () => {
  it('passes what arrives to the page in order, and its end once', async () => {
    const { core, channels } = fakeCore({ open_local: () => 7 });
    const heard: string[] = [];
    const ends: unknown[] = [];
    await relayed(core, (channel) => core.invoke('open_local', { channel }))({
      message: (text) => heard.push(text),
      closed: (close) => ends.push(close),
    });
    channels[0].onmessage({ type: 'messages', texts: ['a', 'b'] });
    channels[0].onmessage({ type: 'messages', texts: ['c'] });
    channels[0].onmessage({ type: 'closed', code: 4001, reason: 'behind' });
    channels[0].onmessage({ type: 'messages', texts: ['after'] });
    expect(heard).toEqual(['a', 'b', 'c']);
    expect(ends).toEqual([{ code: 4001, reason: 'behind' }]);
  });

  it('sends in order, what the page sent meanwhile together', async () => {
    let release = () => {};
    const { core, calls } = fakeCore({
      open_local: () => 3,
      relay_send: () => new Promise<void>((resolve) => { release = resolve; }),
    });
    const transport = await relayed(core, (channel) => core.invoke('open_local', { channel }))({ message() {}, closed() {} });
    transport.send('1');
    transport.send('2');
    transport.send('3');
    expect(sent(calls)).toEqual(['1']);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent(calls)).toEqual(['1', '2', '3']);
    expect(calls.filter(({ command }) => command === 'relay_send').at(-1)?.args).toEqual({ id: 3, texts: ['2', '3'] });
  });

  it('closes once, after which the page hears nothing more of it', async () => {
    const { core, calls, channels } = fakeCore({ open_local: () => 5 });
    const heard: string[] = [];
    const transport = await relayed(core, (channel) => core.invoke('open_local', { channel }))({ message: (text) => heard.push(text), closed() {} });
    transport.close();
    transport.close();
    transport.send('late');
    channels[0].onmessage({ type: 'messages', texts: ['late'] });
    expect(calls.filter(({ command }) => command === 'relay_close')).toEqual([{ command: 'relay_close', args: { id: 5 } }]);
    expect(sent(calls)).toEqual([]);
    expect(heard).toEqual([]);
  });

  it("says why the core couldn't open it, as the page's ConnectError", async () => {
    const { core } = fakeCore({
      open_host: () => { throw { kind: 'unavailable', message: 'homelab is asleep', data: { status: 'unreachable', why: 'homelab is asleep' } }; },
    });
    const opening = macRoutes(core).host({ pairing: undefined as never, hostId: 'h-1', client: { name: 't', version: '0' } })({ message() {}, closed() {} });
    const error = await opening.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectError);
    expect(error).toMatchObject({ kind: 'unavailable', message: 'homelab is asleep', data: { status: 'unreachable', why: 'homelab is asleep' } });
  });
});

describe("the Mac's routes", () => {
  const hello: DispatcherHello = { protocol: 1, version: '0', id: 'd-1', device: { id: 'dev-1', name: 'Mac' }, features: [] };

  it("take the Dispatcher's API already proved, with its hello", async () => {
    const { core, calls } = fakeCore({ open_dispatcher: () => ({ id: 9, hello }) });
    const connection = await macRoutes(core).dispatcher({ pairing: undefined as never, client: { name: 't', version: '0' }, onClosed() {} });
    expect(connection.hello).toEqual(hello);
    // Nothing was signed in the page, nor said there before the API was the page's.
    expect(sent(calls)).toEqual([]);
  });

  it('pair through the core, which keeps the key', async () => {
    const { core, calls } = fakeCore({ pair_dispatcher: () => ({ id: 2, hello }) });
    const connection = await macRoutes(core).pair({ url: 'wss://d', code: 'ABC', name: 'Mac', key: undefined as never, client: { name: 't', version: '0' }, onClosed() {} });
    expect(connection.hello.device?.id).toBe('dev-1');
    expect(calls[0]).toMatchObject({ command: 'pair_dispatcher', args: { url: 'wss://d', code: 'ABC', name: 'Mac' } });
  });

  it("ask the core where a terminal's stream is: this Mac's Host's, or another's by its id", async () => {
    const { core, calls } = fakeCore({ terminal_stream: () => 'ws://127.0.0.1:4000/key' });
    const routes = macRoutes(core);
    expect(await routes.terminalStream?.({ hostId: 'h-mac', local: true })).toBe('ws://127.0.0.1:4000/key');
    expect(await routes.terminalStream?.({ hostId: 'h-lab', local: false })).toBe('ws://127.0.0.1:4000/key');
    expect(calls.map(({ args }) => args)).toEqual([{ host: null }, { host: 'h-lab' }]);
    const refusing = macRoutes(fakeCore({ terminal_stream: () => { throw { kind: 'connection', message: "The app isn't listening." }; } }).core);
    await expect(refusing.terminalStream?.({ hostId: 'h-mac', local: true })).rejects.toMatchObject({ kind: 'connection', message: "The app isn't listening." });
  });

  it("ask the core where a window's stream is, the same way (WVE-236)", async () => {
    const { core, calls } = fakeCore({ screen_stream: () => 'ws://127.0.0.1:4000/screen' });
    const routes = macRoutes(core);
    expect(await routes.screenStream?.({ hostId: 'h-mac', local: true })).toBe('ws://127.0.0.1:4000/screen');
    expect(await routes.screenStream?.({ hostId: 'h-lab', local: false })).toBe('ws://127.0.0.1:4000/screen');
    expect(calls.map(({ command, args }) => [command, args])).toEqual([['screen_stream', { host: null }], ['screen_stream', { host: 'h-lab' }]]);
  });

  it("find this Mac's Host, if one answers", async () => {
    expect(await macRoutes(fakeCore({ local_host: () => ({ hostId: 'h-mac' }) }).core).local?.find()).toBe('h-mac');
    expect(await macRoutes(fakeCore({ local_host: () => null }).core).local?.find()).toBeUndefined();
  });
});

describe("the Mac's pairing", () => {
  it("is the computer's, with the Hosts last listed kept beside it", async () => {
    localStorage.clear();
    const { core, calls } = fakeCore({ pairing: () => ({ url: 'wss://homelab', dispatcherId: 'd-1', deviceId: 'dev-1', name: 'homelab' }) });
    const storage = macStorage(core);
    expect(await storage.load()).toEqual({ url: 'wss://homelab', dispatcherId: 'd-1', deviceId: 'dev-1', name: 'homelab', keyId: MAC_KEY });
    await storage.save({ url: 'wss://homelab', dispatcherId: 'd-1', deviceId: 'dev-1', name: 'homelab', keyId: MAC_KEY, hosts: [{ id: 'h-1', name: 'homelab' }] });
    expect((await storage.load())?.hosts).toEqual([{ id: 'h-1', name: 'homelab' }]);
    // Forgetting it is the core's: the CLI's goes with it.
    await storage.save(undefined);
    expect(calls.at(-1)).toEqual({ command: 'forget_pairing', args: undefined });
  });

  it("drops Hosts kept for another Dispatcher", async () => {
    localStorage.clear();
    localStorage.setItem('weave.mac.hosts', JSON.stringify({ dispatcherId: 'd-old', hosts: [{ id: 'h-old', name: 'old' }] }));
    const { core } = fakeCore({ pairing: () => ({ url: 'wss://new', dispatcherId: 'd-new', deviceId: 'dev-2', name: 'new' }) });
    expect((await macStorage(core).load())?.hosts).toBeUndefined();
  });

  it('is none until the computer pairs', async () => {
    expect(await macStorage(fakeCore({ pairing: () => null }).core).load()).toBeUndefined();
  });
});

it('passes the file and pairing IDs to the save picker and cancels only that transfer', async () => {
  let finish = () => {};
  const { core, calls, channels } = fakeCore({ save_tree_file: () => new Promise<void>(resolve => { finish = resolve; }) });
  const controller = new AbortController();
  const pairing = { dispatcherId: 'personal', deviceId: 'mac' };
  const file = { path: 'work/packet.bin', revision: 'a'.repeat(64), size: 4500 };
  const progress: number[] = [];
  const result = macRoutes(core).saveTreeFile!(pairing, file, n => progress.push(n), controller.signal);
  const id = (calls[0].args?.input as { id: string }).id;
  expect(calls[0]).toEqual({ command: 'save_tree_file', args: { input: { ...pairing, ...file, id }, channel: channels[0] } });
  const receive = channels[0].onmessage as unknown as (received: number) => void;
  receive(5000);
  receive(1500);
  expect(progress).toEqual([1500]);
  controller.abort();
  expect(calls[1]).toEqual({ command: 'cancel_tree_download', args: { id } });
  finish();
  await result;
});
