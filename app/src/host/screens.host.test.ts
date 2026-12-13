// @vitest-environment node
/// <reference types="bun" />
// Real pairing and RPCs, isolated fake windows. src-tauri/tests/relay.rs opens the actual
// stream over the Dispatcher. Here we stop at the hand-off to the native transport.
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { sessionKey } from '@/app/app-controller';
import { appBlock, place, screenOf } from '@/session/blocks';
import { layoutBlocks, removeBlock } from '@/session/layout';
import { websocketConnector } from './connection';
import { webRoutes } from './routes';
import { devStore, startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';
import { devHostHasScreens, startDevHost, weave } from './testing/dev-host';

describe.skipIf(!devHostHasScreens())('the local screen permission command', () => {
  it('checks without prompting unless requested, on the same fake helper as the Host', async () => {
    const host = await startDevHost({ screens: true });
    const fixture = join(dirname(host.cwd), 'screen');
    const log = () => readFile(join(fixture, 'serve.log'), 'utf8');
    const run = async (...args: string[]) => {
      const child = Bun.spawn([weave, 'screens', ...args], {
        env: { ...process.env, WEAVE_DAEMON_DIR: host.dir },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, stderr).toBe(0);
      return stdout;
    };
    try {
      await writeFile(join(fixture, 'noaccessibility'), '');
      expect(JSON.parse(await run('--json'))).toEqual({ screenRecording: true, accessibility: false });
      const status = await run('permissions');
      expect(status).toContain('Accessibility     not granted');
      expect(status).toContain('weave screens permissions --request');
      // Confirm the isolated fake saw both checks before exercising the explicit option.
      expect((await log()).trim().split('\n')).toEqual([expect.stringMatching(/^serve \d+$/), 'permissions', 'permissions']);
      await writeFile(join(fixture, 'denied'), '');
      expect(JSON.parse(await run('permissions', '--request', '--json'))).toEqual({ screenRecording: false, accessibility: false });
      // The explicit request preflights too. An old helper must never be prompted as a probe.
      expect((await log()).trim().split('\n').slice(1)).toEqual(['permissions', 'permissions', 'permissions', 'prompt']);
    } finally {
      await host.stop();
    }
  }, 30_000);
});

describe.skipIf(!devHostHasScreens())('a paired device asking a Mac to share', () => {
  it('keeps a window from one device, lets another view it, and returns it when the second closes the Block', async () => {
    const host = await startDevHost({ screens: true });
    const log = () => readFile(join(dirname(host.cwd), 'screen', 'serve.log'), 'utf8');
    const screenStream = vi.fn(async () => 'ws://fixture.invalid');
    const routes = { ...webRoutes(websocketConnector), screenStream };
    const { store: mac } = devStore({ routes, deviceName: 'Mac' });
    const { store: pad } = devStore({ routes, deviceName: 'iPad' });
    let dispatcher: DevDispatcher | undefined;
    try {
      dispatcher = await startDevDispatcher();
      const id = await dispatcher.join(host, 'studio');
      for (const store of [mac, pad]) {
        await store.start();
        await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer() });
        await vi.waitFor(() => expect(store.snapshot().hosts[0]).toMatchObject({
          status: 'connected', canAppWindows: true,
        }), { timeout: 15_000 });
      }
      const directory = await realpath(host.cwd);
      const key = sessionKey(id, directory);
      const window = (await mac.actions.listScreens!(id))[0];
      const slot = appBlock(window);
      const { binding } = screenOf(slot)!;
      await mac.actions.keepWindow!(key, slot, (layout) => place(layout, slot));
      await vi.waitFor(() => expect(pad.snapshot().known?.some((entry) => entry.directory === directory)).toBe(true));
      pad.actions.selectSession!(key);
      await vi.waitFor(() => expect(layoutBlocks(pad.snapshot().session!.layout)).toContainEqual(slot));
      expect(screenStream).not.toHaveBeenCalled();
      // A saved assignment can be viewed here without this device listing unrelated windows.
      await expect(pad.actions.attachScreen!(id, window.id, window.pid)).rejects.toMatchObject({ kind: 'unknownWindow' });
      const remote = await pad.actions.attachScreen!(id, window.id, window.pid, binding);
      expect(remote.ticket).toBeTruthy();
      expect(remote.layers).toBeUndefined();
      expect(screenStream).toHaveBeenCalledExactlyOnceWith({ hostId: id, local: false });
      pad.actions.updateLayout!(key, (layout) => removeBlock(layout, slot.id));
      await vi.waitFor(async () => expect(await log()).toContain(`releaseWindow ${window.id} ${window.pid} ${binding}`));
      await expect(mac.actions.attachScreen!(id, window.id, window.pid, binding)).rejects.toMatchObject({ kind: 'unknownWindow' });
      expect((await log()).match(/^keepWindow /gm)).toHaveLength(1);
      expect(await log()).not.toMatch(/prompt|start /);
    } finally {
      pad.stop();
      mac.stop();
      await host.stop();
      await dispatcher?.stop();
    }
  }, 60_000);

  it('preflights permissions, verifies ownership and requests separate tickets without opening a picture or prompt', async () => {
    const host = await startDevHost({ screens: true });
    const fixture = join(dirname(host.cwd), 'screen');
    const screenStream = vi.fn(async () => 'ws://fixture.invalid');
    const { store } = devStore({ routes: { ...webRoutes(websocketConnector), screenStream } });
    let dispatcher: DevDispatcher | undefined;
    try {
      dispatcher = await startDevDispatcher();
      await dispatcher.join(host, 'studio');
      await store.start();
      await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer(), name: 'Test iPad' });
      await vi.waitFor(() => expect(store.snapshot().hosts[0]).toMatchObject({
        status: 'connected', canScreens: true, canScreenDesktop: true, canScreenInput: true, canScreenDisplays: true,
      }), { timeout: 15_000 });
      const id = store.snapshot().hosts[0].id;
      const { screenPermissions, listScreens, attachScreen } = store.actions;
      expect(await screenPermissions!(id)).toEqual({ screenRecording: true, accessibility: true });
      const windows = await listScreens!(id);
      expect(windows[0]).toMatchObject({ id: 1, pid: 4001, title: 'Notes' });
      await expect(attachScreen!(id, 1)).rejects.toMatchObject({ kind: 'unknownWindow' });
      await expect(attachScreen!(id, 1, 999)).rejects.toMatchObject({ kind: 'unknownWindow' });
      expect(screenStream).not.toHaveBeenCalled();
      const window = await attachScreen!(id, 1, 4001);
      const desktop = await attachScreen!(id, 0);
      expect(window.ticket).toBeTruthy();
      expect(desktop.ticket).toBeTruthy();
      expect(window.ticket).not.toBe(desktop.ticket);
      expect(desktop.layers).toBeUndefined();
      expect(screenStream).toHaveBeenLastCalledWith({ hostId: id, local: false });
      await writeFile(join(fixture, 'denied'), '');
      await expect(listScreens!(id)).rejects.toMatchObject({ kind: 'permission' });
      await expect(attachScreen!(id, 0)).rejects.toMatchObject({ kind: 'permission' });
      expect(await readFile(join(fixture, 'serve.log'), 'utf8')).not.toMatch(/prompt|start /);
    } finally {
      store.stop();
      await host.stop();
      await dispatcher?.stop();
    }
  }, 60_000);
});
