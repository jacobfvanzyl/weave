import { diffLines } from 'diff';
import type { Diff, ToolCallStatus } from '@/chat/transcript-types';
import { isPrompt, type TranscriptEntry } from './acp-transcript';
import { messageText } from './message-text';

export type ReportedEdit = {
  id: string;
  entryId: string;
  index: number;
  diff: Diff;
  status: ToolCallStatus;
  prompt?: { id: string; label: string };
  at?: number;
};

/** Each tool report is one edit. Adjacent snapshots needn't form a chain, even at the same path. */
export function reportedEdits(entries: readonly TranscriptEntry[]): ReportedEdit[] {
  const edits: ReportedEdit[] = [];
  let prompt: ReportedEdit['prompt'];
  for (const entry of entries) {
    if (isPrompt(entry)) {
      prompt = { id: entry.id, label: messageText(entry).trim().split('\n', 1)[0].slice(0, 160) };
    }
    if (entry.kind !== 'tool') continue;
    for (const [index, diff] of entry.content.entries()) {
      if (diff.type !== 'diff') continue;
      edits.push({
        id: `${entry.id}/${index}`, entryId: entry.id, index, diff, status: entry.status, prompt,
        at: entry.updatedAt ?? entry.startedAt,
      });
    }
  }
  return edits;
}

/** Cheap enough to check while streaming. Build groups only for an open review. */
export function hasEdits(entries: readonly TranscriptEntry[]): boolean {
  return entries.some((entry) => entry.kind === 'tool' && entry.content.some(({ type }) => type === 'diff'));
}

export type ChangeLine = {
  kind: 'added' | 'removed' | 'context';
  before?: number;
  after?: number;
  text: string;
  noNewline: boolean;
};

export type ChangeRow = ChangeLine | { kind: 'gap'; from: number; count: number };

/** Bound both the diff work on the UI thread and the number of rows React has to lay out. */
export function changesOf({ oldText, newText }: Diff) {
  const original = oldText ?? '';
  const size = original.length + newText.length;
  if (size > 400_000) return;
  // A suspended tab can exhaust a wall-clock timeout on a one-line change.
  // Small comparisons are already bounded by both text length and line count.
  const limit = 128;
  const small = size <= 8192 && original.split('\n', limit).length + newText.split('\n', limit).length <= limit;
  const edits = small ? diffLines(original, newText) : diffLines(original, newText, { maxEditLength: 1500, timeout: 40 });
  if (!edits || edits.reduce((total, edit) => total + edit.count, 0) > 12_000) return;
  let before = 1;
  let after = 1;
  let added = 0;
  let removed = 0;
  const lines: ChangeLine[] = [];
  for (const edit of edits) {
    if (edit.added) added += edit.count;
    if (edit.removed) removed += edit.count;
    const rows = edit.value.split('\n');
    const terminated = rows.at(-1) === '';
    if (terminated) rows.pop();
    for (const [index, text] of rows.entries()) {
      lines.push({
        kind: edit.added ? 'added' : edit.removed ? 'removed' : 'context',
        before: edit.added ? undefined : before++,
        after: edit.removed ? undefined : after++,
        text: text.replace(/\r$/, ''),
        noNewline: !terminated && index === rows.length - 1,
      });
    }
  }
  return { lines, added, removed };
}

/** Three lines either side of an edit, merging overlapping hunks without renumbering. */
export function withContext(lines: readonly ChangeLine[], radius = 3, focus?: ChangeLine): ChangeRow[] {
  const rows: ChangeRow[] = [];
  let next = 0;
  for (let at = 0; at < lines.length; at++) {
    if (lines[at].kind === 'context' && lines[at] !== focus) continue;
    const start = Math.max(0, at - radius);
    if (start > next) rows.push({ kind: 'gap', from: next, count: start - next });
    next = Math.max(start, next);
    while (next < lines.length && next <= at + radius) rows.push(lines[next++]);
  }
  if (next < lines.length) rows.push({ kind: 'gap', from: next, count: lines.length - next });
  return rows;
}
