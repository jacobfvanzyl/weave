import { expect, it } from 'vitest';
import type { Body, Frame } from '../../../protocol/thread/v2';
import type { TransportEvents } from './connection';
import { NativeThreads, NativeView, type State } from './native-threads';

const id = 'wt-0123456789012345678901';
const head = { generation: 'first', entryId: 12 };
const state: State = { kind: 'state', head, home: null, active: null, pending: null, partial: '', queued: [], closed: false };
const input = { kind: 'input', turnId: 'turn', text: 'Hello' } as const;

async function start(agUI = false) {
  const sent: Body[] = [];
  const peers: TransportEvents[] = [];
  const view = new NativeView(id, async (events) => {
    peers.push(events);
    return { send(text) { sent.push((JSON.parse(text) as Frame).body); }, close() {} };
  }, agUI);
  const unsubscribe = view.subscribe(() => {});
  const receive = (body: Body, threadId = id) => peers.at(-1)!.message(JSON.stringify({ protocol: 'weave.thread.v2', threadId, body }));
  await Promise.resolve();
  expect(sent).toEqual([{ kind: 'attach' }]);
  return { sent, view, unsubscribe, receive, peers };
}

it.each([true, false])('resumes after private gaps and replaces live state even at the same head · AG-UI %s', async (agUI) => {
  const { sent, view, receive, unsubscribe, peers } = await start(agUI);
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

it.each([true, false])('only retries the exact unacknowledged command in the same generation · AG-UI %s', async (agUI) => {
  const { sent, view, receive, unsubscribe, peers } = await start(agUI);
  receive(state);
  view.command({ kind: 'submit', prompt: [{ kind: 'text', text: 'hello' }] });
  const command = view.snapshot().sending!;
  expect(command.key.startsWith('ag-ui/submit/')).toBe(agUI);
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

it.each([true, false])('clears history on reset and never applies an old approval against the replacement · AG-UI %s', async (agUI) => {
  const { sent, view, receive, unsubscribe } = await start(agUI);
  receive({ kind: 'entry', cursor: { ...head, entryId: 2 }, item: input });
  receive({ kind: 'entry', cursor: head, item: { kind: 'toolProposed', turnId: 'turn', tool: 'weave_edit',
    approvalId: 'permission', summary: 'on original', callId: 'call' } });
  receive({ ...state, active: 'turn', pending: 'permission' });
  view.command({ kind: 'answer', requestId: 'permission', answer: { kind: 'decision', allow: true } }, 'turn');
  expect(view.snapshot().sending?.key.startsWith('ag-ui/answer/')).toBe(agUI);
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

it('discards a partial replay and binds AG-UI answers and queue controls to the original turn', async () => {
  const { sent, view, receive, unsubscribe, peers } = await start(true);
  receive({ kind: 'entry', cursor: head, item: input });
  receive({ ...state, active: 'turn', partial: 'iP' });
  const cursor = { ...head, entryId: 14 };
  const question = { kind: 'entry', cursor, item: { kind: 'question', turnId: 'turn', requestId: '14', question: 'Which device?' } } as const;
  receive(question);
  expect(view.snapshot().entries).toHaveLength(1);
  peers[0].closed({});
  await view.connect();
  expect(sent.at(-1)).toEqual({ kind: 'attach', after: head });
  receive(question);
  receive({ ...state, head: cursor, active: 'turn', pending: '14' });
  expect(view.snapshot().state?.partial).toBe('');
  expect(view.snapshot().entries.map((row) => row.message?.content)).toEqual(['Hello', 'Which device?']);
  expect(view.snapshot().interrupt).toMatchObject({ reason: 'input_required', message: 'Which device?' });
  const answer = { kind: 'answer', requestId: '14', answer: { kind: 'text', text: 'iPad' } } as const;
  view.command(answer, 'other');
  expect(sent).toHaveLength(2);
  view.command({ kind: 'submit', prompt: [{ kind: 'text', text: 'later' }] }, 'queue');
  const queued = view.snapshot().sending!;
  expect(queued.key).toMatch(/^ag-ui\/control/);
  expect(queued).toMatchObject({ kind: 'command', turnId: 'queue', action: { kind: 'submit' } });
  receive({ kind: 'accepted', key: queued.key });
  view.command(answer, 'turn');
  expect(sent.at(-1)).toMatchObject({ kind: 'command', generation: 'first', turnId: 'turn', action: answer });
  expect(view.snapshot().sending!.key).toContain(view.snapshot().interrupt!.id);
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
