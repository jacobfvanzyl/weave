// Public metadata is replayed before any private reads, just as on the paired connection.
import type { Item, ResourceAction, ResourceResult, Visual } from '../../../../protocol/thread/v2';

export const comparePrompt = 'Compare reconnect times and show the fix.';
const path = 'src/timeout.ts';
const before = 'export const timeout = 1100;\n';
const after = 'export const timeout = 480;\n';
const title = 'Time to reconnect';
const makePage = (ms: number) => [
  '<style>section{display:grid;grid-template-columns:4em minmax(0,1fr) 4.2em;align-items:center;gap:14px 8px;padding:7px 1px}',
  'b{display:block;height:17px;border-radius:4px;background:var(--chart-2)}b:last-of-type{background:var(--chart-1)}',
  'small{text-align:right;font:12px var(--font-mono)}button{cursor:pointer;color:inherit;background:var(--muted);',
  'padding:8px 12px;border-radius:9px;border:1px solid var(--border);margin-top:8px}</style>',
  '<section>Before<b></b><small>1100 ms</small>After<b style="width:' + Math.round(ms/11) + '%"></b><small>' + ms + ' ms</small></section>',
  '<button>Show difference</button><script>const b=document.querySelector("button");',
  'b.addEventListener("click",()=>{b.textContent="Saved ' + (1100-ms) + ' ms"});</script>',
].join('');
const pages = [makePage(650), makePage(480)];
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const repo = 'pando:fixture';

export async function richReply(turnId: string): Promise<Item[]> {
  const rows: Item[] = [];
  const tool = (tool: string, callId: string, summary: string, result: Partial<Extract<Item, { kind: 'toolEnded' }>>) => {
    rows.push({ kind: 'toolProposed', turnId, tool, callId, summary },
      { kind: 'toolStarted', turnId, callId },
      { kind: 'toolEnded', turnId, callId, outcome: 'succeeded', content: [], ...result });
  };
  tool('weave_edit', 'change', 'Edit ' + path, { edit: path });
  for (const [i, html] of pages.entries()) {
    const bytes = new TextEncoder().encode(html);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const visual: Visual = { handle: 'v-duration', title, text: i ? 'Reconnects are now 620 ms faster.' : 'First run saved 450 ms.',
      revision: i + 1, sha256, bytes: bytes.length };
    tool('html_render', 'chart' + i, title, { visual, content: [{ kind: 'text', text: visual.text }] });
  }
  rows.push({ kind: 'assistant', text: '### Reconnects are faster\n\nThe wait fell from **1.1 s** to **480 ms**. See [timeout.ts](/work/src/timeout.ts:1) for the new limit.' });
  tool('weave_media', 'sample', 'Sample pixel', {
    media: { id: 'pixel', mediaType: 'image/png', name: 'pixel.png', bytes: atob(image).length },
    content: [{ kind: 'text', text: 'Reference pixel' }],
  });
  rows.push({ kind: 'turnEnded', turnId, outcome: { kind: 'completed' } });
  return rows;
}

export function richResource(a: ResourceAction): ResourceResult {
  switch (a.kind) {
    case 'tree': return { kind: 'tree', tree: 'fixture', directory: '/work', repo };
    case 'visual': return { kind: 'visual', html: pages[a.revision - 1] };
    case 'attachment': return { kind: 'attachment', data: image.slice(a.offset) };
    case 'edit': return { kind: 'edit', path, before, after };
    case 'directory': return { kind: 'directory', files: a.path ? ['timeout.ts'] : [], directories: a.path ? [] : ['src'], truncated: false };
    case 'file': if (a.path === path) return { kind: 'file', path, size: after.length, revision: '2',
      ...(a.ticket ? { data: btoa(after) } : { ticket: 'read' }) };
      break;
    case 'changes': return { kind: 'changes', review: { repo, worktree: '/work', base: '01', head: '02',
      branches: [], files: [{ path, kind: 'modified' }], commits: [], truncated: false,
      comparison: a.path ? { path, revision: '02', state: 'ready', before, after } : undefined } };
  }
  return { kind: 'unavailable' };
}
