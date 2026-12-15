import { panelPath, primaryResponses } from '@/markdown/reply-panel';
import { renderedText } from './message-range';
import { quoteMessage } from './message-text';

export const CITATION_LIMIT = 8_000;

/** Stays with the local Thread draft. Only quoted Markdown and the person's words go
 * to the agent. The position is in rendered text, independent of syntax highlighting. */
export type Citation = {
  id: string;
  messageId: string;
  chunk: number;
  part: number;
  panels?: number[];
  offset: number;
  text: string;
  markdown: string;
  comment: string;
};

export function isCitation(value: unknown): value is Citation {
  if (!value || typeof value !== 'object') return false;
  const c = value as Partial<Citation>;
  return typeof c.id === 'string' && typeof c.messageId === 'string'
    && typeof c.offset === 'number' && Number.isSafeInteger(c.offset) && c.offset >= 0
    && typeof c.chunk === 'number' && Number.isSafeInteger(c.chunk) && c.chunk >= 0
    && typeof c.part === 'number' && Number.isSafeInteger(c.part) && c.part >= 0
    && (c.panels === undefined || (Array.isArray(c.panels) && c.panels.every((i) => Number.isSafeInteger(i) && i >= 0)))
    && typeof c.text === 'string' && c.text.length > 0 && c.text.length <= CITATION_LIMIT
    && typeof c.markdown === 'string' && typeof c.comment === 'string' && c.comment.length <= CITATION_LIMIT;
}

export function draftPrompt(draft: { text: string; citations?: Citation[] }) {
  if (!draft.citations?.length) return draft.text;
  return [
    ...draft.citations.map(({ markdown, comment }) => (quoteMessage(markdown) + comment).trimEnd()),
    draft.text,
  ].filter(Boolean).join('\n\n');
}

export function citeSelection(part: HTMLElement, range: Range, markdown: string): Citation | undefined {
  const bubble = part.closest<HTMLElement>('[data-source-message]');
  if (!bubble?.dataset.sourceMessage || !markdown.trim()) return;
  const parts = primaryResponses(bubble);
  const index = parts.findIndex((item) => item.contains(part));
  if (index < 0) return;
  const { root, indices } = panelPath(parts[index], range);
  const { text, pieces } = renderedText(root);
  const inside = pieces.filter(({ node }) => range.intersectsNode(node));
  const from = inside[0];
  const to = inside.at(-1);
  if (!from || !to) return;
  const offset = from.start + (from.node === range.startContainer ? range.startOffset : 0);
  const end = to.node === range.endContainer ? to.start + range.endOffset : to.end;
  const selected = text.slice(offset, end);
  if (!selected.trim() || selected.length > CITATION_LIMIT) return;
  return {
    id: crypto.randomUUID(),
    messageId: bubble.dataset.sourceMessage,
    chunk: Number(bubble.dataset.sourceChunk),
    part: index, panels: indices.length ? indices : undefined,
    offset, text: selected, markdown, comment: '',
  };
}
