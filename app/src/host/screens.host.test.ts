// @vitest-environment node
/// <reference types="bun" />
// Real pairing and RPCs, isolated fake windows. src-tauri/tests/relay.rs opens the actual
// stream over the Dispatcher. Here we stop at the hand-off to the native transport.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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
