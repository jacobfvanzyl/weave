// Included only by the isolated verification entry point. All file and Git data is
// synthetic. Real connection, permission and checkout coverage lives in local.host.test.
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { applyAppearance } from '../../src/app/appearance';
import '../../src/styles.css';
import type { AppActions, AppController, OpenThread, ThreadSummary } from '../../src/app/app-controller';
import { createReviewTranscript } from '../../src/chat/acp-showcase';
import type { TranscriptMessage } from '../../src/chat/acp-transcript';
import { ThreadView } from '../../src/components/thread-view';
import type { ReviewSource } from '../../src/host/protocol';
import video from './media/sample.webm?inline';

const repo = '/workspace/weave';
const source = [
  '# Release checklist', '',
  'Review the **recent threads** filter.',
  'Check that closing a thread preserves its journal.',
  'Keep the eight newest open threads.', '',
  '## Replay', '',
  'The recent threads view must keep the same order after reconnect.',
  '', '![Remote image](https://outside.invalid/should-never-load.png)',
].join('\r\n');
const path = 'src/recent.ts';
const revision = '3d2317efcb1fe04d26bae5467ec190a913ed5123';
const recorded = createReviewTranscript('review', Date.parse('2026-11-12T11:37:00Z'));
const before = ['export function recent(threads: Thread[]) {', '  return threads', '    .slice(0, 8)', '}', ''].join('\n');
const after = before.replace('    .slice', "    .filter((thread) => thread.state !== 'closed')\n    .slice");

function chart(label: string, bars: number[]) {
  const canvas = document.createElement('canvas');
  canvas.width = 680;
  canvas.height = 324;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#202032';
  ctx.fillRect(0, 0, 680, 324);
  ctx.fillStyle = '#e3e1f8';
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText(label, 30, 50);
  ctx.font = '18px sans-serif';
  bars.forEach((height, index) => {
    ctx.fillStyle = index === 0 ? '#bba1fb' : '#8ed8c7';
    ctx.fillRect(32 + 80 * index, 266 - height, 52, height);
    ctx.fillStyle = '#c0c1dc';
    ctx.fillText('0' + (index + 1), 44 + 80 * index, 299);
  });
  return { type: 'image' as const, mimeType: 'image/png', data: canvas.toDataURL().split(',')[1] };
}

const summary: ThreadSummary = {
  key: 'lab/review', threadId: 'review', hostId: 'lab', title: 'Keep closed threads out of Recent',
  cwd: repo, agentId: 'fixture', agentName: 'Fixture', state: 'open', activity: 'idle',
  clients: 1, headless: false, git: { repo, worktree: repo, branch: 'filter-recent' },
  startedBy: { key: 'mac/design', label: 'from Review navigation on Mac' },
};

export const calls = { previews: [] as string[], reviews: [] as string[], sends: [] as string[], opened: [] as string[] };
export type Stage = 'live' | 'replay' | 'replaced' | 'offline' | 'prepend' | 'media';

// Six seconds of silence, with real duration and seek information, no permission or network.
function silentWav() {
  const length = 6 * 8000;
  const bytes = new Uint8Array(44 + length);
  const fields = new DataView(bytes.buffer);
  const put = (index: number, text: string) => bytes.set(new TextEncoder().encode(text), index);
  put(0, 'RIFF');
  fields.setUint32(4, 36 + length, true);
  put(8, 'WAVEfmt ');
  fields.setUint32(16, 16, true);
  fields.setUint16(20, 1, true);
  fields.setUint16(22, 1, true);
  fields.setUint32(24, 8000, true);
  fields.setUint32(28, 8000, true);
  fields.setUint16(32, 1, true);
  fields.setUint16(34, 8, true);
  put(36, 'data');
  fields.setUint32(40, length, true);
  bytes.fill(128, 44);
  return btoa(String.fromCharCode(...bytes));
}

const preview = (stage: Stage): NonNullable<AppActions['previewFile']> => async (file, read) => {
  const outside = file.includes('../');
  calls.previews.push((read ? 'read ' : 'inspect ') + file);
  if (stage === 'offline') throw Error('A disconnected Host was contacted');
  if (read && outside && !read.allowOutside) throw Error('No consent');
  const resolved = outside ? '/workspace/private/notes.txt' : file.startsWith('/') ? file : repo + '/' + file;
  const text = outside ? 'The notes on this Host are read-only.' : resolved === repo + '/' + path ? after : source;
  const data = resolved === repo + '/output.png' ? chart('Recent threads', [60, 40, 100, 145, 126, 78, 128, 55]).data : btoa(text);
  const meta = { path: resolved, revision: stage === 'replaced' ? '66771340' : '42ea5572', outside, size: atob(data).length };
  return read ? { ...meta, data } : { ...meta, ticket: 'file-once' };
};
const review = (stage: Stage): NonNullable<AppActions['reviewChanges']> => async (source: ReviewSource, file?: string) => {
  calls.reviews.push(source.kind + ':' + (file ?? ''));
  if (stage === 'offline') throw Error('Git queried while offline');
  return {
    repo, worktree: repo, head: revision, base: 'b'.repeat(40),
    files: [{ path, kind: 'modified' }, { path: 'src/recent.test.ts', kind: 'added' }, { path: 'output.png', kind: 'untracked' }],
    commits: [{ subject: 'Keep recent results stable', oid: revision }], branches: ['main'], truncated: false,
    comparison: file ? {
      path: file, ...file === 'output.png' ? { state: 'binary' as const }
        : { state: 'ready' as const, before, after: file === path ? after : 'const threads = sample();\n' },
      revision: stage === 'replaced' ? '00441177' : '930cf3ec',
    } : undefined,
  };
};

function Destinations({ stage }: { stage: Stage }) {
  const cold = stage !== 'live' && stage !== 'prepend';
  const online = stage !== 'offline';
  const answer: TranscriptMessage = {
    kind: 'message', role: 'assistant', id: 'final-reply', optimistic: false,
    chunks: [{ kind: 'message', content: [
      { type: 'text', text: '## Ready for review\n\nThe **release**  checklist is in [release.md](docs/release.md#L3-L5). See also [notes.txt](../private/notes.txt).\n\nHere are the eight most recent results before and after filtering.' },
      chart('Before filtering', [46, 172, 162, 140, 132, 113, 98, 60]),
      chart('After filtering', [172, 162, 140, 132, 113, 98, 60, 52]),
      { type: 'text', text: 'The release checklist covers reconnecting, too.' },
    ] }],
  };
  if (stage === 'media') {
    // sample.webm is a silent six-frame, 160×90 VP8 color swatch with two white bars.
    answer.chunks = [{ kind: 'message', content: [
      ...Array.from({ length: 48 }, (_, i) => ({ type: 'text' as const, text: '\n\nPlayback note ' + (i + 1) + '.' })),
      { type: 'text', text: '\n\n## Review recordings' },
      { type: 'audio', mimeType: 'audio/wav', data: silentWav() },
      { type: 'resource', resource: { uri: 'https://outside.invalid/sample.webm', mimeType: 'video/webm', blob: video.split(',')[1] } },
      { type: 'resource', resource: { uri: 'file:///lab/archive.bin', blob: btoa('A\x00B') } },
    ] }];
  }
  const entries = recorded.entries.slice(0, -1);
  if (stage === 'prepend') entries.unshift({ ...answer, role: 'user', id: 'earlier', chunks: [{ kind: 'message', content: [{ type: 'text', text: 'Review the release checklist.' }] }] });
  const thread: OpenThread = {
    key: summary.key, attached: online, canSteer: true, canAttachImages: true, queued: [],
    transcript: { ...recorded, entries: [...entries, answer] },
  };
  const actions: Partial<AppActions> = {
    previewFile: preview(stage), reviewChanges: review(stage),
    selectThread(key) { if (key) calls.opened.push(key); },
    send(text) { calls.sends.push(text); },
  };
  const controller: AppController = {
    actions: actions as AppActions,
    model: {
      hosts: [{ id: 'lab', name: 'Studio', status: online ? 'connected' : 'disconnected', canPreview: true, canReviewGit: true },
        { id: 'mac', name: 'Mac', status: 'connected' }],
      threads: [summary, { ...summary, startedBy: undefined, key: 'mac/design', hostId: 'mac', threadId: 'design', title: 'Review navigation' }],
      agents: {}, selectedKey: thread.key, thread, unread: new Set(),
    },
  };
  return <ThreadView key={stage === 'media' ? 'media' : cold ? 'reopened' : 'attached'} thread={thread} controller={controller} />;
}

const root = createRoot(document.getElementById('root')!);
export function drawDestinations(stage: Stage, dark: boolean) {
  applyAppearance({ theme: dark ? 'dark' : 'light', largeText: false, compact: false, wide: false });
  flushSync(() => root.render(<div className="flex h-dvh min-h-0 w-full flex-col"><Destinations stage={stage} /></div>));
}

Object.assign(window, { drawDestinations, calls });
