// @vitest-environment node
/// <reference types="bun" />
// Prompting from the app against a real dev Host, reached through a dev Dispatcher it joined
// (`testing/dev-dispatcher.ts`), WVE-102: new threads, prompts, steers, queued prompts,
// cancelling, modes and an agent that needs signing in. Skipped unless the debug `weave` and fake
// agent are built.
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppModel, OpenThread } from '@/app/app-controller';
import { blocksText, type TranscriptEntry } from '@/chat/acp-transcript';
import { HostConnection, websocketConnector } from './connection';
import type { SocketOpener } from './dispatcher';
import type { HostStore } from './host-store';
import { devStore, startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, startDevHost, unixConnector, type DevHost } from './testing/dev-host';

const waitFor = async <T,>(find: () => T | undefined | false, what: string, ms = 15_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(20);
  }
};

const line = (entry: TranscriptEntry) => {
  if (entry.kind === 'message') {
    const text = blocksText(entry.chunks.filter(({ kind }) => kind === 'message').flatMap(({ content }) => content));
    return `${entry.role}${entry.steer ? ' (steer)' : ''}${entry.optimistic ? ' (sending)' : ''}: ${text}`;
  }
  return entry.kind === 'diagnostic' ? `${entry.severity}: ${entry.title}` : entry.kind;
};

/** A PNG of one pixel. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe.skipIf(!devHostAvailable())('prompting from the app with a dev Host', () => {
  let host: DevHost;
  let local: HostConnection;
  let store: HostStore;
  let hostId: string;
  let dispatcher: DevDispatcher;
  // Holds back the Host's notifications, but not its answers, while `held`.
  const gate = { held: false, queue: [] as (() => void)[] };
  const gated: SocketOpener = (url, subprotocol) => (events) => websocketConnector(url, subprotocol)({
    message(text) {
      const message = JSON.parse(text) as Record<string, unknown>;
      if (gate.held && 'method' in message && !('id' in message)) gate.queue.push(() => events.message(text));
      else events.message(text);
    },
    closed: events.closed,
  });
  const release = () => {
    gate.held = false;
    for (const deliver of gate.queue.splice(0)) deliver();
  };

  const model = (): AppModel => store.snapshot();
  const thread = (): OpenThread => {
    const open = model().thread;
    if (!open) throw new Error('No thread is open.');
    return open;
  };
  const lines = () => thread().transcript.entries.map(line);
  const until = (what: string, done: (lines: string[], open: OpenThread) => boolean, ms?: number) =>
    waitFor(() => model().thread && done(lines(), thread()) ? lines() : undefined, what, ms);
  const create = async (agentId: string) => {
    await store.actions.createThread({ hostId, cwd: host.cwd, agentId });
    return thread();
  };
  const running = () => until('the turn to run, and the agent to answer', (current, open) =>
    open.transcript.turn.status === 'running' && current.some((entry) => entry.startsWith('assistant: Chunk')));

  beforeAll(async () => {
    [dispatcher, host] = await Promise.all([startDevDispatcher(), startDevHost()]);
    await dispatcher.join(host, 'studio');
    local = await HostConnection.connect({
      connector: unixConnector(host.socket),
      client: { name: 'weave-tui', version: '0' },
      credentials: { method: 'local' },
      onEvent: () => {},
    });
    ({ store } = devStore({ socket: gated, schedule: (notify) => queueMicrotask(notify) }));
    await store.start();
    await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer() });
    hostId = model().hosts[0].id;
  }, 60_000);

  afterAll(async () => {
    release();
    store?.stop();
    local?.close();
    await host?.stop();
    await dispatcher?.stop();
  });

  it('starts a thread and prompts it', async () => {
    const open = await create('fake');
    expect(open.transcript.entries).toEqual([]);
    expect(model().threads.find(({ key }) => key === open.key)).toMatchObject({ agentId: 'fake', cwd: host.cwd, state: 'open' });
    expect(open.canAttachImages).toBe(true);
    expect(open.canAttachTextFiles).toBe(true);
    await store.actions.send('hello there');
    expect(await until('the answer', (current) => current.includes('assistant: You said: hello there'))).toEqual([
      'user: hello there',
      'assistant: You said: hello there',
    ]);
    // Its own prompt carries no origin: it came from here.
    expect(thread().transcript.entries[0]).not.toHaveProperty('origin');
  });

  it('sends photos with a prompt', async () => {
    await store.actions.send('What is this?', [{ mimeType: 'image/png', data: PIXEL }]);
    const shown = await until('the answer', (current) => current.some((entry) => entry.includes('You said: What is this? Attachments: image image/png')));
    // Shown once: the journaled prompt replaced the one shown while sending.
    expect(shown.slice(-2)).toEqual(['user: What is this?', 'assistant: You said: What is this? Attachments: image image/png.']);
    expect(shown.filter((entry) => entry === 'user: What is this?')).toHaveLength(1);
    const prompt = thread().transcript.entries.at(-2);
    expect(prompt?.kind === 'message' && prompt.chunks[0].content.map(({ type }) => type)).toEqual(['text', 'image']);
  });

  it('steers a running turn', async () => {
    expect(thread().canSteer).toBe(true);
    await store.actions.send('/slow 30');
    await running();
    await store.actions.send('Mention the steer.');
    const shown = await until('the steer to be answered', (current) => current.includes('assistant: You steered: Mention the steer.'));
    expect(shown).toContain('user (steer): Mention the steer.');
    await until('the turn to end', (_, open) => open.transcript.turn.status === 'stopped');
  });

  it('honors Queue on a steering agent and starts the follow-up as its own turn', async () => {
    expect(thread().canSteer).toBe(true);
    expect(store.actions.canChooseQueue).toBe(true);
    await store.actions.send('/slow 5');
    await running();
    const file = { resource: { uri: 'attachment:///Meeting%20notes.md', mimeType: 'text/markdown', text: 'A typed note' } };
    await store.actions.send('After this turn.', [file], 'queue');
    await waitFor(() => thread().queued.some((prompt) => prompt.text === 'After this turn.' && !prompt.steering), 'the explicit queue');
    expect(thread().queued[0].attachments).toEqual([file]);
    const shown = await until('the follow-up', (current) => current.includes('assistant: You said: After this turn. Attachments: embedded resource.'));
    expect(shown).toContain('user: After this turn.');
    expect(shown).not.toContain('user (steer): After this turn.');
    expect(thread().queued).toHaveLength(0);
  });

  it('starts a turn with a steer that arrives after the turn ended', async () => {
    const threadId = thread().key.slice(hostId.length + 1);
    await store.actions.send('/slow 3');
    await running();
    // The app hears nothing more while the turn ends on the Host, so it still steers.
    gate.held = true;
    for (;;) {
      const { threads } = await local.request('threads/list', {});
      if (threads.find(({ info }) => info.sessionId === threadId)?.activity === 'idle') break;
      await Bun.sleep(50);
    }
    expect(thread().transcript.turn.status).toBe('running');
    await store.actions.send('Too late to steer.');
    release();
    const shown = await until('the new turn', (current) => current.includes('assistant: You said: Too late to steer.'));
    expect(shown).toContain('user: Too late to steer.');
    expect(shown).not.toContain('user (steer): Too late to steer.');
  });

  it('cancels the running turn', async () => {
    await store.actions.send('/slow 50');
    await running();
    await store.actions.cancelTurn();
    const shown = await until('the turn to stop', (current, open) => open.transcript.turn.status === 'stopped' && current.includes('info: Turn cancelled'));
    expect(shown.at(-1)).toBe('info: Turn cancelled');
  });

  it('sets a mode and a config option, as every client sees them', async () => {
    await store.actions.setMode('code');
    await until('the mode', (_, open) => open.transcript.currentModeId === 'code');
    const model = thread().transcript.configOptions.find(({ id }) => id === 'model');
    const other = model?.type === 'select'
      ? model.options.flatMap((item) => 'options' in item ? item.options : [item]).find(({ value }) => value !== model.currentValue)
      : undefined;
    expect(other).toBeDefined();
    await store.actions.setConfigOption('model', other!.value);
    await until('the config option', (_, open) =>
      open.transcript.configOptions.some((option) => option.id === 'model' && option.currentValue === other!.value));
  });

  it('queues a message while a turn runs in an agent that can\'t steer, and sends it after', async () => {
    await create('fake-minimal');
    expect(thread().canAttachTextFiles).toBe(false);
    await store.actions.send('/slow 4');
    await running();
    expect(thread().canSteer).toBe(false);
    await store.actions.send('After that.');
    // The Host holds it, and says so before it answers.
    expect(thread().queued).toMatchObject([{ text: 'After that.' }]);
    const shown = await until('the queued prompt to be answered', (current) => current.includes('assistant: You said: After that.'));
    expect(shown.filter((entry) => entry.startsWith('user'))).toEqual(['user: /slow 4', 'user: After that.']);
    expect(thread().queued).toEqual([]);
  });

  it('shares the Host\'s queue with other clients, and resumes it after a cancel', async () => {
    const open = await create('fake-minimal');
    const threadId = open.key.slice(hostId.length + 1);
    await store.actions.send('/slow 50');
    await running();
    // The TUI queues one, unattached; this device queues another.
    await local.request('queue/add', { threadId, prompt: [{ type: 'text', text: 'From the TUI.' }] });
    await store.actions.send('From here.');
    const queued = await waitFor(() => thread().queued.length === 2 && thread().queued, 'both queued');
    expect(queued).toMatchObject([{ text: 'From the TUI.', origin: 'the TUI' }, { text: 'From here.' }]);
    expect(queued[1]).not.toHaveProperty('origin');
    // Taking one out takes it out for everyone.
    store.actions.removeQueued(queued[0].id);
    await waitFor(() => thread().queued.length === 1, 'the TUI\'s to leave the queue');
    // A cancelled turn pauses the queue, until the person resumes it.
    await store.actions.cancelTurn();
    await waitFor(() => thread().queuePaused, 'the queue to pause');
    expect(thread().transcript.turn.status).not.toBe('running');
    await store.actions.resumeQueue();
    const shown = await until('the queued prompt to be answered', (current) => current.includes('assistant: You said: From here.'));
    expect(shown.filter((entry) => entry.startsWith('user'))).toEqual(['user: /slow 50', 'user: From here.']);
    expect(thread().queued).toEqual([]);
    expect(thread().queuePaused).toBeUndefined();
  });

  it('opens a thread another thread\'s agent started, saying where its prompt came from', async () => {
    // The TUI's thread, whose agent hands work to another through the Host.
    const caller = await local.request('thread/create', { agentId: 'fake', cwd: host.cwd });
    await local.request('turn/start', {
      threadId: caller.threadId,
      prompt: [{ type: 'text', text: 'tool start_thread {"agentId": "fake", "prompt": "hello from the caller"}' }],
    });
    let delegated: string | undefined;
    for (const deadline = Date.now() + 15_000; !delegated && Date.now() < deadline; await Bun.sleep(50)) {
      const { threads } = await local.request('threads/list', {});
      delegated = threads.find(({ startedBy }) => startedBy === caller.threadId)?.info.sessionId;
    }
    expect(delegated).toBeDefined();
    store.actions.selectThread(`${hostId}/${delegated}`);
    await until('the delegated thread\'s answer', (current) => current.includes('assistant: You said: hello from the caller'));
    const prompt = thread().transcript.entries.find((entry) => entry.kind === 'message' && entry.role === 'user');
    expect(prompt).toMatchObject({ origin: 'another thread' });
  });

  it('closes a thread nobody prompted when it leaves it', async () => {
    const blank = await create('fake');
    const threadId = blank.key.slice(hostId.length + 1);
    store.actions.selectThread(undefined);
    for (let tries = 0; ; tries += 1) {
      const { threads } = await local.request('host/status', {});
      if (!threads.some(({ info }) => info.sessionId === threadId)) break;
      if (tries > 200) throw new Error('The blank thread stayed open.');
      await Bun.sleep(50);
    }
  });

  it('moves a thread to a new agent process', async () => {
    await create('fake');
    await store.actions.send('before');
    await until('the answer', (current) => current.includes('assistant: You said: before'));
    await store.actions.reopenThread();
    expect(thread().reopening).toBeUndefined();
    await until('the reopen', (current) => current.includes('info: Reopened this thread in a new agent process'));
    await store.actions.send('after');
    await until('the answer from the new process', (current) => current.includes('assistant: You said: after'));
  });

  it('closes a thread, then deletes it', async () => {
    const { key } = thread();
    await store.actions.closeThread(key);
    expect(model().selectedKey).toBeUndefined();
    await waitFor(() => model().threads.find((listed) => listed.key === key)?.state === 'closed', 'the thread to close');
    await store.actions.deleteThread(key);
    expect(model().error).toBeUndefined();
    expect(model().threadErrors).toBeUndefined();
    await waitFor(() => !model().threads.some((listed) => listed.key === key), 'the thread to go');
  });

  it('says to sign in on the Host\'s computer when the agent needs it', async () => {
    await expect(store.actions.createThread({ hostId, cwd: host.cwd, agentId: 'fake-auth' }))
      .rejects.toThrow(/needs signing in\. Run `weave agents login --agent fake-auth` on the Host's computer/);
  });

  it('says why an agent that exits before it starts went (WVE-245)', async () => {
    await expect(store.actions.createThread({ hostId, cwd: host.cwd, agentId: 'gone' }))
      .rejects.toThrow(/^\S+ exited before starting \(exit 127\): weave-agent: line 0: exec: npx: not found\n\nloading$/);
  });

  it('lists the Host\'s directories, and starts a thread in one picked there', async () => {
    expect(model().hosts[0].canBrowse).toBe(true);
    await mkdir(join(host.cwd, 'picked', 'deeper'), { recursive: true });
    const listed = await store.actions.listDirectory({ hostId, path: join(host.cwd, 'picked', '..') });
    expect(listed).toMatchObject({ path: host.cwd, directories: ['picked'], truncated: false });
    expect(listed.files).toContain('README.md');
    expect(listed.files).not.toContain('picked');
    expect(listed.parent).toBe(dirname(host.cwd));
    const home = await store.actions.listDirectory({ hostId });
    expect(home.path).toBe(home.home);
    await expect(store.actions.listDirectory({ hostId, path: join(host.cwd, 'missing') }))
      .rejects.toThrow(`${join(host.cwd, 'missing')} doesn't exist`);

    await store.actions.createThread({ hostId, cwd: join(host.cwd, 'picked'), agentId: 'fake' });
    expect(model().threads.find(({ key }) => key === thread().key)?.cwd).toBe(join(host.cwd, 'picked'));
  });

  it('renames a thread from the app, and its agent renames it through the Host too', async () => {
    const { key } = await create('fake');
    expect(model().hosts[0].canRename).toBe(true);
    await store.actions.send('hello');
    await until('the answer', (current) => current.includes('assistant: You said: hello'));
    const listedTitle = () => model().threads.find((listed) => listed.key === key)?.title;

    await store.actions.renameThread(key, '  Named here ');
    await until('the rename', (current) => current.includes('info: You renamed this thread to “Named here”'));
    await waitFor(() => listedTitle() === 'Named here', 'the listed title');
    await expect(store.actions.renameThread(key, ' ')).rejects.toThrow("Couldn't rename it: a title can't be empty.");

    await store.actions.send('/tool rename_thread {"title": "Named by its agent"}');
    await until('the agent\'s rename', (current) => current.includes('info: The agent renamed this thread to “Named by its agent”'));
    await waitFor(() => listedTitle() === 'Named by its agent', 'the agent\'s title');
    expect(thread().transcript.title).toBe('Named by its agent');
  });
});
