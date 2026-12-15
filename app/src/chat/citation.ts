import { skippedText } from '@/markdown/selection';
import { quoteMessage } from './message-text';

export const CITATION_LIMIT = 8_000;

/** Stays with the local Thread draft. Only quoted Markdown and the person's words go
 * to the agent. The position is in rendered text, independent of syntax highlighting. */
export type Citation = {
  id: string;
  messageId: string;
  part: number;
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
    && typeof c.part === 'number' && Number.isSafeInteger(c.part) && c.part >= 0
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

/** Stable text across token spans, including clickable labels but never their controls. */
export function renderedText(part: Element) {
  const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
  const pieces: { node: Node; start: number; end: number }[] = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent || node.parentElement?.closest(skippedText)) continue;
    const start = text.length;
    text += node.textContent;
    pieces.push({ node, start, end: text.length });
  }
  return { text, pieces };
}

export function citeSelection(part: HTMLElement, range: Range, markdown: string): Citation | undefined {
  const entry = part.closest<HTMLElement>('[data-transcript-entry]');
  if (!entry?.dataset.transcriptEntry || !markdown.trim()) return;
  const { text, pieces } = renderedText(part);
  const from = pieces.find(({ node }) => range.intersectsNode(node));
  const to = pieces.findLast(({ node }) => range.intersectsNode(node));
  if (!from || !to) return;
  const offset = from.start + (from.node === range.startContainer ? range.startOffset : 0);
  const end = to.node === range.endContainer ? to.start + range.endOffset : to.end;
  const selected = text.slice(offset, end);
  if (!selected.trim() || selected.length > CITATION_LIMIT) return;
  return {
    id: crypto.randomUUID(),
    messageId: entry.dataset.transcriptEntry,
    part: [...entry.querySelectorAll('[data-slot="bubble"] [data-slot="message-response"]')].indexOf(part),
    offset, text: selected, markdown, comment: '',
  };
}
