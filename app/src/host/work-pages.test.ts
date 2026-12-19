import { expect, it } from 'vitest';
import type { DirectoryRequest, ThreadOverview } from '../../../protocol/thread/v2';
import { NativeThreads, nativeDirectory } from './native-threads';
import { processFixture, sampleProcess } from './testing/process-fixture';

const first = 'wt-d_01234567890123456789';
const second = 'wt-d_11234567890123456789';
const latest: ThreadOverview = {
  threadId: second, title: 'Check the timestamps', activity: 'waiting', updatedAt: 12, bot: null,
  decision: { generation: 'branch1', requestId: 'which', kind: 'question' },
};
const older: ThreadOverview = {
  threadId: first, title: null, bot: 'Scout', updatedAt: 10, activity: 'running', decision: null,
};
const features = { kind: 'features', features: ['overviewV1', 'processListV1'] };

function directory(reply: (request: DirectoryRequest) => unknown) {
  const requests: DirectoryRequest[] = [];
  const client = new NativeThreads(true, id => async events => ({
    send(text) {
      // A listing can only speak to the directory. Opening even one
      // conversation would hydrate its transcript and break the contract.
      if (id !== nativeDirectory) throw Error('Unexpected attachment');
      const request = JSON.parse(text) as DirectoryRequest;
      requests.push(request);
      events.message(JSON.stringify(reply(request)));
    },
    close() {},
  }), async () => []);
  return { client, requests };
}

it('checks the promotion receipt before replacing a title and preserves the exact decision across stale pages', async () => {
  const promotion = { kind: 'turnIntoBot', threadId: second, key: 'k', name: 'Tester', instructions: 'Verify the result.' };
  const valid = { kind: 'bot', key: 'k', bot: { threadId: second, name: 'Tester' } };
  const replies = [
    { ...valid, key: 'unrelated' }, { ...valid, bot: { ...valid.bot, threadId: first } },
    { ...valid, bot: { ...valid.bot, name: 'Other' } }, valid,
  ];
  const { client, requests } = directory(request => {
    if (request.kind === 'features') return { kind: 'features', features: [...features.features, 'turnIntoBotV1'] };
    if (request.kind === 'overview')
      return { kind: 'overview', before: null, threads: [{ ...latest, canTurnIntoBot: true }, older] };
    if (request.kind === 'turnIntoBot') return replies.shift();
    throw Error('Unexpected action');
  });
  await client.refreshThreads();
  const submit = () => client.turnIntoBot(second, promotion.key, promotion.name, promotion.instructions);
  for (let index = 0; index < 3; index++) {
    await expect(submit()).rejects.toThrow('Invalid Bot receipt');
    expect(client.bots().has(second)).toBe(false);
    expect(client.titles().get(second)).toBe(latest.title);
  }
  expect(await submit()).toBe(second);
  expect(requests.slice(-4)).toEqual(Array(4).fill(promotion));
  expect(client.titles().get(second)).toBe('Tester');
  await client.refreshThreads();
  client.remember(second, latest.title!);
  expect(client.ids()).toEqual([second, first]);
  expect(client.titles().get(second)).toBe('Tester');
  expect(client.summaries()?.get(second)).toEqual({ ...latest, title: null, bot: 'Tester', canTurnIntoBot: false });
});

it('never sends standing instructions to a Dispatcher without promotion support', async () => {
  const { client, requests } = directory(() => features);
  await expect(client.turnIntoBot(first, 'name', 'Scout', 'Read the report.')).rejects.toThrow('cannot turn');
  expect(requests).toEqual([{ kind: 'features' }]);
});

it('coalesces refreshes and only publishes complete pages from the paired directory', async () => {
  const process = processFixture(first)({ kind: 'list' });
  if (process.kind !== 'list') throw Error('Missing fixtures');
  const { client, requests } = directory(request => {
    if (request.kind === 'features') return features;
    if (request.kind === 'overview') return request.before === null
      ? { kind: 'overview', before: 5, threads: [latest] }
      : { kind: 'overview', before: null, threads: [older] };
    if (request.kind === 'process' && request.action.kind === 'list') {
      const page = request.action.before === null;
      return { kind: 'process', result: { kind: 'list', before: page ? 9 : null,
        processes: page ? process.processes.slice(0, 1) : process.processes.slice(1) } };
    }
    throw Error('Unexpected request');
  });
  const inventories: (string[] | undefined)[] = [];
  const stop = client.subscribe(() => inventories.push(client.ids()));
  const [a, b] = await Promise.all([
    client.processSummaries(), client.processSummaries(), client.refreshThreads(), client.refreshThreads(),
  ]);
  stop();
  expect(inventories).toEqual([[second, first]]);
  expect(client.summaries()?.get(second)).toEqual(latest);
  expect(client.bots()?.get(first)).toBe('Scout');
  expect(client.titles().get(second)).toBe(latest.title);
  expect(a).toBe(b);
  expect(a).toHaveLength(3);
  expect(a[0].id).toBe(sampleProcess);
  expect(a[1]).not.toHaveProperty('detail');
  expect(a[1]).not.toHaveProperty('threadId');
  expect(requests.filter(r => r.kind === 'overview').map(r => r.before)).toEqual([null, 5]);
  expect(requests.filter(r => r.kind === 'process').map(r => r.action)).toEqual([
    { kind: 'list', before: null }, { kind: 'list', before: 9 },
  ]);
  expect(requests).toHaveLength(5);
});

it('retains the last complete listing when the next page is corrupt or disconnected', async () => {
  let badPage: unknown;
  const { client } = directory(request => {
    if (request.kind === 'features') return features;
    if (request.kind !== 'overview') throw Error('unexpected');
    if (!badPage) return { kind: 'overview', before: null, threads: [older] };
    return request.before === null ? { kind: 'overview', before: 3, threads: [latest] } : badPage;
  });
  await client.refreshThreads();
  for (badPage of [
    { kind: 'error', message: 'offline' },
    { kind: 'overview', before: 3, threads: [older] },
    { kind: 'overview', before: null, threads: [latest] },
    { kind: 'overview', before: null, threads: [{ ...older, activity: 'waiting' }] },
  ]) {
    await expect(client.refreshThreads()).rejects.toThrow();
    expect(client.ids()).toEqual([first]);
    expect(client.titles().has(second)).toBe(false);
    expect(client.summaries()?.get(first)).toEqual(older);
  }
});

it('uses ID-only placement lists on older servers and never probes static placements', async () => {
  const { client, requests } = directory(request => {
    if (request.kind === 'features') return { kind: 'features', features: ['resourceChoicesV1'] };
    if (request.kind === 'list') return { kind: 'list', threadIds: [first, second] };
    if (request.kind === 'bots') return { kind: 'bots', bots: [{ name: 'Scout', threadId: first }] };
    throw Error('Unexpected directory request');
  });
  await client.refreshThreads();
  expect(client.ids()).toEqual([second, first]);
  expect(client.bots().get(first)).toBe('Scout');
  expect(await client.processSummaries()).toEqual([]);
  expect(requests).toHaveLength(3);
  const fixed = new NativeThreads(false, () => { throw Error('No directory'); }, async () => [second]);
  await fixed.refreshThreads();
  expect(fixed.ids()).toEqual([second]);
  expect(await fixed.processSummaries()).toEqual([]);
  expect(fixed.bots().size).toBe(0);
});

it('renegotiates on reconnect and cannot reuse an old decision on an ID-only authority', async () => {
  let upgraded = false;
  const { client } = directory(request => {
    if (request.kind === 'features') return upgraded ? features : { kind: 'features', features: [] };
    if (request.kind === 'list') return { kind: 'list', threadIds: [second] };
    if (request.kind === 'bots') return { kind: 'bots', bots: [] };
    if (upgraded && request.kind === 'overview') return { kind: 'overview', before: null, threads: [latest] };
    throw Error('Unexpected request');
  });
  await client.refreshThreads();
  expect(client.summaries()).toBeUndefined();
  upgraded = true;
  client.reconnected();
  await client.refreshThreads();
  expect(client.summaries()?.get(second)?.decision).toEqual(latest.decision);
  upgraded = false;
  client.reconnected();
  await client.refreshThreads();
  expect(client.summaries()).toBeUndefined();
  expect(client.ids()).toEqual([second]);
});

it('discovers Computers after an in-place Worker upgrade without reconnecting the pairing', async () => {
  let upgraded = false;
  const { client, requests } = directory((request) => {
    if (request.kind === 'features')
      return upgraded ? { kind: 'features', features: [...features.features, 'computeV1'] } : features;
    if (request.kind === 'command') {
      const kind = request.action.kind;
      if (kind === 'inventory') return { kind: 'command', result: { kind, computers: [] } };
      if (kind === 'attachments') return { kind: 'command', result: { kind, attachments: [] } };
      if (kind === 'commands') return { kind: 'command', result: { kind, commands: [], before: null } };
    }
    throw Error('Unexpected directory method');
  });

  await client.supportsResourceChoices();
  expect(client.service().named).toBeFalsy();
  await expect(client.command({ kind: 'inventory' })).rejects.toThrow('named Computers');
  expect(requests.every((r) => r.kind === 'features')).toBe(true);
  const before = requests.length;
  upgraded = true;
  const refresh = () =>
    Promise.all([
      client.command({ kind: 'inventory' }),
      client.command({ kind: 'attachments' }),
      client.command({ kind: 'commands' }),
    ]);
  await refresh();
  expect(client.service().named).toBe(true);
  await refresh();
  expect(requests.slice(before).map((r) => r.kind)).toEqual([
    'features', 'command', 'command', 'command', 'command', 'command', 'command',
  ]);
});

it('keeps service discovery separate from inventory and refreshes it across a Worker update', async () => {
  let live = true;
  const {client} = directory(request => {
    if (request.kind === 'features') return {kind:'features', features:live ? ['workingTreeV1', 'inferenceBlocked'] : []};
    throw Error('Unexpected directory method');
  });
  const changes: boolean[] = [];
  const stop = client.subscribeService(() => changes.push(client.service().tree));
  await client.supportsResourceChoices();
  expect(client.service()).toEqual({tree:true, download:false, compute:false, blocked:true});
  live = false;
  client.reconnected();
  await client.supportsResourceChoices();
  stop();
  expect(changes).toEqual([true,false]);
  expect(client.service()).toEqual({tree:false, download:false, compute:false, blocked:false});
  await expect(client.files.list()).rejects.toThrow('unavailable');
});
