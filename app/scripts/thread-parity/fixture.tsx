// Only the verification build replaces the normal entry with this module.
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { applyAppearance } from '../../src/app/appearance';
import { ContentBlocksView } from '../../src/chat/content-block-view';
import { ChatPane } from '../../src/chat/chat-pane';
import { follow, recordings, type Recording } from '../../src/chat/fixtures/recordings';
import { chart } from './scenes';
import '../../src/styles.css';

const node = document.createElement('main');
node.style.padding = '12px';
document.body.append(node);
document.querySelector('#root')?.remove();
const root = createRoot(node);

export function draw(id: string, chunks: string[], streaming: boolean, dark: boolean, prompt: boolean) {
  applyAppearance({ theme: dark ? 'dark' : 'light', largeText: false, compact: false, wide: false });
  node.style.cssText = 'padding:12px';
  const blocks = chunks.map((text) => ({ type: 'text' as const, text }));
  flushSync(() => root.render(<ContentBlocksView key={id} blocks={blocks} prompt={prompt} isStreaming={streaming} />));
}

// Pass an ordinary tool result through the real ACP reducer. A foreign provider's structured
// payload is data. This fixture deliberately provides no privileged viewer or attachment grant.
function visualJournal(): Recording {
  const recording = structuredClone(recordings.narrate);
  const selected = new Set([1, 2, 8, 9, 22, 27]);
  recording.events = recording.events.filter(({ seq }) => selected.has(seq));
  recording.events.forEach((row, index) => {
    row.seq = index + 1;
    const event = row.event;
    if (event.kind === 'turnStarted') event.prompt = [{ type: 'text', text: chart.prompt }];
    if (event.kind !== 'update') return;
    const update = event.notification.update;
    if (update.sessionUpdate === 'tool_call') {
      update.title = 'html_render';
      update.kind = 'other';
      update.locations = [];
    } else if (update.sessionUpdate === 'tool_call_update') {
      update.content = [{ type: 'content', content: { type: 'text', text: chart.reference.title } }];
      update.rawOutput = { structuredContent: { htmlRender: chart.reference } };
    } else if (update.sessionUpdate === 'agent_message_chunk') {
      update.content = { type: 'text', text: chart.answer };
    }
  });
  return recording;
}

export function drawThread(scene: string, stage: string, dark: boolean, writable = false) {
  applyAppearance({ theme: dark ? 'dark' : 'light', largeText: false, compact: false, wide: false });
  node.style.cssText = 'display:flex;flex-direction:column;height:' + (writable ? '760px' : '510px');
  const recording = scene === 'turn' ? recordings.narrate : visualJournal();
  const model = follow(recording, stage === 'Reopened' ? 'replayed' : 'live',
    ({ seq }) => stage === 'Running' && seq >= 12);
  const forbid = () => { throw Error('Unexpected external action'); };
  const actions = { send: forbid, cancelTurn: forbid, respondToPermission: forbid,
    respondToElicitation: forbid, setMode: forbid, setConfigOption: forbid };
  flushSync(() => root.render(<ChatPane key={scene + (stage === 'Reopened' ? '-cold' : '')}
    title="Fixture" model={model} actions={actions} readOnly={!writable} />));
}

Object.assign(window, { draw, drawThread });
