// Loaded only in the verification build. Typed journal publications and a scripted
// reader exercise the real thread, viewer, CSP, dialog, controls and folding.
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { applyAppearance } from '../../src/app/appearance';
import { ChatPane } from '../../src/chat/chat-pane';
import { follow, recordings } from '../../src/chat/fixtures/recordings';
import type { ThreadEventNotification, Visual } from '../../src/chat/transcript-types';
import '../../src/styles.css';
import { chart } from './scenes';

export type Stage = 'paired' | 'running' | 'original' | 'revised' | 'replay' | 'cached' | 'unavailable' | 'retry' | 'legacy';
const node = document.createElement('main');
node.style.cssText = 'display:flex;flex-direction:column;height:100dvh;min-width:0';
document.querySelector('#root')!.replaceWith(node);
const root = createRoot(node);
const first: Visual = {
  handle: 'v-timing', title: chart.reference.title, revision: 1,
  bytes: new TextEncoder().encode(chart.html).length, sha256: '1'.repeat(64),
  height: chart.reference.height, text: chart.answer,
};
const changed = [
  '<style>',
  '.row{display:grid;grid-template-columns:1em minmax(0,1fr) 4.7em;gap:12px;align-items:center;padding:7px 0}',
  '.row b{background:var(--chart-2);border-radius:4px;display:block;height:14px}',
  '.row span{font:13px var(--font-mono);text-align:right}',
  'section{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px}',
  'summary{cursor:pointer;color:var(--muted-foreground)}',
  'button{cursor:pointer;background:var(--muted);border:1px solid var(--border);border-radius:9px;padding:7px 12px;font-size:13px}',
  '@media(max-width:420px){button{min-height:42px}.row{gap:5px}}',
  '</style>',
  ...['A','B','C'].map((name, i) => '<div class="row">' + name + '<b style="width:' +
    [50,75,87.5][i] + '%;' + (i === 2 ? 'background:var(--chart-1)' : '') + '"></b><span>' + [12,18,21][i] + ' min</span></div>'),
  '<section><details><summary>Source</summary><p>Three runs of the same trace, measured from start to finish.</p>',
  '<a href="https://example.invalid/sample?run=C">Method</a></details><button>Seconds</button></section>',
  '<script>const button=document.querySelector("button");button.addEventListener("click",()=>{',
  'const seconds=button.textContent==="Seconds";button.textContent=seconds?"Minutes":"Seconds";',
  'document.querySelectorAll(".row span").forEach((node,i)=>{const minutes=[12,18,21][i];',
  'node.textContent=seconds?minutes*60+" s":minutes+" min";});});</script>',
].join('');
const revision = { ...first, revision: 2, bytes: new TextEncoder().encode(changed).length, sha256: '2'.repeat(64),
  text: 'C now takes 21 minutes, 3 more than B and 9 more than A.' };

function journal(stage: Stage) {
  const recording = structuredClone(recordings.narrate);
  const revised = stage !== 'original' && stage !== 'running' && stage !== 'paired';
  const keep = new Set(stage === 'paired' ? [1, 2, 8, 9, 22, 27] : [1, 2, 8, 9, 10, 11, 22, 27]);
  recording.events = recording.events.filter(({ seq }) => keep.has(seq))
    .flatMap((row): ThreadEventNotification[] => {
      const { event, seq } = row;
      if (event.kind === 'turnStarted') event.prompt = [{ type: 'text', text: chart.prompt }];
      if (event.kind === 'update') {
        const update = event.notification.update;
        if (update.sessionUpdate === 'tool_call') {
          update.title = seq === 8 ? 'html_render' : revised ? 'html_render' : 'Check replay times';
          update.kind = 'other';
          update.locations = [];
        } else if (update.sessionUpdate === 'tool_call_update') {
          update.content = [{ type: 'content', content: { type: 'text', text: 'Recorded the timings.' } }];
        } else if (update.sessionUpdate === 'agent_message_chunk') {
          update.content = { type: 'text', text: stage === 'paired' ? chart.answer :
            revised ? 'The corrected result puts C last.' : 'The gap between B and C was three minutes.' };
        }
      }
      if (seq === 8 || (revised && seq === 10)) {
        return [row, { ...row, event: { kind: 'visual', visual: seq === 8 ? first : revision } }];
      }
      return [row];
    }).map((row, i) => ({ ...row, seq: i + 1 }));
  return follow(recording, stage === 'replay' || stage === 'unavailable' ? 'replayed' : 'live',
    ({ seq }) => stage === 'running' && seq > 5);
}
let state: Stage;
export const reads: number[] = [];
const forbid = () => { throw Error('Unexpected external action'); };
const readVisual = async (page: Visual) => {
  reads.push(page.revision);
  if (state === 'unavailable') {
    state = 'retry';
    throw Error('No verified copy');
  }
  return { html: page.revision === 1 ? chart.html : changed, offline: state === 'cached' };
};
const actions = { send: forbid, cancelTurn: forbid, respondToPermission: forbid,
  respondToElicitation: forbid, setMode: forbid, setConfigOption: forbid };
export function drawVisual(stage: Stage, dark: boolean) {
  state = stage;
  node.style.height = stage === 'paired' ? '510px' : '100dvh';
  applyAppearance({ theme: dark ? 'dark' : 'light', largeText: false, compact: false, wide: false, wrapCode: true });
  const cold = stage === 'replay' || stage === 'unavailable' || stage === 'legacy';
  flushSync(() => root.render(<ChatPane key={cold ? stage : 'live'} title="Replays"
    model={journal(stage)} readOnly attached={stage !== 'cached'}
    actions={stage === 'legacy' ? actions : { ...actions, readVisual }} />));
}
Object.assign(window, { drawVisual, reads });
