import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useBlockCommand } from '@/app/block-commands';
import { FindBar } from '@/components/find-bar';
import { useMessageScroller } from '@/components/ui/message-scroller';
import { FIND_LIMIT } from '@/lib/find';
import type { TranscriptMessage } from './acp-transcript';
import { paint, rangeAt, renderedText, responseParts, revealRange } from './message-range';
import { phrasePattern, sourceMatches } from './find-source';
import { messageText } from './message-text';
import type { TimelineRow, TimelineVisual } from './timeline';
import './thread-find.css';

type Hit = {
  /** A scroller row, possibly a fold that needs to open to reveal this message. */
  rowId: string;
  messageId: string;
  text: string;
  offset: number;
  match: string;
  query: string;
  occurrence: number;
  occurrences: number;
};
type Anchor = Pick<Hit, 'messageId' | 'offset'>;

/** Search the source Markdown, even in a closed work log. Count every match but retain only the
 * current one: typing the first letter in a long thread can already match thousands of times. */
export function findMessages(rows: readonly TimelineRow[], query: string, index: number | Anchor = 0): {
  count: number; position: number; current?: Hit;
} {
  if (!query || query.length > FIND_LIMIT) return { count: 0, position: -1 };
  let count = 0;
  let position = -1;
  let current: Hit | undefined;
  const pattern = phrasePattern(query);
  const search = (rowId: string, message: TranscriptMessage | TimelineVisual) => {
    const text = message.kind === 'visual'
      ? message.revisions.at(-1)!.title + (message.repeatedByReply ? '' : '\n' + message.revisions.at(-1)!.text)
      : messageText(message);
    const first = count;
    let selected: { from: number; to: number } | undefined;
    for (const found of sourceMatches(message, text, pattern, query)) {
      if (typeof index === 'number' ? count <= index : message.id === index.messageId && found.from === index.offset) {
        selected = found;
        position = count;
      }
      count += 1;
    }
    if (selected) {
      current = {
        rowId, messageId: message.id, text, offset: selected.from, match: text.slice(selected.from, selected.to), query,
        occurrence: position - first, occurrences: count - first,
      };
    }
  };
  for (const row of rows) {
    if (row.kind === 'message' || row.kind === 'visual') search(row.id, row.entry);
    if (row.kind === 'work-log') {
      for (const step of row.steps) if (step.kind === 'commentary') search(row.id, step.entry);
    }
  }
  return { count, position, current };
}

/**
 * Streamdown owns its DOM, which also changes under syntax highlighting. Paint a native text
 * range without splitting React's text nodes or changing the markup, links or selection.
 */
function renderedRange(message: HTMLElement, match: string, occurrence: number, occurrences: number): Range | undefined {
  const pattern = phrasePattern(match);
  let visible = 0;
  let range: Range | undefined;
  for (const part of responseParts(message)) {
    const { text, pieces } = renderedText(part);
    for (const found of text.matchAll(pattern)) {
      if (visible++ !== occurrence) continue;
      range = rangeAt(pieces, found.index, found.index + found[0].length);
    }
  }
  // E.g. a URL and its label may both match. Show the exact Markdown excerpt instead of
  // painting the wrong visible occurrence after a hidden one.
  if (visible === occurrences) return range;
}

/** Jump once per navigation, never on every event while the agent is working. */
export function FindTarget({ hit, viewport }: { hit: Hit; viewport: RefObject<HTMLDivElement | null> }) {
  const { rowId, messageId, query, occurrence } = hit;
  const occurrences = useRef(hit.occurrences);
  occurrences.current = hit.occurrences;
  const { scrollToMessage } = useMessageScroller();
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    scrollToMessage(rowId, { align: 'center', behavior: 'auto' });
    const message = [...view.querySelectorAll<HTMLElement>('[data-transcript-entry]')]
      .find((entry) => entry.dataset.transcriptEntry === messageId);
    if (!message) return;

    // Also mark the message itself for a match in Markdown syntax, such as a link's destination,
    // which may have no corresponding text on screen. The toolbar shows the source excerpt.
    message.dataset.findCurrent = 'source';
    let clear: (() => void) | undefined;
    const highlight = () => {
      clear?.();
      const range = renderedRange(message, query, occurrence, occurrences.current);
      if (!range?.getClientRects().length) {
        message.dataset.findCurrent = 'source';
        return;
      }
      message.dataset.findCurrent = 'text';
      clear = paint(range, 'weave-find');
      return range;
    };
    const supported = globalThis.CSS?.highlights && typeof Highlight !== 'undefined';
    const range = supported ? highlight() : undefined;
    revealRange(view, message, range);
    const observer = supported ? new MutationObserver(highlight) : undefined;
    observer?.observe(message, { characterData: true, childList: true, subtree: true });
    return () => {
      observer?.disconnect();
      clear?.();
      delete message.dataset.findCurrent;
    };
  }, [rowId, messageId, query, occurrence, scrollToMessage, viewport]);
  return null;
}

function Excerpt({ hit }: { hit: Hit }) {
  const { text, offset, match } = hit;
  const end = offset + match.length;
  return (
    <div data-find-excerpt={hit.rowId === hit.messageId ? 'message' : 'work-log'} className="flex min-w-0 items-baseline gap-0.5 px-1 pt-1 pb-0.5 text-xs text-muted-foreground">
      {hit.rowId !== hit.messageId && <span className="mr-1.5 shrink-0 font-medium text-primary">In work log</span>}
      <span className="min-w-0 truncate">
        {offset > 18 && '…'}{text.slice(Math.max(0, offset - 18), offset)}<mark className="rounded-sm bg-warning text-background">{match}</mark>{text.slice(end, end + 80)}{end + 80 < text.length && '…'}
      </span>
    </div>
  );
}

/** A search belongs to this pane, including a closed work log it temporarily reveals. */
export function useThreadFind(rows: readonly TimelineRow[], focused: boolean, findRequest?: number, loading?: boolean) {
  const viewport = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const lastRequest = useRef(findRequest);
  const [query, setQuery] = useState<string>();
  const [index, setIndex] = useState<number | Anchor>(0);
  const [announcement, announce] = useState('');
  const needle = query?.trim() ?? '';
  const { count, position, current } = useMemo(() => findMessages(rows, needle, index), [rows, needle, index]);
  // Convert a requested ordinal to a source position once. Streaming can insert an
  // earlier result without moving the selection or repeatedly speaking the count.
  const lost = typeof index !== 'number' && !current;
  useLayoutEffect(() => {
    if (typeof index !== 'number') return;
    if (current) setIndex({ messageId: current.messageId, offset: current.offset });
    announce(!needle ? '' : current ? `Match ${position + 1} of ${count}` : 'No matching messages');
  }, [index, needle, current, position, count]);
  const open = () => {
    if (input.current) {
      input.current.focus({ preventScroll: true });
      input.current.select();
    } else {
      previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery('');
      setIndex(0);
    }
  };
  useBlockCommand('thread.find', open, focused, !loading);
  useEffect(() => {
    if (findRequest !== undefined && findRequest !== lastRequest.current) open();
    lastRequest.current = findRequest;
  }, [findRequest]);

  const close = () => {
    setQuery(undefined);
    setIndex(0);
    const target = previous.current?.isConnected && previous.current !== document.body ? previous.current : viewport.current;
    target?.focus({ preventScroll: true });
  };
  const step = (direction: number) => {
    if (count) setIndex(lost ? (direction > 0 ? 0 : count - 1) : (position + direction + count) % count);
  };
  const bar = query !== undefined && (
    <FindBar
      label="Find in thread"
      description="Search message text and Markdown, including folded replies."
      placeholder="Find in messages"
      className="mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 sm:px-5"
      input={input}
      query={query}
      onQueryChange={(next) => { setQuery(next); setIndex(0); }}
      count={count}
      announcement={lost ? 'Match lost.' : announcement}
      position={position}
      step={step}
      close={close}
    >
      {!needle && <p aria-hidden="true" className="px-1.5 pt-1 pb-0.5 text-xs text-muted-foreground">Includes replies in folded work logs.</p>}
      {current && <Excerpt hit={current} />}
      {lost && <p className="px-1.5 pt-1 pb-0.5 text-xs text-muted-foreground">The selected match is no longer available.{count > 0 && ' Choose the next or previous match.'}</p>}
    </FindBar>
  );
  return { viewport, current, bar, close };
}
