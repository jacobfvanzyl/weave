// Synthetic public frames for the offline UI check. No Dispatcher or model.
import type { Body, DirectoryRequest, Frame, Item } from '../../../../protocol/thread/v2';
import { NativeThreads, type State } from '../native-threads';
import { comparePrompt, richReply, richResource } from './rich-fixture';
import { commandFixture, fixtureChoices, processFixture, sampleReview } from './process-fixture';
import { syncFixture } from './sync-fixture';

const title = 'Fix the reconnect test';
const first = 'wt-d_01234567890123456789';
const initial = (): State => ({
  kind: 'state', closed: false, home: null, active: null, pending: null,
  queued: [], partial: '', head: { generation: 'fixture', entryId: 0 },
});

export function nativeFixture(home = false, sync = false) {
  const process = processFixture(first);
  const command = commandFixture(process);
  const proposals = [sampleReview()];
  const pins = new Map<string, string>();
  const items: (Item | undefined)[] = [
    { kind: 'input', turnId: 'test', text: title },
    { kind: 'assistant', text: 'The test starts a second connection before the first one closes. I’ll wait for the **close event** before checking the replay cursor.' },
    { kind: 'toolProposed', tool: 'weave_edit', turnId: 'test', approvalId: 'permit', callId: 'edit',
      summary: 'Edit src/host/reconnect.test.ts on a' },
  ];
  const pending: State = { ...initial(), active: 'test', pending: 'permit', home: 'a' };
  const threads = new Map([[first, { items, state: pending }]]);
  const updatedAt = Date.now() - 90_000;
  const child = 'wt-d_11234567890123456789';
  const bots = new Map<string, string>();
  if (home) {
    const completed = (text: string): (Item | undefined)[] => [
      { kind: 'input', turnId: 'review', text },
      { kind: 'turnEnded', turnId: 'review', outcome: { kind: 'completed' } },
    ];
    threads.set('wt-d_81245746177193020499', { items: completed('Review the release checklist'), state: initial() });
    const named = 'wt-d_21946963037382818106';
    bots.set(named, 'Scout');
    threads.set(named, { items: completed('Check for open issues'), state: initial() });
    threads.set('wt-d_91346230941381818253', {
      items: [
        { kind: 'input', turnId: 'plan', text: 'Plan the offline editing test' },
        { kind: 'question', turnId: 'plan', requestId: 'device', question: 'Which device should go offline first?' },
      ],
      state: { ...initial(), active: 'plan', pending: 'device' },
    });
  }
  const keys = new Map<string, string>();
  const client = new NativeThreads(true, (id) => async (events) => ({
    close() {},
    async send(text) {
      const thread = threads.get(id);
      if (!thread) {
        const request: DirectoryRequest = JSON.parse(text);
        if (request.kind === 'features') return events.message(JSON.stringify({ kind: 'features', features: [
          ...(sync ? ['cloudProjectsV1', 'projectSyncV1'] : []),
          'resourceChoicesV1', 'overviewV1', 'processListV1', 'computeGrantsV1','computeV1', 'turnIntoBotV1', ...(home ? ['workingTreeV1', 'workingTreeDownloadV1', 'personalLinksV1'] : []),
        ] }));
        if (request.kind === 'compute') {
          const action = request.action;
          if (home && action.kind === 'grants')
            return events.message(JSON.stringify({ kind: 'compute', result: {kind:'grants',grants:[],before:null} }));
          if (action.kind === 'approvals')
            return events.message(JSON.stringify({ kind: 'compute', result: { kind: 'approvals', approvals: proposals, before: null } }));
          if (action.kind === 'decide' && proposals[0]?.id === action.id && proposals[0]?.approval === action.approval) {
            proposals.pop();
            return events.message(JSON.stringify({ kind: 'compute', result: { kind: 'decision', id: action.id, allow: action.allow } }));
          }
          return events.message(JSON.stringify({ kind: 'error', message: 'Proposal changed' }));
        }
        if (sync && request.kind === 'projects') {
          return events.message(JSON.stringify({
            kind: 'projects', projects: [{ name: 'Fieldwork', id: 'p-12345678901234567890', createdAt: updatedAt }], links: [],
          }));
        }
        if (request.kind === 'tree' && home) {
          const revision = 'f'.repeat(64);
          const readme = 'A synthetic Working Tree for the offline layout check.';
          const file = (path: string, size: number) => ({ kind: 'file', path, size, executable: false });
          const result = request.action.kind === 'list'
            ? { kind: 'list', revision, path: '', next: null, items: [
                file('README.md', readme.length), file('archive.bin', 9437291), file('release-build-with-a-long-name.zip', 128 << 20),
              ] }
            : request.action.kind === 'read' && request.action.path === 'README.md'
              ? { kind: 'read', path: 'README.md', revision, size: readme.length, offset: 0, data: btoa(readme), next: null }
              : { kind: 'refused', reason: 'forbidden' };
          return events.message(JSON.stringify({ kind: 'tree', result }));
        }
        if (request.kind === 'overview') return events.message(JSON.stringify({
          kind: 'overview', before: null,
          threads: [...threads].reverse().map(([threadId, { items, state }], index) => ({
            threadId, bot: bots.get(threadId) ?? null, updatedAt: updatedAt - index * 300_000,
            canTurnIntoBot: !state.closed && threadId !== child && !bots.has(threadId),
            title: bots.has(threadId) ? null : items.find(entry => entry?.kind === 'input')?.text.slice(0, 100) ?? null,
            activity: state.closed ? 'closed' : state.pending ? 'waiting' : state.active ? 'running' : 'idle',
            decision: state.pending ? { generation: state.head.generation, requestId: state.pending,
              kind: items.at(-1)?.kind === 'question' ? 'question' : 'approval' } : null,
          })),
        }));
        if (request.kind === 'command')
          return events.message(JSON.stringify({ kind: 'command', result: command(request.action) }));
        if (request.kind === 'process') return events.message(JSON.stringify({ kind: 'process', result: process(request.action) }));
        if (request.kind === 'bots') return events.message(JSON.stringify({ kind: 'bots', bots: [...bots].map(([threadId, name]) => ({ threadId, name })) }));
        if (request.kind === 'list') return events.message(JSON.stringify({ kind: 'list', threadIds: [...threads.keys()] }));
        if (request.kind === 'turnIntoBot') {
          const { name, threadId, key } = request;
          if (!threads.has(threadId) || threads.get(threadId)?.state.closed || threadId === child || bots.has(threadId))
            return events.message(JSON.stringify({ kind: 'error', message: 'Choose an open personal Thread.' }));
          if ([...bots.values()].some(n => n.toLowerCase() === name.toLowerCase()))
            return events.message(JSON.stringify({ kind: 'error', message: 'Bot name already reserved.' }));
          bots.set(threadId, name);
          return events.message(JSON.stringify({ kind: 'bot', key, bot: { threadId, name } }));
        }
        if (request.kind !== 'createBot' && request.kind !== 'create') throw Error('Unsupported fixture request');
        const threadId = keys.get(request.key) ?? 'wt-' + crypto.randomUUID().slice(0, 22);
        keys.set(request.key, threadId);
        if (!threads.has(threadId)) threads.set(threadId, { items: [], state: initial() });
        if (request.kind === 'createBot') {
          bots.set(threadId, request.name);
          return events.message(JSON.stringify({ kind: 'bot', bot: { threadId, name: request.name }, key: request.key }));
        }
        return events.message(JSON.stringify({ kind: 'created', key: request.key, threadId }));
      }
      const { items, state } = thread;
      const { body }: Frame = JSON.parse(text);
      const emit = (body: Body) => events.message(JSON.stringify({ protocol: 'weave.thread.v2', threadId: id, body }));
      if (body.kind === 'resource') {
        if (body.action.kind === 'resources') return emit({ kind: 'resourceResult', key: body.key,
          result: { kind: 'resources', choices: fixtureChoices(false, pins.get(id), state.home) } });
        if (body.action.kind === 'related') return emit({ kind: 'resourceResult', key: body.key,
          result: { kind: 'related', parent: id === child ? first : null, children: id === first && threads.has(child) ? [child] : [] } });
        return emit({ kind: 'resourceResult', key: body.key, result: richResource(body.action) });
      }
      const start = body.kind === 'attach' ? body.after?.entryId ?? 0 : items.length;
      if (body.kind === 'manage') {
        const { change } = body;
        if (change.kind === 'close') { state.closed = true; state.active = state.pending = null; }
        else if (change.kind === 'useTemplate') state.template = change.template;
        else if (change.kind === 'useResources') {
          if (change.choice === 'inherit') pins.delete(id); else pins.set(id, change.choice);
          items.push(undefined); // A private Pi entry advances the head without a public row.
        }
        else state.home = change.kind === 'detachHome' ? null : change.sessionId;
      }
      if (body.kind === 'command') {
        const { turnId, action } = body;
        if (action.kind === 'answer') {
          items.push({ ...action, turnId });
          if (action.answer.kind === 'decision' && action.answer.allow) items.push({ kind: 'toolStarted', turnId, callId: 'edit' },
            { kind: 'toolEnded', turnId, callId: 'edit', outcome: 'succeeded', content: [] });
          items.push({ kind: 'turnEnded', turnId, outcome: { kind: 'completed' } });
          state.pending = state.active = null;
        } else if (action.kind === 'submit') {
          for (const part of action.prompt) if (part.kind === 'text') {
            items.push({ kind: 'input', turnId, text: part.text });
            if (part.text === comparePrompt) {
              items.push(...await richReply(turnId));
              threads.set(child, { state: initial(), items: [
                { kind: 'input', turnId: 'check', text: 'Check the result' },
                { kind: 'assistant', text: 'The follow-up passed.' },
                { kind: 'turnEnded', turnId: 'check', outcome: { kind: 'completed' } },
              ] });
            }
          }
        }
      }
      if (body.kind === 'manage' || body.kind === 'command') emit({ kind: 'accepted', key: body.key });
      for (let i = start; i < items.length; i++) {
        state.head.entryId = i + 1;
        const item = items[i];
        if (item) emit({ kind: 'entry', item, cursor: state.head });
      }
      emit(state);
    },
  }), async () => [], true, async (file, progress, signal) => {
    // Pause for the browser check. Never fetch or export mock bytes.
    progress(Math.min(4 << 20, file.size));
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  }, undefined, sync ? syncFixture() : undefined);
  return client;
}
