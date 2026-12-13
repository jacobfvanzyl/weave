import { describe, expect, it } from 'vitest';
import type { AppModel, BotSummary, SessionSummary, ThreadSummary } from '@/app/app-controller';
import { appBlock, desktopBlock, screenBlock, terminalBlock } from './blocks';
import { LAYOUT_VERSION } from './layout';
import { botSelection } from './bots';
import { filterWork, findWork, indexWork, nextWaiting, recentWork, searchTerms, waitingWork } from './work-index';

const thread = (id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
  key: `mac/${id}`, hostId: 'mac', threadId: id, title: id, cwd: '/src/reader',
  state: 'open', agentId: 'test', agentName: 'Example', clients: 0, headless: false,
  lastActivityAt: 10,
  ...overrides,
});

const bot: BotSummary = {
  id: 'scout', name: 'Scout', hostId: 'mac', hostName: 'Desk', home: '/bots/Scout',
  connected: true, state: 'needsYou', agentId: 'test', policy: { otherwise: 'ask' },
  zone: 'Africa/Johannesburg', pauseAfter: 90_000, thread: 'scout-2',
  threads: [{ threadId: 'scout-2', startedAt: 2 }], waitingSince: 8, createdAt: 1, updatedAt: 3,
};

const session: SessionSummary = {
  key: 'mac:/src/reader', directory: '/src/reader', name: 'reader', git: { repo: '/src/reader', branch: 'sidebar' },
  hostId: 'mac', threads: ['mac/test', 'mac/render', 'mac/closed'], running: 0, waiting: 0,
  lastActivityAt: 10, unread: false,
};

function destinations(overrides: Partial<AppModel> = {}) {
  return indexWork({
    hosts: [{ id: 'mac', name: 'Desk', status: 'connected' }], unread: new Set(), agents: {},
    threads: [
      thread('test', { title: 'Test history', lastMessage: 'all colors passed' }),
      thread('render', { title: 'Colors', lastActivityAt: 5 }),
      thread('elsewhere', { title: 'Unrelated to the app' }),
      thread('closed', { state: 'closed', lastActivityAt: 99 }),
      thread('scout-2', { waitingOn: 'Pick a destination' }),
    ],
    projects: [{ id: 'repo', name: 'Reader Kit', locations: [{ hostId: 'mac', path: '/src/reader' }] }],
    bots: [bot], ...overrides,
  }, [session]);
}

describe('the work index', () => {
  it('finds two assignments from the same process by window and Session, without indexing their bindings as text', () => {
    const window = { id: 101, pid: 501, title: 'Reference', app: 'Safari', width: 1280, height: 800, scale: 2, onScreen: true };
    const layout = (id: number) => ({
      version: LAYOUT_VERSION, tabs: [{ id: 'one', root: { kind: 'block' as const, ...appBlock({ ...window, id }, 'same') } }],
    });
    const work = destinations({
      known: [session.directory, bot.home].map((directory, i) => ({ hostId: 'mac', directory, layout: layout(i + 101), threads: [] })),
    });
    const apps = filterWork(work, ['type:app'], new Set());
    expect(apps).toHaveLength(2);
    expect(new Set(apps.map(({ id }) => id)).size).toBe(2);
    expect(findWork(apps, ['safari', 'sidebar'])).toMatchObject([
      { kind: 'App', title: 'Safari — Reference', key: 'same', window: 101, pid: 501, owner: 'sidebar', session: session.key },
    ]);
    expect(findWork(apps, ['safari', 'scout'])).toMatchObject([
      { kind: 'App', key: 'same', window: 102, pid: 501, owner: 'Scout', session: botSelection(bot.id) },
    ]);
    for (const item of apps) if (item.kind === 'App') expect(findWork(work, [item.binding])).toEqual([]);
    expect(filterWork(work, ['type:screen'], new Set())).toEqual([]);
  });

  it('indexes only existing screens and terminals, scoped to the Session or Bot that owns them', () => {
    const saved = {
      version: LAYOUT_VERSION, tabs: [{ id: 'one', title: 'Dev', root: { kind: 'block' as const, ...desktopBlock('same') } }],
    };
    const current = {
      version: LAYOUT_VERSION, tabs: [
        { id: 'two', title: 'Release', root: { kind: 'block' as const, ...screenBlock({ id: 18, pid: 2, title: 'Readme', app: 'Pages' }, 'same') } },
        { id: 'three', title: 'Build', root: { kind: 'block' as const, ...terminalBlock('shell', 'third') } },
      ],
    };
    const work = destinations({
      known: [session.directory, bot.home].map((directory) => ({ hostId: 'mac', directory, layout: saved, threads: [] })),
      session: { key: session.key, hostId: 'mac', directory: session.directory, layout: current, saved: true },
    });
    const screens = work.filter((item) => item.kind === 'Screen');
    expect(screens).toHaveLength(2);
    expect(new Set(screens.map(({ id }) => id)).size).toBe(2);
    expect(findWork(work, ['scout', 'desktop'])).toMatchObject([
      { kind: 'Screen', key: 'same', session: botSelection(bot.id), title: 'Virtual Desktop' },
    ]);
    expect(findWork(work, ['release', 'pages'])).toMatchObject([
      { kind: 'Screen', key: 'same', session: session.key, title: 'Pages — Readme' },
    ]);
    expect(findWork(work, ['shell', 'build'])).toMatchObject([
      { kind: 'Terminal', key: 'third', session: session.key },
    ]);
    expect(screens.some(({ id }) => id.includes('Readme'))).toBe(false);
    expect(recentWork(work).some(({ kind }) => kind === 'Screen' || kind === 'Terminal')).toBe(false);
  });

  it('uses titles first and combines paths, Hosts, branches, Projects and previews', () => {
    const work = destinations();
    const search = (query: string) => findWork(work, searchTerms(query)).map(({ title }) => title);
    expect(search('  COLORS ')).toEqual(['Colors', 'Test history']);
    expect(search('sidebar desk /src kit passed')).toEqual(['Test history']);
    expect(search('Unrelated')).toEqual([]);
    expect(search('closed')).toEqual([]);
    expect(search('destination')).toEqual(['Scout']);
  });

  it('cycles through individual waiting Blocks and Bots and ignores stale state when away', () => {
    const threads = [thread('test', { activity: 'waiting' }), thread('render', { activity: 'waiting', lastActivityAt: 3 })];
    const waiting = waitingWork(destinations({ threads }));
    expect(waiting.map(({ key }) => key)).toEqual(['mac/render', botSelection('scout'), 'mac/test']);
    expect(nextWaiting(waiting, session.key, 'mac/render')).toBe(waiting[1]);
    expect(nextWaiting(waiting, botSelection('scout'))).toBe(waiting[2]);
    expect(nextWaiting(waiting, session.key, 'mac/test')).toBe(waiting[0]);
    expect(nextWaiting([])).toBeUndefined();
    const offline = destinations({
      threads, hosts: [{ id: 'mac', name: 'Desk', status: 'reconnecting' }], bots: [{ ...bot, connected: false }],
    });
    expect(waitingWork(offline)).toEqual([]);
    expect(offline.some(({ kind }) => kind === 'Project')).toBe(false);
  });

  it('offers only the most recent thread per Session and skips a Session represented elsewhere', () => {
    const work = destinations();
    expect(recentWork(work).map(({ key }) => key)).toEqual(['mac/test']);
    expect(recentWork(work, new Set(['thread:mac/render']))).toEqual([]);
    expect(recentWork(work, new Set([`session:${session.key}`]))).toEqual([]);
    expect(recentWork(work, new Set(['thread:mac/removed']))).toHaveLength(1);
    expect(recentWork(destinations({ threads: [thread('render', { activity: 'waiting' }), thread('test')] }))).toEqual([]);
  });
});
