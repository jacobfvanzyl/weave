import { createContext } from 'react';
import type { ReviewCitation } from '@/chat/citation';
import type { Diff, ReviewSource } from '@/chat/transcript-types';

export type Side = 'before' | 'after' | 'file';
export type Lines = { side: Side; from: number; to: number };

export type Origin =
  | { kind: 'reported'; path: string; editId: string; repo?: string }
  | { kind: 'git'; path: string; repo: string; worktree: string; source: ReviewSource; base?: string; head?: string; revision: string }
  | { kind: 'file'; path: string; canonical: string; revision: string };

export type Annotation = Origin & Lines & { revision: string };

export const Annotations = createContext<{
  add(citation: ReviewCitation): void;
  jump(citation: ReviewCitation): void;
  current(citations: ReviewCitation[]): Promise<boolean>;
} | undefined>(undefined);

export const FileAnnotation = createContext<{
  origin: Extract<Origin, { kind: 'file' }>;
  add(citation: ReviewCitation): void;
} | undefined>(undefined);

const name = (text: unknown): text is string => typeof text === 'string' && text.length > 0 && text.length <= 8192;
const position = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function isAnnotation(value: unknown): value is Annotation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<Annotation>;
  if (!name(item.path) || !name(item.revision) || !position(item.from) || !position(item.to) || item.from > item.to) return false;
  if (item.kind === 'file') return item.side === 'file' && name(item.canonical);
  if (item.side !== 'before' && item.side !== 'after') return false;
  if (item.kind === 'reported') return name(item.editId) && (item.repo === undefined || name(item.repo));
  if (item.kind !== 'git' || !name(item.repo) || !name(item.worktree)) return false;
  const source = item.source;
  return (item.base === undefined || name(item.base)) && (item.head === undefined || name(item.head))
    && (source?.kind === 'working' || (source?.kind === 'branch' && name(source.name)) || (source?.kind === 'commit' && name(source.oid)));
}

export function lineLabel({ side, from, to }: Lines) {
  return (side === 'file' ? '' : side + ' ') + 'L' + from + (from === to ? '' : '–' + to);
}

export function rangeLabel(range: Lines & { path: string }) {
  return range.path.replace(/[\r\n\t]/g, ' ') + ' · ' + lineLabel(range);
}

function label(item: Annotation) {
  if (item.kind === 'reported') return 'Reported edit ' + item.editId;
  if (item.kind === 'file') return 'File';
  if (item.repo.startsWith('pando:')) return item.source.kind === 'commit' ? 'Working Tree revision ' + item.source.oid.slice(0, 12) : 'Working Tree since import';
  if (item.source.kind === 'commit') return 'Git commit ' + item.source.oid.slice(0, 12);
  const base = item.base?.slice(0, 12) || 'empty tree';
  return item.source.kind === 'working' ? 'Git working tree from ' + base
    : 'Git ' + item.source.name + ' (' + base + ') to ' + item.head?.slice(0, 12);
}

/** An edit id can survive a tool update. Bind a comment to its actual pair of texts. */
export async function reportedRevision(diff: Diff) {
  const pair = JSON.stringify([diff.path, diff.oldText ?? null, diff.newText]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}

export function annotationQuote(review: Annotation, text: string): ReviewCitation {
  const title = rangeLabel(review) + ' · ' + label(review) + ' · revision ' + review.revision.slice(0, 12);
  const fence = '~'.repeat(Math.max(3, ...Array.from(text.matchAll(/~+/g), (match) => match[0].length + 1)));
  return {
    id: crypto.randomUUID(), text, comment: '', review,
    markdown: [title, fence, text, fence].join('\n'),
  };
}
