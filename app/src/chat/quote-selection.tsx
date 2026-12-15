import { useEffect, useRef, useState, type RefObject } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { BubbleChatIcon, QuoteUpIcon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { CopyIcon, useCopy } from '@/markdown/copy';
import { selectionMarkdown } from '@/markdown/selection';
import { CITATION_LIMIT, citeSelection, type Citation } from './citation';
import { quoteMessage } from './message-text';

/** Only selection inside one rendered message can become a draft. This excludes thoughts, tools,
 * attachments and text selected across two panes. Never modify Streamdown's syntax spans. */
function passage(view: HTMLElement) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const element = node instanceof Element ? node : node.parentElement;
  const part = element?.closest<HTMLElement>('[data-transcript-entry] [data-slot="bubble"] [data-slot="message-response"]');
  if (!part || !view.contains(part) || element?.closest('[data-reply-action]')) return;
  const text = selection.toString();
  if (!text.trim()) return;
  const bounds = range.getBoundingClientRect();
  const frame = view.getBoundingClientRect();
  if (bounds.bottom < frame.top || bounds.top > frame.bottom) return;
  return {
    part,
    range: range.cloneRange(),
    tooLong: text.length > CITATION_LIMIT,
    left: Math.max(125, Math.min(frame.width - 125, (bounds.left + bounds.right) / 2 - frame.left)),
    top: Math.min(frame.height - 42, bounds.top - frame.top > 46 ? bounds.top - frame.top - 42 : bounds.bottom - frame.top + 6),
  };
}

/** The toolbar belongs to the selected pane. Pin it below the selection handles on touch. */
export function QuoteSelection({ viewport, insertText, onCite }: {
  viewport: RefObject<HTMLDivElement | null>;
  insertText?(text: string): void;
  onCite?(citation: Citation): void;
}) {
  const [selected, setSelected] = useState<ReturnType<typeof passage>>();
  const bar = useRef<HTMLDivElement>(null);
  const { copy, result, reset } = useCopy();
  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    const sync = () => {
      if (!bar.current?.contains(document.activeElement)) setSelected(passage(view));
    };
    const changed = () => {
      const next = passage(view);
      if (!next && bar.current?.contains(document.activeElement)) return;
      reset();
      setSelected(next);
    };
    const keyDown = (event: KeyboardEvent) => {
      const toolbar = bar.current;
      if (!toolbar || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Escape') {
        document.getSelection()?.removeAllRanges();
        setSelected(undefined);
      } else if (event.key === 'Tab' && !event.shiftKey && !toolbar.contains(document.activeElement)
        && passage(view)) {
        event.preventDefault();
        toolbar.querySelector('button')?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('selectionchange', changed);
    document.addEventListener('keydown', keyDown);
    view.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    return () => {
      document.removeEventListener('selectionchange', changed);
      document.removeEventListener('keydown', keyDown);
      view.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
    };
  }, [viewport, reset]);
  if (!selected) return null;
  const markdown = () => selectionMarkdown(selected.part, selected.range);
  return (
    <div ref={bar} role="group" aria-label="Selection actions"
      className="absolute z-10 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-0.5 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md pointer-coarse:right-3 pointer-coarse:bottom-3 pointer-coarse:translate-x-0"
      style={window.matchMedia('(pointer: coarse)').matches ? undefined : { left: selected.left, top: selected.top }}
      // Preserve the selection during mouse focus. Canceling a touch pointerdown
      // also suppresses the subsequent click in WebKit.
      onMouseDown={(event) => event.preventDefault()}>
      <Button type="button" variant="ghost" aria-label="Copy selection as Markdown" className="pointer-coarse:h-10"
        onClick={() => void copy(markdown())}>
        <CopyIcon result={result} />
        <span aria-live="polite">{result?.label ?? 'Copy'}</span>
      </Button>
      {insertText && (
        <Button type="button" variant="ghost" aria-label="Quote selection" className="pointer-coarse:h-10"
          onClick={() => {
            const text = markdown();
            document.getSelection()?.removeAllRanges();
            insertText(quoteMessage(text));
            setSelected(undefined);
          }}>
          <HugeiconsIcon icon={QuoteUpIcon} strokeWidth={1.75} />
          Quote
        </Button>
      )}
      {onCite && (
        <Button type="button" variant="ghost" className="pointer-coarse:h-10" disabled={selected.tooLong}
          aria-label={selected.tooLong ? 'Selection is too long to cite' : 'Comment on selection'}
          title={selected.tooLong ? 'Select up to 8,000 characters to comment' : 'Comment on selection'}
          onClick={() => {
            const citation = citeSelection(selected.part, selected.range, markdown());
            if (!citation) return;
            document.getSelection()?.removeAllRanges();
            setSelected(undefined);
            onCite(citation);
          }}>
          <HugeiconsIcon icon={BubbleChatIcon} strokeWidth={1.75} />
          Comment
        </Button>
      )}
    </div>
  );
}
