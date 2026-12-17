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

it.each([true, false])('verifies each private revision and drops its offline copy on denial or reset · AG-UI %s', async agUI => {
  const { sent, view, receive, peers, unsubscribe } = await start(agUI);
  const { resources } = await import('./thread-resources');
  const { transcript, liveTranscript } = await import('@/chat/native-transcript');
  const { deriveTimelineRows } = await import('@/chat/timeline');
  const { richReply } = await import('./testing/rich-fixture');
  const { richResource } = await import('./testing/rich-fixture');
  const history = [input, ...await richReply('turn')];
  for (const [index, item] of history.entries()) receive({ kind: 'entry', cursor: { ...head, entryId: index + 1 }, item });
  const current = { ...state, head: { ...head, entryId: history.length } };
  receive(current);
  const snapshot = view.snapshot();
  const saved = transcript(id, snapshot.entries, new Map());
  const rows = deriveTimelineRows(saved.entries, false, saved);
  const [row] = rows.filter(r => r.kind === 'visual');
  expect(rows.filter(r => r.kind === 'visual')).toHaveLength(1);
  expect(row.entry.revisions.map(v => v.revision)).toEqual([1, 2]);
  expect(rows.filter(r => r.kind === 'message')).toHaveLength(3);
  const partial = liveTranscript(saved, { ...current, active: 'next', partial: '## Waiting' });
  expect(partial.entries).toHaveLength(saved.entries.length + 1);
  expect(partial.entries[1]).toBe(saved.entries[1]);

  const access = resources(view, head.generation);
  const [first, latest] = row.entry.revisions;
  const reply = (mode: 'original' | 'corrupt' | 'denied') => {
    const body = sent.at(-1);
    if (body?.kind !== 'resource') throw Error('Expected read');
    receive({ kind: 'resourceResult', key: body.key,
      result: mode === 'original' ? richResource(body.action)
        : mode === 'denied' ? { kind: 'unavailable' } : { kind: 'visual', html: 'x'.repeat(first.bytes) } });
  };
  const changed = access.readVisual(first);
  reply('corrupt');
  await expect(changed).rejects.toThrow('changed');
  const checked = access.readVisual(latest);
  reply('original');
  await expect(checked).resolves.toEqual({ html: expect.stringContaining('480 ms') });
  peers[0].closed({});
  await expect(access.readVisual(latest)).resolves.toMatchObject({ offline: true });
  await expect(access.readVisual(first)).rejects.toThrow();
  await expect(resources(view, head.generation).readVisual(latest)).rejects.toThrow();
  await view.connect();
  receive(current);
  const denied = access.readVisual(latest);
  reply('denied');
  await expect(denied).rejects.toThrow('unavailable');
  peers[1].closed({});
  await expect(access.readVisual(latest)).rejects.toThrow();
  await view.connect();
  receive(current);
  const read = access.readVisual(first);
  receive({ kind: 'resetRequired', head: { generation: 'other', entryId: 0 } });
  await expect(read).rejects.toThrow();
  await expect(access.readVisual(latest)).rejects.toThrow();
  unsubscribe();
});

it.each([true, false])('uploads documents privately, retries exactly once and handles a rejected receipt · AG-UI %s', async agUI => {
  const { sent, view, receive, peers, unsubscribe } = await start(agUI);
  const { sendMessage } = await import('./thread-resources');
  receive(state);
  const first = sendMessage(view, 'Read this', [{ resource: {
    uri: 'attachment:///notes.txt', text: 'Hello'.repeat(20_000), mimeType: 'text/plain',
  } }]);
  for (const index of [1, 2]) {
    const body = sent[index];
    if (body.kind !== 'resource' || body.action.kind !== 'upload') throw Error('Expected upload');
    receive({ kind: 'resourceResult', key: body.key, result: { kind: 'upload', next: body.action.offset + body.action.data.length } });
    await Promise.resolve();
  }
  const command = sent[3];
  if (command.kind !== 'command') throw Error('Expected submit');
  expect(command.action).toMatchObject({ kind: 'submit', prompt: [{ kind: 'text', text: 'Read this' }, { kind: 'attachment' }] });
  expect(JSON.stringify(command)).not.toContain('Hello');
  peers[0].closed({});
  await view.connect();
  receive(state);
  expect(sent.at(-1)?.kind).toBe('attach');
  view.retry();
  expect(sent.at(-1)).toEqual(command);
  receive({ kind: 'accepted', key: command.key });
  await first;
  const second = sendMessage(view, 'Another');
  receive({ kind: 'rejected', key: view.snapshot().sending!.key, reason: 'invalid' });
  await expect(second).rejects.toThrow('invalid');
  unsubscribe();
});
