// Loaded after the pinned MessagesTimeline.browser.test.tsx setup in a temporary sibling.
// This reuses its providers, typed builders and test doubles. The timeline, projection,
// HTML frame, theme bridge and layout are real. Replace only the grant with a local Blob.
import '../../index.css';
import { injectHtmlRenderBootstrap } from '@t3tools/shared/htmlRender';
import { inspectReply } from '../../PROBE/inspect.js';
import { layouts } from '../../PROBE/samples';
import { scenes, narration, chart, checkScene } from '../../PROBE/scenes';

const grant = vi.hoisted(() => ({ url: '', appearance: 'light' as 'light' | 'dark' }));
vi.mock(import('~/hooks/useTheme'), async (original) => {
  const theme = await original();
  return { ...theme, useTheme: () => ({ ...theme.useTheme(), resolvedTheme: grant.appearance }),
    useRenderedAppearance: () => grant.appearance };
});
vi.mock(import('~/assets/longLivedAssetUrls'), async (original) => ({
  ...(await original()),
  useLongLivedAssetUrl: () => ({ _tag: 'Success', url: grant.url, expiresAt: Date.now() + 900_000 }),
}));

const runId = RunId.make('synthetic');
const threadId = ThreadId.make('thread-parity');
const startedAt = '2026-11-12T11:40:21.867Z';
const completedAt = '2026-11-12T11:40:26.592Z';

function visualEntries() {
  // Exercise session-logic's promotion of a completed dynamic tool result to a visual.
  const items = [
    { type: 'user_message', text: chart.prompt, messageId: MessageId.make('question'),
      inputIntent: 'turn_start', createdBy: 'user', creationSource: 'server', attachments: [] },
    { type: 'command_execution', input: 'Read times.csv' },
    { type: 'dynamic_tool', toolName: 'mcp__t3-code__html_render', input: { title: chart.reference.title },
      output: { structuredContent: { htmlRender: chart.reference }, content: [] } },
    { type: 'command_execution', input: 'Verify units' },
    { type: 'assistant_message', messageId: MessageId.make('reply'), text: chart.answer, streaming: false },
  ];
  const visibleTurnItems = items.map(({ type, ...fields }, position) => {
    const time = DateTime.makeUnsafe(Date.parse(startedAt) + 1000 * position);
    const id = TurnItemId.make('step-' + position);
    return { ...v2Item(type, { ...fields, id, threadId, runId, ordinal: position,
      startedAt: time, updatedAt: time, completedAt: time }), position, sourceThreadId: threadId, sourceItemId: id };
  });
  return deriveTimelineEntriesFromVisibleTurnItems({ visibleTurnItems, optimisticMessages: [] });
}

function journalEntries(running: boolean) {
  const action = (index: number) => work('tool-' + index, { runId, createdAt: startedAt, tone: 'tool', label: narration.actions[index],
    toolLifecycleStatus: 'completed' });
  const say = (id: string, text: string) => message(text, { runId, createdAt: startedAt, updatedAt: startedAt, role: 'assistant' }, id);
  const entries = [message(narration.prompt, { runId, createdAt: startedAt, updatedAt: startedAt, inputIntent: 'turn_start' }),
    say('first', narration.first), action(0), action(1)];
  if (!running) entries.push(say('second', narration.second), action(2), action(3), say('last', narration.answer));
  return entries;
}

for (const { name, width, dark } of layouts) for (const scene of scenes) {
  it('measures ' + scene.id + ' at ' + name, { timeout: 90_000 }, async () => {
    await page.viewport(width + 24, 650);
    grant.appearance = dark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', dark);
    grant.url = URL.createObjectURL(new Blob([injectHtmlRenderBootstrap(chart.html)], { type: 'text/html' }));
    try {
      const container = document.createElement('main');
      container.style.cssText = 'display:flex;flex-direction:column;height:510px;width:' +
        (width + 24) + 'px;background:var(--background)';
      await using screen = await render(null, { container });
      const props = baseProps();
      for (const [index, stage] of scene.stages.entries()) {
        const key = name + '-' + scene.id + '-' + index;
        const running = stage === 'Running';
        if (stage === 'Expanded') {
          await screen.getByRole('button', { name: /^Worked for/ }).first().click();
        } else {
          const entries = scene.id === 'visual' ? visualEntries() : journalEntries(running);
          const cold = stage === 'Reopened';
          await screen.rerender(<MessagesTimeline {...(cold ? baseProps() : props)} key={cold ? 'cold' : 'live'}
            resolvedTheme={dark ? 'dark' : 'light'} threadRef={{ environmentId: ENVIRONMENT_ID, threadId }}
            latestRun={{ runId, startedAt, status: running ? 'running' : 'completed', completedAt: running ? null : completedAt }}
            timelineEntries={entries} isWorking={running} />);
        }
        await vi.waitFor(() => {
          checkScene(scene.id, stage, container.innerText);
          if (scene.id === 'visual') {
            const frames = container.querySelectorAll('iframe');
            expect(frames).toHaveLength(1);
            expect(frames[0].sandbox.contains('allow-same-origin')).toBe(false);
            expect(frames[0].getBoundingClientRect().height).toBeGreaterThan(chart.reference.height);
          }
        }, { timeout: 10_000 });
        await document.fonts.ready;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const state = inspectReply(container);
        checkScene(scene.id, stage, state.text);
        console.log('PARITY_SCENE ' + JSON.stringify({ key, state }));
        console.log('PARITY_PNG ' + key + ' ' + await page.screenshot({ element: container, save: false }));
      }
    } finally {
      URL.revokeObjectURL(grant.url);
    }
  });
}
