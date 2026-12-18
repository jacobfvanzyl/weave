// The app half of the optional local workerd rehearsal. Each launch uses the
// real store and connection code, with keys held only by the test device.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeThreads, NativeView } from '../native-threads';
import { devStore } from './dev-dispatcher';

type Stage = {
  offer(name: string): Promise<{ url: string; code: string }>;
  previous: Pick<Stage, 'offer'>;
  restart(): Promise<void>;
  noCompute(): void;
  wake(): Promise<void>;
  retire(): Promise<void>;
};

async function until(ready: () => boolean | Promise<boolean>, label: string, view?: NativeView) {
  const end = Date.now() + 12500;
  while (!(await ready())) {
    if (Date.now() > end) {
      throw Error(label + ' timed out ' + (view?.snapshot().error ?? JSON.stringify(view?.snapshot().entries.slice(-3))));
    }
    await delay(40);
  }
}

const submit = (v: NativeView, text: string) =>
  v.prompt({ kind: 'submit', prompt: [{ kind: 'text', text }] });
const approve = (v: NativeView) => {
  const { state } = v.snapshot();
  assert.ok(state?.active && state.pending);
  v.command({ kind: 'answer', requestId: state.pending, answer: { kind: 'decision', allow: true } }, state.active);
};
const finished = (v: NativeView, count: number) =>
  until(() => v.snapshot().state?.active === null &&
    v.snapshot().entries.filter(({ item }) => item.kind === 'turnEnded').length === count, 'finish turn ' + count, v);

function device(name: string) {
  const original = devStore({ deviceName: name });
  let store = original.store;
  const off: (() => void)[] = [];
  return {
    async pair(stage: Pick<Stage, 'offer'>) {
      await store.start();
      const { code, url } = await stage.offer(name);
      assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/);
      await store.actions.pairDispatcher({ url, code });
      assert.deepEqual(store.snapshot().hosts, []);
      return store.snapshot().native!;
    },
    async reopen() {
      store = devStore({
        deviceName: name,
        storage: original.storage,
        keyFor: (id) => original.keys.get(id)!,
      }).store;
      await store.start();
      await until(() => !!store.snapshot().native, 'restart ' + name);
      return store.snapshot().native!;
    },
    async attach(thread: string) {
      const v = store.snapshot().native!.view(thread, true);
      off.push(v.subscribe(() => {}));
      await until(() => v.snapshot().online, 'connect ' + name, v);
      return v;
    },
    actions: () => store.actions,
    stop() {
      for (const unsubscribe of off.splice(0)) unsubscribe();
      store.stop();
    },
  };
}

async function published(client: NativeThreads, processId: string) {
  const result = await client.process({ kind: 'inspect', id: processId });
  assert.equal(result.kind, 'status');
  assert.equal(result.process.state, 'succeeded');
  assert.equal(result.process.published, 3);
  const log = await client.process({ kind: 'logs', id: processId });
  assert.equal(log.kind, 'logs');
  assert.equal(log.output.map((f) => atob(f.data)).join(''), 'staged input\n');
}

export async function exercise(stage: Stage) {
  const original = device('Previous installation');
  const mac = device('MacBook');
  const pad = device('iPad');
  try {
    const before = await original.pair(stage.previous);
    const priorId = await before.create('prior');
    const prior = await original.attach(priorId);
    await submit(prior, 'Keep this work.');
    await finished(prior, 1);
    const history = prior.snapshot().entries;
    original.stop();

    const owner = await mac.pair(stage);
    await pad.pair(stage);
    const thread = await owner.create('writing');
    assert.deepEqual(await owner.list(), [thread]);
    const draft = await mac.attach(thread);
    await submit(draft, 'Change the sample input.');
    await until(() => !!draft.snapshot().state?.pending, 'edit proposal', draft);
    const request = draft.snapshot().state!.pending;
    stage.noCompute();
    mac.stop();
    pad.stop();

    await stage.restart();
    const client = await pad.reopen();
    await client.refreshThreads();
    assert.equal(client.summaries()?.get(thread)?.decision?.requestId, request);
    const v = await pad.attach(thread);
    assert.equal(v.snapshot().state?.pending, request);
    const pendingHistory = v.snapshot().entries;
    assert.equal(client.summaries()?.get(thread)?.canTurnIntoBot, true);
    assert.equal(await client.turnIntoBot(thread, 'name', 'Builder', 'Inspect the outcome.'), thread);
    assert.equal(client.bots().get(thread), 'Builder');
    assert.equal(client.summaries()?.get(thread)?.decision?.requestId, request);
    assert.equal(v.snapshot().state?.pending, request);
    assert.deepEqual(v.snapshot().entries, pendingHistory);
    stage.noCompute();
    approve(v);
    await finished(v, 1);
    stage.noCompute();
    await submit(v, 'Run the build on the approved input.');
    await until(() => !!v.snapshot().state?.pending, 'shell proposal', v);
    assert.match(JSON.stringify(v.snapshot().entries), /sprite/i);
    stage.noCompute();
    approve(v);
    await finished(v, 2);
    const link = v.snapshot().entries.find(({ item }) => item.kind === 'toolStarted' && !!item.processId)?.item;
    assert.ok(link?.kind === 'toolStarted' && link.processId, JSON.stringify(v.snapshot().entries.slice(-4)));
    await published(client, link.processId);
    await submit(v, 'Read the output file.');
    await finished(v, 3);
    const entries = v.snapshot().entries.map(({ item }) => item);
    assert.equal(entries.filter((e) => e.kind === 'answer').length, 2);
    const results = entries.filter((e) => e.kind === 'toolEnded');
    assert.deepEqual(results.map((e) => e.outcome), ['succeeded', 'succeeded', 'succeeded']);
    // The read body goes to Pi. It must stay out of the public journal.
    assert.deepEqual(results[2].content, []);
    assert.ok(entries.some((e) => e.kind === 'assistant' && e.text === 'Verified result.'));

    const bot = await client.createBot('daily', 'Reporter', 'Only give the summary.');
    const schedule = await pad.actions().addBotSchedule!(bot, {
      name: 'Check status', prompt: 'Report status.', zone: 'Africa/Johannesburg', missed: 'latest', at: Date.now() + 900,
    });
    pad.stop();
    await stage.wake();
    const back = await mac.reopen();
    await back.refreshThreads();
    assert.equal(back.summaries()?.get(thread)?.bot, 'Builder');
    assert.equal(back.summaries()?.get(thread)?.title, null);
    const replay = await mac.attach(thread);
    assert.deepEqual(replay.snapshot().entries.map(({ item }) => item), entries);
    assert.doesNotMatch(JSON.stringify(replay.snapshot().entries), /Inspect the outcome/);
    await published(back, link.processId);
    const scheduled = await mac.attach(bot);
    await finished(scheduled, 1);
    assert.match(JSON.stringify(scheduled.snapshot().entries), /All done\./);
    assert.doesNotMatch(JSON.stringify(scheduled.snapshot().entries), /Only give the summary/);
    await until(async () => {
      const runs = await mac.actions().scheduleRuns!(schedule.id);
      return runs.length === 1 && runs[0].outcome === 'ended';
    }, 'reconcile Bot wake');
    mac.stop();
    await stage.restart();
    await pad.reopen();
    assert.equal((await pad.actions().scheduleRuns!(schedule.id)).length, 1);
    await pad.actions().changeSchedule!(schedule.id, 'remove');
    pad.stop();
    await stage.retire();

    const restored = await original.reopen();
    assert.deepEqual(await restored.list(), [priorId]);
    const resumed = await original.attach(priorId);
    assert.deepEqual(resumed.snapshot().entries, history);
    await submit(resumed, 'Continue here.');
    await finished(resumed, 2);
  } finally {
    original.stop();
    mac.stop();
    pad.stop();
  }
}
