// @vitest-environment node
/// <reference types="bun" />
// A Session's layout, shared (ADR 0031, WVE-203): two devices paired with a dev Dispatcher reach a
// dev Host through it (`testing/dev-dispatcher.ts`), show the same Session, and each sees what the
// other does to its layout, with neither losing the other's change when both make one at once.
// The Session is the one a device started, with what it gave a Block: the Host makes none itself.
// Skipped unless the debug `weave` is built.
import { realpathSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionKey } from '@/app/app-controller';
import { terminalBlock, nativeBlock, nativeOf } from '@/session/blocks';
import { layoutBlocks, placeBlock, removeBlock } from '@/session/layout';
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

describe.skipIf(!devHostAvailable())('a Session two devices show', () => {
  let dispatcher: DevDispatcher;
  let host: DevHost;
  let hostId: string;
  let pad: HostStore;
  let mac: HostStore;
  /** The Session's key on each device, which follows the directory its Host names it by. */
  const key = (store: HostStore) => store.snapshot().session!.key;
  const blocks = (store: HostStore) => layoutBlocks(store.snapshot().session!.layout).map((block) => nativeOf(block) ?? `${block.type}:${block.id}`);

  beforeAll(async () => {
    [dispatcher, host] = await Promise.all([startDevDispatcher(), startDevHost()]);
    hostId = await dispatcher.join(host, 'studio');
    ({ store: pad } = devStore({ deviceName: 'Test iPad' }));
    ({ store: mac } = devStore({ deviceName: 'Test Mac' }));
    for (const store of [pad, mac]) {
      await store.start();
      await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer() });
      await waitFor(() => store.snapshot().hosts[0]?.status === 'connected', 'the Host to connect');
    }
  }, 60_000);

  afterAll(async () => {
    pad?.stop();
    mac?.stop();
    await host?.stop();
    await dispatcher?.stop();
  });

  it('is the same layout on both, each seeing what the other changes, and kept by the Host', async () => {
    const threadId = 'wt-0123456789012345678901';
    const directory = realpathSync(host.cwd);
    expect(mac.snapshot().known).toEqual([]);

    // The iPad starts one there, by giving the thread a Block: an empty tab until then.
    pad.actions.selectSession?.(sessionKey(hostId, directory));
    await waitFor(() => pad.snapshot().session, 'the iPad to show the directory');
    expect(blocks(pad)).toEqual([]);
    expect(pad.snapshot().session).toMatchObject({ saved: false, own: { threads: [], terminals: [] } });
    pad.actions.updateLayout?.(key(pad), (layout) => placeBlock(layout, nativeBlock(threadId, 'b-first'), { tab: layout.tabs[0].id }));
    await waitFor(() => mac.snapshot().known?.some((known) => known.directory === directory), 'the Mac to hear of the Session');
    mac.actions.selectSession?.(sessionKey(hostId, directory));
    await waitFor(() => mac.snapshot().session && blocks(mac).length === 1, 'the Mac to show the Block');
    expect(blocks(mac)).toEqual([threadId]);
    expect(mac.snapshot().session?.own).toEqual({ threads: [], terminals: [] });

    // The iPad splits it with a terminal's Block: the Mac shows that, and the Host keeps it.
    const first = layoutBlocks(pad.snapshot().session!.layout)[0];
    pad.actions.updateLayout?.(key(pad), (layout) => placeBlock(layout, terminalBlock('t-1', 'b-term'), { beside: first.id, side: 'right' }));
    await waitFor(() => blocks(mac).length === 2, 'the Mac to show the split');
    expect(mac.snapshot().session?.layout).toEqual(pad.snapshot().session?.layout);
    expect(mac.snapshot().session?.saved).toBe(true);
    await waitFor(() => pad.snapshot().session?.saved, 'the iPad to hear it was saved');

    // Both at once: the Mac adds a Block, the iPad closes one. Neither loses the other's.
    mac.actions.updateLayout?.(key(mac), (layout) => placeBlock(layout, nativeBlock('elsewhere', 'b-else'), { beside: 'b-term', side: 'down' }));
    pad.actions.updateLayout?.(key(pad), (layout) => removeBlock(layout, first.id));
    await waitFor(() => JSON.stringify(blocks(mac)) === JSON.stringify(['weave.terminal:b-term', 'elsewhere'])
      && JSON.stringify(blocks(pad)) === JSON.stringify(blocks(mac)), 'both to show both changes');
    expect(mac.snapshot().session?.layout).toEqual(pad.snapshot().session?.layout);
  }, 60_000);

  it('is there again for a device that starts later', async () => {
    expect(mac.snapshot().hosts[0].canEndSessions).toBe(true);
    const { store: late } = devStore({ deviceName: 'Late iPhone' });
    await late.start();
    await late.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer() });
    late.actions.selectSession?.(key(mac));
    await waitFor(() => late.snapshot().session?.saved, 'the late device to show the Session');
    expect(late.snapshot().session?.layout).toEqual(mac.snapshot().session?.layout);
    late.stop();
  }, 60_000);
});
