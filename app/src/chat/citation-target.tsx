import { openPanel, panelsIn, primaryResponses } from '@/markdown/reply-panel';
import { useLayoutEffect, useState, type RefObject } from 'react';
import { useMessageScroller } from '@/components/ui/message-scroller';
import type { MessageCitation as Citation } from './citation';
import type { TimelineMessage, TimelineRow } from './timeline';
import { paint, rangeAt, renderedText, revealRange } from './message-range';

export type CitationJump = {
  threadId: string;
  rowId: string;
  citation: Citation;
  unavailable(): void;
};

export function citationRow(rows: TimelineRow[], citation: Citation) {
  const contains = (message: TimelineMessage) => {
    if ((message.source?.messageId ?? message.id) !== citation.messageId) return false;
    const index = citation.chunk - (message.source?.firstChunk ?? 0);
    return message.chunks[index]?.kind === 'message';
  };
  return rows.find((row) => row.kind === 'message' ? contains(row.entry)
    : row.kind === 'work-log' && row.steps.some((step) => step.kind === 'commentary' && contains(step.entry)));
}

/** A replay can have new syntax spans. Only relocate a shifted excerpt if there's one
 * unambiguous match in the same reply part. Never search the rest of the Thread. */
function locate(part: HTMLElement, citation: Citation) {
  const { text, pieces } = renderedText(part);
  let start = citation.offset;
  if (!text.startsWith(citation.text, start)) {
    start = text.indexOf(citation.text);
    if (start < 0 || start !== text.lastIndexOf(citation.text)) return;
  }
  return rangeAt(pieces, start, start + citation.text.length);
}

/** Jump on request only. Repaint tokenized text during streaming without taking the
 * scroll position back from the reader. Without CSS Highlights the article is outlined. */
export function CitationTarget({ jump, viewport }: { jump: CitationJump; viewport: RefObject<HTMLDivElement | null> }) {
  const { scrollToMessage } = useMessageScroller();
  const [opening, setOpening] = useState<{ jump: CitationJump; panel: HTMLElement }>();
  useLayoutEffect(() => {
    const view = viewport.current;
    const { citation } = jump;
    const bubble = view && [...view.querySelectorAll<HTMLElement>('[data-source-message]')]
      .find(({ dataset }) => dataset.sourceMessage === citation.messageId && Number(dataset.sourceChunk) === citation.chunk);
    const message = bubble?.closest<HTMLElement>('[data-transcript-entry]');
    let part = bubble && primaryResponses(bubble)[citation.part];
    for (const index of citation.panels ?? []) {
      if (!part) break;
      part = panelsIn(part)[index];
      if (part && !openPanel(part)) {
        if (opening?.jump === jump && opening.panel === part) jump.unavailable();
        else setOpening({ jump, panel: part });
        return;
      }
    }
    const root = part;
    const initial = root && locate(root, citation);
    if (!view || !root || !message || !initial) {
      jump.unavailable();
      return;
    }
    scrollToMessage(jump.rowId, { align: 'center', behavior: 'auto' });
    message.focus({ preventScroll: true });
    revealRange(view, message, initial);
    let clear: (() => void) | undefined;
    const highlight = (range?: Range) => {
      clear?.();
      message.dataset.citationCurrent = 'source';
      if (globalThis.CSS?.highlights && typeof Highlight !== 'undefined' && range?.getClientRects().length) {
        message.dataset.citationCurrent = 'text';
        clear = paint(range, 'weave-citation');
      }
    };
    highlight(initial);
    const observer = new MutationObserver(() => highlight(locate(root, citation)));
    observer.observe(message, { characterData: true, childList: true, subtree: true });
    return () => {
      observer.disconnect();
      clear?.();
      delete message.dataset.citationCurrent;
    };
  }, [jump, opening, scrollToMessage, viewport]);
  return null;
}
