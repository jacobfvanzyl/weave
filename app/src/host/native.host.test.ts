// @vitest-environment node
/// <reference types="bun" />
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { sessionKey } from '@/app/app-controller';
import { nativeBlock, place, processBlock, processOf } from '@/session/blocks';
import { layoutBlocks } from '@/session/layout';
import { devStore, startDevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, startDevHost, until, weave } from './testing/dev-host';

const durable = fileURLToPath(new URL('../../../durable/', import.meta.url));
const worker = join(durable, 'worker/native-local.ts');
const computeHost = join(weave, '../weave-compute-host');
// bun --bun puts its own "node" on PATH. The Process controller needs
// node:sqlite and the Worker fixture needs the real Node runtime.
const node =
  process.env.WEAVE_TEST_NODE ??
  Bun.which('node', {
    PATH: process.env.PATH?.split(':')
      .filter((dir) => !dir.includes('/bun-node-'))
      .join(':'),
  }) ??
  'node';

it.skipIf(!devHostAvailable() || !existsSync(computeHost) || !existsSync(join(durable, 'node_modules/miniflare')))(
  'two paired app devices share a Process after losing its Block, Session and Thread',
  async () => {
    const dispatcher = await startDevDispatcher();
    await dispatcher.down();
    const a = devStore().store;
    const b = devStore().store;
    const peer = Bun.spawn([node, worker, dispatcher.dir], {
      env: { ...process.env, WEAVE_TEST_COMPUTE_HOST: computeHost },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    let unsubscribe: (() => void) | undefined;
    let processId: string | undefined;
    try {
      expect(new TextDecoder().decode((await peer.stdout.getReader().read()).value).trim()).toBe('ready');
      await dispatcher.up();
      for (const [i, device] of [a, b].entries()) {
        await device.start();
        await device.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer('device-' + i) });
      }
      const first = a.snapshot().native!;
      const other = b.snapshot().native!;
      expect(await other.supportsResourceChoices()).toBe(true);
      const menu = await other.process({ kind: 'resources' });
      if (menu.kind !== 'resources') throw new Error('Missing Process resources');
      expect(menu.choices.options.map(o => o.computer)).toEqual([null, 'permanent']);
      const thread = await first.create('sessionless');
      const view = first.view(thread, true);
      unsubscribe = view.subscribe(() => {});
      await until(() => view.snapshot().online, 'attach Pi');
      view.command({ kind: 'submit', prompt: [{ kind: 'text', text: 'terminal sh' }] }, 'term');
      await until(() => !!view.snapshot().state?.pending, 'wait for Terminal approval');
      expect(await other.process({ kind: 'list' })).toMatchObject({ processes: [] });
      await until(async () => {
        await other.refreshThreads();
        return other.summaries()?.get(thread)?.activity === 'waiting';
      }, 'discover the same decision before opening the conversation');
      expect(other.summaries()?.get(thread)).toMatchObject({
        title: 'terminal sh', activity: 'waiting',
        decision: { kind: 'approval', generation: view.snapshot().state!.head.generation, requestId: view.snapshot().state!.pending },
      });
      expect(view.snapshot().interrupt?.reason).toBe('tool_call');
      const active = view.snapshot().state!.active!;
      expect(active).toMatch(/^ag-ui\//);
      view.command(
        { kind: 'answer', requestId: view.snapshot().state!.pending!, answer: { kind: 'decision', allow: true } },
        active,
      );
      await until(() => view.snapshot().state?.active === null, 'start Terminal');
      const start = view.snapshot().entries.find(({ item }) => item.kind === 'toolStarted')?.item;
      if (start?.kind !== 'toolStarted' || !start.processId) throw new Error('No Process link');
      const id = (processId = start.processId);
      const inspect = async () => {
        const reply = await other.process({ kind: 'inspect', id });
        if (reply.kind !== 'status') throw new Error('Missing status');
        return reply.process;
      };
      await until(async () => (await inspect()).state === 'running', 'discover work on another device');
      const host = await startDevHost();
      try {
        const hostId = await dispatcher.join(host, 'mac');
        await a.refresh();
        await until(() => a.snapshot().hosts.some((h) => h.id === hostId && h.status === 'connected'), 'reach its layout');
        const key = sessionKey(hostId, realpathSync(host.cwd));
        a.actions.selectSession?.(key);
        a.actions.updateLayout?.(key, (layout) => place(layout, processBlock(id)));
        await until(() => {
          const s = a.snapshot().session;
          return s?.key === key && !!s.saved && layoutBlocks(s.layout).some((block) => processOf(block) === id);
        }, 'save a view of the Process in a Session');
        expect(a.snapshot().session?.terminals ?? []).toEqual([]);
        await a.actions.endSession?.(key);
      } finally {
        await host.stop();
      }
      const original = await inspect();
      expect(original.controller).toBe(thread);
      await other.process({ kind: 'input', key: 'first', id, epoch: original.epoch, text: "printf 'app-%s\\n' two\n" });
      await expect(
        first.process({ kind: 'input', key: 'stale', id, epoch: original.epoch, text: 'exit\n' }),
      ).rejects.toThrow();
      await until(async () => {
        const r = await first.process({ kind: 'logs', id, screen: true });
        return r.kind === 'logs' && !!r.screen?.includes('app-two');
      }, 'restore the other device’s screen');
      await first.process({ kind: 'handoff', key: 'give', id, epoch: (await inspect()).epoch, threadId: thread });
      expect((await inspect()).controller).toBe(thread);
      view.manage({ kind: 'close' });
      await until(() => view.snapshot().state?.closed === true, 'close only the Thread');
      await until(async () => {
        await other.refreshThreads();
        return other.summaries()?.get(thread)?.activity === 'closed';
      }, 'discover the closed conversation independently of its Process');
      expect(other.summaries()?.get(thread)).toMatchObject({ activity: 'closed', decision: null });
      expect(await other.processSummaries()).toContainEqual(expect.objectContaining({ id: processId, state: 'running' }));
      unsubscribe();
      unsubscribe = undefined;
      expect((await inspect()).state).toBe('running');
      await other.process({ kind: 'stop', id, key: 'stop' });
      await until(async () => (await inspect()).state === 'cancelled', 'stop and publish from the other device');
      expect((await inspect()).published).toBe(1);
      processId = undefined;
    } finally {
      unsubscribe?.();
      if (processId)
        await b
          .snapshot()
          .native?.process({ kind: 'stop', id: processId, key: 'cleanup' })
          .catch(() => {});
      a.stop();
      b.stop();
      peer.stdin.end();
      await peer.exited;
      await dispatcher.stop();
    }
  },
  60000,
);

it.skipIf(!devHostAvailable() || !existsSync(join(durable, 'node_modules/miniflare')))(
  'a paired device views one native Thread from two Sessions and replays its original approval without either view',
  async () => {
    const dispatcher = await startDevDispatcher();
    const { store } = devStore();
    await dispatcher.down();
    const subscriptions: Array<() => void> = [];
    const peer = Bun.spawn([node, worker, dispatcher.dir], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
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
      const view = client.view(id, false);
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
        const other = client.view(id, true);
        const stop = other.subscribe(() => {});
        subscriptions.push(stop);
        await until(() => other.snapshot().state?.pending === requestId, 'observe the same request');
        const resources = await view.resource({ kind: 'resources' });
        if (resources.kind !== 'resources') throw new Error('Missing Working Trees');
        const initialHead = view.snapshot().state!.head.entryId;
        const change = { kind: 'useResources', choice: 'b', expected: resources.choices.revision } as const;
        other.manage(change);
        await until(() => view.snapshot().state!.head.entryId > initialHead, 'observe a private selection from AG-UI');
        expect(await view.resource({ kind: 'resources' })).toMatchObject({ choices: { selected: 'b', source: 'thread' } });
        view.manage({ ...change, choice: 'a' });
        await until(() => !!view.snapshot().error, 'reject a stale choice');
        expect(view.snapshot().error).toContain('Resources changed');
        expect(await other.resource({ kind: 'resources' })).toMatchObject({ choices: { selected: 'b' } });
        unsubscribe();
        await store.actions.endSession?.(sessionKey(hostId, dirs[0]));
        // In the fixture, the owner receives the home lifecycle event separately.
        peer.stdin.write(JSON.stringify({ threadId: id, ended: 'a' }) + '\n');
        await peer.stdin.flush();
        await until(() => other.snapshot().state?.home === null, 'detach the ended home');
        stop();
        await store.actions.endSession?.(sessionKey(hostId, dirs[1]));
        expect(await client.list()).toEqual([id]);
        const reopened = client.view(id, true);
        subscriptions.push(reopened.subscribe(() => {}));
        await until(() => reopened.snapshot().state?.pending === requestId, 'resume without a Session');
        expect(await reopened.resource({ kind: 'resources' })).toMatchObject({ choices: { selected: 'b' } });
        expect(reopened.snapshot().entries.some(({ item }) => item.kind === 'toolProposed' && item.summary.includes('on a'))).toBe(true);
        expect(reopened.snapshot().interrupt?.message).toContain('on a');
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
        const named = client.view(bot, true);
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

it.skipIf(!devHostAvailable() || !existsSync(join(durable, 'node_modules/miniflare')))(
  'AG-UI and the native app share questions, steers, cancellation and queued input after suspending a view',
  async () => {
    const dispatcher = await startDevDispatcher();
    await dispatcher.down();
    const mac = devStore().store;
    const pad = devStore().store;
    const peer = Bun.spawn([node, worker, dispatcher.dir], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    const subscriptions: Array<() => void> = [];
    try {
      expect(new TextDecoder().decode((await peer.stdout.getReader().read()).value).trim()).toBe('ready');
      await dispatcher.up();
      for (const [i, device] of [mac, pad].entries()) {
        await device.start();
        await device.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer('viewer-' + i) });
      }
      const id = await mac.snapshot().native!.create('handoff');
      const original = mac.snapshot().native!.view(id, false);
      const paired = pad.snapshot().native!.view(id, true);
      subscriptions.push(original.subscribe(() => {}), paired.subscribe(() => {}));
      await until(() => original.snapshot().online && paired.snapshot().online, 'connect both views');
      const prompt = (text: string) => [{ kind: 'text' as const, text }];
      original.command({ kind: 'submit', prompt: prompt('ask Which device?') }, 'start');
      await until(() => paired.snapshot().interrupt?.message === 'Which device?', 'see the native question');
      const requestId = paired.snapshot().state!.pending!;
      const interrupt = paired.snapshot().interrupt!.id;
      subscriptions.pop()!();
      expect(paired.snapshot().online).toBe(false);
      subscriptions.push(paired.subscribe(() => {}));
      await until(() => paired.snapshot().online && paired.snapshot().interrupt?.id === interrupt, 'resume the same request');
      paired.command({ kind: 'answer', requestId, answer: { kind: 'text', text: 'tablet' } }, 'start');
      await until(() => [original, paired].every((v) => v.snapshot().state?.active === null && !v.snapshot().sending), 'settle the answer');
      expect(paired.snapshot().entries.filter((c) => c.message?.content === 'Received tablet')).toHaveLength(1);

      paired.command({ kind: 'submit', prompt: prompt('sleep ' + new Date(Date.now() + 60000).toISOString()) });
      await until(() => !!paired.snapshot().state?.active && !paired.snapshot().sending, 'start waiting');
      const target = paired.snapshot().state!.active!;
      paired.command({ kind: 'steer', prompt: prompt('discard me') }, target);
      await until(() => !paired.snapshot().sending && !!original.snapshot().state?.queued.some((q) => q.kind === 'steer'), 'observe steering');
      paired.command({ kind: 'submit', prompt: prompt('follow-up') }, 'next');
      await until(() => !paired.snapshot().sending && original.snapshot().state?.queued.length === 2, 'observe queue');
      paired.command({ kind: 'cancel' }, target);
      await until(() => [original, paired].every((v) => v.snapshot().state?.active === null &&
        v.snapshot().entries.some(({ item }) => item.kind === 'assistant' && item.text === 'Echo follow-up')), 'drain queue');
      await original.connect();
      await paired.connect();
      await until(() => original.snapshot().online && paired.snapshot().online, 'reconnect independently');
      expect(original.snapshot().state).toEqual(paired.snapshot().state);
      expect(original.snapshot().entries.map((e) => e.item)).toEqual(paired.snapshot().entries.map((e) => e.item));
      const entries = paired.snapshot().entries;
      expect(entries.filter((e) => e.item.kind === 'answer')).toHaveLength(1);
      expect(entries.filter((e) => e.item.kind === 'turnEnded' && e.item.outcome.kind === 'cancelled')).toHaveLength(1);
      expect(entries.filter((e) => e.message?.content === 'Echo follow-up')).toHaveLength(1);
      expect(entries.filter((e) => e.message?.content === 'discard me')).toHaveLength(0);
    } finally {
      for (const unsubscribe of subscriptions) unsubscribe();
      mac.stop();
      pad.stop();
      peer.stdin.end();
      await peer.exited;
      await dispatcher.stop();
    }
  }, 60000,
);
