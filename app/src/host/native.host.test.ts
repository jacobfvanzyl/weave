// @vitest-environment node
/// <reference types="bun" />
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { sessionKey } from '@/app/app-controller';
import { nativeBlock, place } from '@/session/blocks';
import { devStore, startDevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, startDevHost, until, weave } from './testing/dev-host';

const durable = fileURLToPath(new URL('../../../durable/', import.meta.url));
const worker = join(durable, 'worker/native-local.ts');

it.skipIf(!devHostAvailable() || !existsSync(join(durable, 'node_modules/miniflare')))(
  'a paired device views one native Thread from two Sessions and replays its original approval without either view',
  async () => {
    const dispatcher = await startDevDispatcher();
    const { store } = devStore();
    await dispatcher.down();
    const subscriptions: Array<() => void> = [];
    const peer = Bun.spawn(['node', worker, dispatcher.dir], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    try {
      const ready = await peer.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value).trim()).toBe('ready');
      await dispatcher.up();
      await store.start();
      await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer() });
      const client = store.snapshot().native!;
      expect(await client.list()).toEqual([]);
      const id = await client.create('first');
      expect(await client.create('first')).toBe(id);
      const view = client.view(id);
      const unsubscribe = view.subscribe(() => {});
      subscriptions.push(unsubscribe);
      await until(() => view.snapshot().online, 'attach without a Host');
      view.manage({ kind: 'setHome', sessionId: 'a' });
      await until(() => view.snapshot().state?.home === 'a', 'assign a home');
      view.command({ kind: 'submit', prompt: [{ kind: 'text', text: 'edit revised' }] }, 'edit');
      await until(() => Boolean(view.snapshot().state?.pending), 'wait for approval');
      const requestId = view.snapshot().state!.pending!;
      const host = await startDevHost();
      try {
        const hostId = await dispatcher.join(host, 'mac');
        await store.refresh();
        await until(() => store.snapshot().hosts.some((h) => h.id === hostId && h.status === 'connected'), 'reach the Host');
        const dirs = ['one', 'two'].map((name) => join(realpathSync(host.cwd), name));
        for (const dir of dirs) {
          mkdirSync(dir);
          const key = sessionKey(hostId, dir);
          store.actions.selectSession?.(key);
          store.actions.updateLayout?.(key, (layout) => place(layout, nativeBlock(id)));
          await until(() => store.snapshot().session?.key === key && !!store.snapshot().session?.saved, 'save a native view');
          expect(store.snapshot().session?.own?.threads).toEqual([]);
        }
        const other = client.view(id);
        const stop = other.subscribe(() => {});
        subscriptions.push(stop);
        await until(() => other.snapshot().state?.pending === requestId, 'observe the same request');
        unsubscribe();
        await store.actions.endSession?.(sessionKey(hostId, dirs[0]));
        // In the fixture, the owner receives the home lifecycle event separately.
        peer.stdin.write(JSON.stringify({ threadId: id, ended: 'a' }) + '\n');
        await peer.stdin.flush();
        await until(() => other.snapshot().state?.home === null, 'detach the ended home');
        stop();
        await store.actions.endSession?.(sessionKey(hostId, dirs[1]));
        expect(await client.list()).toEqual([id]);
        const reopened = client.view(id);
        subscriptions.push(reopened.subscribe(() => {}));
        await until(() => reopened.snapshot().state?.pending === requestId, 'resume without a Session');
        expect(reopened.snapshot().entries.some(({ item }) => item.kind === 'toolProposed' && item.summary.includes('on a'))).toBe(true);
        reopened.command({ kind: 'answer', requestId, answer: { kind: 'decision', allow: true } }, 'edit');
        await until(() => reopened.snapshot().state?.active === null, 'complete the edit');
        expect(reopened.snapshot().entries.some(({ item }) => item.kind === 'assistant' && item.text === 'Received Revision 2')).toBe(true);
        reopened.manage({ kind: 'close' });
        await until(() => Boolean(reopened.snapshot().state?.closed), 'seal the Thread');
        expect(reopened.snapshot().entries.some(({ item }) => item.kind === 'input')).toBe(true);
        const bot = await client.createBot('bot', 'Keeper', 'Check the changelog');
        expect(await client.createBot('bot', 'Keeper', 'Check the changelog')).toBe(bot);
        await client.loadBots();
        expect(client.bots().get(bot)).toBe('Keeper');
        expect(await client.list()).toEqual([id, bot]);
        const named = client.view(bot);
        subscriptions.push(named.subscribe(() => {}));
        await until(() => named.snapshot().online, 'open a Bot as a Thread');
        named.command({ kind: 'submit', prompt: [{ kind: 'text', text: 'hello' }] });
        await until(() => named.snapshot().entries.some(({ item }) => item.kind === 'assistant' && item.text === 'Echo hello'), 'receive a Bot reply');
        const sent = Bun.spawn([weave, 'bots', 'send', 'keeper', '--json', 'from the CLI'], {
          env: { ...process.env, WEAVE_DISPATCHER_DIR: dispatcher.dir, XDG_STATE_HOME: join(dispatcher.dir, 'state') },
          stdout: 'pipe', stderr: 'inherit',
        });
        const receipt = await new Response(sent.stdout).json();
        expect(await sent.exited).toBe(0);
        expect(receipt).toMatchObject({ threadId: bot, text: 'Echo from the CLI', outcome: { kind: 'completed' } });
        await until(() => named.snapshot().entries.some(({ item }) => item.kind === 'assistant' && item.text === 'Echo from the CLI'), 'see the CLI turn on the paired device');
        expect(named.snapshot().entries.filter(({ item }) => item.kind === 'input')).toHaveLength(2);
      } finally { await host.stop(); }
    } finally {
      for (const unsubscribe of subscriptions) unsubscribe();
      store.stop();
      peer.stdin.end();
      await peer.exited;
      await dispatcher.stop();
    }
  }, 60000,
);
