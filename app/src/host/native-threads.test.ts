import { expect, it } from 'vitest';
import type { Body, Frame } from '../../../protocol/thread/v2';
import type { TransportEvents } from './connection';
import { NativeThreads, NativeView, type State } from './native-threads';

const id = 'wt-0123456789012345678901';
const head = { generation: 'first', entryId: 12 };
const state: State = { kind: 'state', head, home: null, active: null, pending: null, partial: '', queued: [], closed: false };
const input = { kind: 'input', turnId: 'turn', text: 'Hello' } as const;

async function start() {
  const sent: Body[] = [];
  const peers: TransportEvents[] = [];
  const view = new NativeView(id, async (events) => {
    peers.push(events);
    return { send(text) { sent.push((JSON.parse(text) as Frame).body); }, close() {} };
  });
  const unsubscribe = view.subscribe(() => {});
  const receive = (body: Body, threadId = id) => peers.at(-1)!.message(JSON.stringify({ protocol: 'weave.thread.v2', threadId, body }));
  await Promise.resolve();
  expect(sent).toEqual([{ kind: 'attach' }]);
  return { sent, view, unsubscribe, receive, peers };
}

it('resumes after private gaps and replaces live state even at the same head', async () => {
  const { sent, view, receive, unsubscribe, peers } = await start();
  receive({ kind: 'entry', cursor: { ...head, entryId: 3 }, item: input });
  receive({ ...state, active: 'turn', partial: 'Streaming', queued: [input] });
  peers[0].closed({});
  expect(view.snapshot().online).toBe(false);
  await view.connect();
  expect(sent.at(-1)).toEqual({ kind: 'attach', after: head });
  peers[0].message('stale');
  receive({ kind: 'entry', cursor: { ...head, entryId: 3 }, item: input });
  receive(state);
  expect(view.snapshot()).toMatchObject({ entries: [{ item: input }], online: true, state });
  unsubscribe();
  expect(sent).toHaveLength(2);
});

it('only retries the exact unacknowledged command on explicit request in the same generation', async () => {
  const { sent, view, receive, unsubscribe, peers } = await start();
  receive(state);
  view.command({ kind: 'submit', prompt: [{ kind: 'text', text: 'hello' }] });
  const command = view.snapshot().sending!;
  peers[0].closed({});
  await view.connect();
  receive(state);
  view.manage({ kind: 'close' });
  expect(sent).toHaveLength(3);
  expect(view.snapshot().uncertain).toEqual(command);
  view.retry();
  expect(sent[3]).toEqual(command);
  receive({ kind: 'accepted', key: command.key });
  expect(view.snapshot().accepted).toEqual(command);
  expect(view.snapshot().uncertain).toBeUndefined();
  unsubscribe();
});

it('clears history on reset and never applies an old approval against the replacement', async () => {
  const { sent, view, receive, unsubscribe } = await start();
  receive({ kind: 'entry', cursor: head, item: input });
  receive({ ...state, active: 'turn', pending: 'permission' });
  view.command({ kind: 'answer', requestId: 'permission', answer: { kind: 'decision', allow: true } }, 'turn');
  await view.connect();
  const next = { generation: 'second', entryId: 0 };
  receive({ kind: 'resetRequired', head: next });
  expect(sent.at(-1)).toEqual({ kind: 'attach' });
  receive({ ...state, head: next });
  expect(view.snapshot().entries).toEqual([]);
  view.retry();
  expect(sent).toHaveLength(4);
  view.dismiss();
  view.manage({ kind: 'detachHome' });
  receive({ kind: 'rejected', key: view.snapshot().sending!.key, reason: 'forbidden' });
  expect(view.snapshot().error).toContain('forbidden');
  unsubscribe();
});

it('rejects a mismatched Thread, malformed state and unexpected receipts', async () => {
  for (const invalid of ['wrong Thread', 'missing head', 'unsolicited']) {
    const { view, receive, peers, unsubscribe } = await start();
    if (invalid === 'wrong Thread') receive(state, 'wt-0123456789012345678902');
    if (invalid === 'missing head') peers[0].message(JSON.stringify({ protocol: 'weave.thread.v2', threadId: id, body: { kind: 'state' } }));
    if (invalid === 'unsolicited') receive({ kind: 'accepted', key: 'never issued' });
    expect(view.snapshot().error).toMatch(/Incompatible/);
    expect(view.snapshot().online).toBe(false);
    unsubscribe();
  }
});

it('lists static placements without opening them or offering directory creation', async () => {
  const client = new NativeThreads(false, () => { throw Error('opened'); }, async () => [id]);
  expect(await client.list()).toEqual([id]);
  await expect(client.create('key')).rejects.toThrow('directory');
});
