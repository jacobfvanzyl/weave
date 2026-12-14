import { describe, expect, it } from 'vitest';
import type { ThreadSummary } from '@/app/app-controller';
import { macNotices, type NoticeSource, noticesFor, threadLink } from './notices';

const thread = (key: string, change: Partial<ThreadSummary> = {}): ThreadSummary => ({
  key,
  hostId: key.split('/')[0],
  threadId: key.split('/')[1],
  agentId: 'claude',
  agentName: 'Claude',
  cwd: '/Users/me/weave',
  state: 'open',
  clients: 1,
  headless: false,
  ...change,
});

describe('the notices the Mac shows', () => {
  it('alerts privately for waiting and stays quiet on completion', () => {
    const before = [thread('h/1', { activity: 'running', title: 'Fix the build' }), thread('h/2', { activity: 'running' })];
    const after = [thread('h/1', { activity: 'waiting', title: 'Fix the build', waitingOn: 'permission' }), thread('h/2', { activity: 'idle' })];
    expect(noticesFor(before, after)).toEqual([
      { key: 'h/1', title: 'Weave', body: 'A request is waiting.' },
    ]);
  });

  it('says nothing of threads it sees for the first time, or that change otherwise', () => {
    expect(noticesFor([], [thread('h/1', { activity: 'waiting' })])).toEqual([]);
    expect(noticesFor([thread('h/1', { activity: 'idle' })], [thread('h/1', { activity: 'running' })])).toEqual([]);
    expect(noticesFor([thread('h/1', { activity: 'waiting' })], [thread('h/1', { activity: 'running' })])).toEqual([]);
    expect(noticesFor([thread('h/1', { activity: 'idle' })], [thread('h/1', { activity: 'idle', title: 'Renamed' })])).toEqual([]);
  });
});

it('sends one Mac alert per new unseen request and retains local alerts through a Dispatcher outage', () => {
  const item = { id: 'one', hostId: 'h', live: true, request: { threadId: '1', pendingId: 'p', kind: 'permission' as const, createdAt: 1 } };
  const before: NoticeSource = { hosts: [{ id: 'h', name: 'Local', status: 'connected', reportsRequests: true }],
    threads: [thread('h/1', { activity: 'running' })], inbox: { current: true, items: [] } };
  const after: NoticeSource = { ...before, threads: [thread('h/1', { activity: 'waiting' })],
    inbox: { current: true, items: [item, { ...item, id: 'read', seenAt: 5 }, { ...item, id: 'offline', live: false }] } };
  expect(macNotices(undefined, after)).toEqual([]);
  expect(macNotices(before, after)).toEqual([expect.objectContaining({ item: 'one' })]);
  expect(macNotices(before, { ...after, inbox: before.inbox })).toEqual([]);
  expect(macNotices(after, after)).toEqual([]);
  expect(macNotices(after, { ...after, inbox: { current: true, items: [item, { ...item, id: 'two' }] } }))
    .toEqual([expect.objectContaining({ item: 'two' })]);
  const offline = { ...after, inbox: { items: [item], current: false } };
  expect(macNotices(before, offline)).toEqual(noticesFor(before.threads, offline.threads));
  expect(macNotices(offline, after)).toEqual([]);
});

it('uses only the shared schedule and drops a queued review when read, muted or dismissed', () => {
  const before = { hosts: [], threads: [], inbox: { current: true, items: [], preferences: [] } };
  const review = { id: 'r', kind: 'review' as const, alertAt: 30001, createdAt: 1, reason: 'private' };
  const after = { ...before, inbox: { ...before.inbox, notices: [review, { ...review, id: 'quiet', alertAt: null }] } };
  const queued = new Set(['r']);
  const createdAt = Date.now();
  const future = { ...review, createdAt, alertAt: createdAt + 30_000 };
  expect(macNotices(undefined, { ...after, inbox: { ...after.inbox, notices: [future] } })[0].due).toBe(future.alertAt);
  expect(macNotices(undefined, after)).toEqual([]);
  expect(macNotices(before, after)).toEqual([
    { title: 'Weave', body: 'A request is waiting.', key: 'r', item: 'r', due: 30001, expires: 3600001 },
  ]);
  const changed = (update: Partial<typeof review> & { seenAt?: number }) =>
    macNotices(after, { ...after, inbox: { ...after.inbox, notices: [{ ...review, ...update }] } }, queued);
  expect(changed({ alertAt: 60001 })[0].due).toBe(60001);
  expect(changed({ alertAt: undefined })).toEqual([]);
  expect(changed({ seenAt: 400 })).toEqual([]);
  expect(macNotices(after, before, queued)).toEqual([]);
  expect(macNotices(after, after)).toEqual([]);
});

describe('a link that opens a thread', () => {
  it('names its Host and thread', () => {
    expect(threadLink('weave://thread/h-1/t-2')).toBe('h-1/t-2');
  });

  it("isn't any other link", () => {
    expect(threadLink('weave://pair-dispatcher?url=wss://x&code=1')).toBeUndefined();
    expect(threadLink('weave://thread/h-1')).toBeUndefined();
    expect(threadLink('weave://thread/h-1/t-2/more')).toBeUndefined();
    expect(threadLink('https://thread/h-1/t-2')).toBeUndefined();
    expect(threadLink('not a link')).toBeUndefined();
  });
});
