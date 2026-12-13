import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useBlockCommand } from '@/app/block-commands';
import { FindBar } from '@/components/find-bar';
import { useMessageScroller } from '@/components/ui/message-scroller';
import { FIND_LIMIT, findPattern } from '@/lib/find';
import type { TranscriptMessage } from './acp-transcript';
import { messageText } from './message-text';
import type { TimelineRow } from './timeline';
import './thread-find.css';

type Hit = {
  /** A scroller row, possibly a fold that needs to open to reveal this message. */
  rowId: string;
  messageId: string;
  text: string;
  offset: number;
  match: string;
  occurrence: number;
  occurrences: number;
};

/** Search the source Markdown, even in a closed work log. Count every match but retain only the
 * current one: typing the first letter in a long thread can already match thousands of times. */
export function findMessages(rows: readonly TimelineRow[], query: string, index = 0): {
  count: number; position: number; current?: Hit;
} {
  if (!query || query.length > FIND_LIMIT) return { count: 0, position: -1 };
  let count = 0;
  let current: Hit | undefined;
  const pattern = findPattern(query);
  const search = (rowId: string, message: TranscriptMessage) => {
    const text = messageText(message);
    const first = count;
    let selected: RegExpExecArray | undefined;
    for (const found of text.matchAll(pattern)) {
      if (count <= index) selected = found;
      count += 1;
    }
    if (selected) {
      current = {
        rowId, messageId: message.id, text, offset: selected.index, match: selected[0],
        occurrence: Math.min(index, count - 1) - first, occurrences: count - first,
      };
    }
  };
  for (const row of rows) {
    if (row.kind === 'message') search(row.id, row.entry);
    if (row.kind === 'work-log') {
      for (const step of row.steps) if (step.kind === 'commentary') search(row.id, step.entry);
    }
  }
  return { count, position: Math.min(index, count - 1), current };
}

/**
 * Streamdown owns its DOM, which also changes under syntax highlighting. Paint a native text
 * range without splitting React's text nodes or changing the markup, links or selection.
 */
function renderedRange(message: HTMLElement, match: string, occurrence: number, occurrences: number): Range | undefined {
  const pattern = findPattern(match);
  let visible = 0;
  let range: Range | undefined;
  for (const part of message.querySelectorAll('[data-slot="bubble"] [data-slot="message-response"]')) {
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    const pieces: { node: Node; start: number; end: number }[] = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest('button, [hidden], [aria-hidden="true"], .sr-only')) continue;
      const start = text.length;
      text += node.textContent;
      if (text.length > start) pieces.push({ node, start, end: text.length });
    }
    for (const found of text.matchAll(pattern)) {
      if (visible++ !== occurrence) continue;
      const end = found.index + found[0].length;
      const from = pieces.find((piece) => piece.end > found.index);
      const to = pieces.find((piece) => piece.end >= end);
      if (!from || !to) return;
      range = document.createRange();
      range.setStart(from.node, found.index - from.start);
      range.setEnd(to.node, end - to.start);
    }
  }
  // E.g. a URL and its label may both match. Show the exact Markdown excerpt instead of
  // painting the wrong visible occurrence after a hidden one.
  if (visible === occurrences) return range;
}

/** The highlight registry is document-wide. Each pane removes only its own range. */
function paint(range: Range) {
  const key = 'weave-find';
  const highlight = CSS.highlights.get(key) ?? new Highlight();
  highlight.add(range);
  CSS.highlights.set(key, highlight);
  return () => {
    highlight.delete(range);
    if (!highlight.size) CSS.highlights.delete(key);
  };
}

/** Jump once per navigation, never on every event while the agent is working. */
export function FindTarget({ hit, viewport }: { hit: Hit; viewport: RefObject<HTMLDivElement | null> }) {
  const { rowId, messageId, match, occurrence } = hit;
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
      const range = renderedRange(message, match, occurrence, occurrences.current);
      if (!range?.getClientRects().length) {
        message.dataset.findCurrent = 'source';
        return;
      }
      message.dataset.findCurrent = 'text';
      clear = paint(range);
      return range;
    };
    const supported = globalThis.CSS?.highlights && typeof Highlight !== 'undefined';
    const range = supported ? highlight() : undefined;
    const inner = range?.startContainer.parentElement?.closest<HTMLElement>('[data-streamdown="code-block-body"], [data-streamdown="table-wrapper"]');
    if (range && inner) {
      const rect = range.getBoundingClientRect();
      const box = inner.getBoundingClientRect();
      if (rect.left < box.left || rect.right > box.right) inner.scrollLeft += rect.left - box.left - 16;
      if (rect.top < box.top || rect.bottom > box.bottom) inner.scrollTop += rect.top - box.top - box.height / 2;
    }
    const bounds = range?.getBoundingClientRect() ?? message.getBoundingClientRect();
    const frame = view.getBoundingClientRect();
    if (bounds.top < frame.top || bounds.bottom > frame.bottom) {
      view.scrollTop += bounds.top - frame.top - Math.max(0, (frame.height - bounds.height) / 2);
    }
    const observer = supported ? new MutationObserver(highlight) : undefined;
    observer?.observe(message, { characterData: true, childList: true, subtree: true });
    return () => {
      observer?.disconnect();
      clear?.();
      delete message.dataset.findCurrent;
    };
  }, [rowId, messageId, match, occurrence, scrollToMessage, viewport]);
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
  const [index, setIndex] = useState(0);
  const needle = query?.trim() ?? '';
  const { count, position, current } = useMemo(() => findMessages(rows, needle, index), [rows, needle, index]);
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
    const target = previous.current?.isConnected && previous.current !== document.body ? previous.current : viewport.current;
    target?.focus({ preventScroll: true });
  };
  const step = (direction: number) => {
    if (count) setIndex((position + direction + count) % count);
  };
  const bar = query !== undefined && (
    <FindBar
      label="Find in thread"
      description="Search message Markdown, including folded replies."
      placeholder="Find in messages"
      className="mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 sm:px-5"
      input={input}
      query={query}
      onQueryChange={(next) => { setQuery(next); setIndex(0); }}
      count={count}
      position={position}
      step={step}
      close={close}
    >
      {!needle && <p aria-hidden="true" className="px-1.5 pt-1 pb-0.5 text-xs text-muted-foreground">Includes replies in folded work logs.</p>}
      {current && <Excerpt hit={current} />}
    </FindBar>
  );
  return { viewport, current, bar, close };
}
