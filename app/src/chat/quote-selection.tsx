import { useEffect, useState, type RefObject } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { QuoteUpIcon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { quoteMessage } from './message-text';

/** Only selection inside one rendered message can become a draft. This excludes thoughts, tools,
 * attachments and text selected across two panes. Never modify Streamdown's syntax spans. */
function passage(view: HTMLElement) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const element = node instanceof Element ? node : node.parentElement;
  if (!element || !view.contains(element) ||
    !element.closest('[data-transcript-entry] [data-slot="bubble"] [data-slot="message-response"]')) return;
  const text = selection.toString();
  if (!text.trim()) return;
  const bounds = range.getBoundingClientRect();
  const frame = view.getBoundingClientRect();
  if (bounds.bottom < frame.top || bounds.top > frame.bottom) return;
  // Keep a code selection's indentation, empty lines and literal backticks intact in the quote.
  const code = element.closest('pre');
  const fence = code && '`'.repeat((text.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), 3));
  return {
    text: fence ? fence + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence : text,
    left: Math.max(40, Math.min(frame.width - 40, (bounds.left + bounds.right) / 2 - frame.left)),
    top: Math.min(frame.height - 36, bounds.top - frame.top > 40 ? bounds.top - frame.top - 36 : bounds.bottom - frame.top + 6),
  };
}

/** One floating action per writable viewport. On touch, leave the native selection handles clear. */
export function QuoteSelection({ viewport, insertText }: {
  viewport: RefObject<HTMLDivElement | null>;
  insertText(text: string): void;
}) {
  const [selected, setSelected] = useState<ReturnType<typeof passage>>();
  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    const sync = () => setSelected(passage(view));
    document.addEventListener('selectionchange', sync);
    view.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    return () => {
      document.removeEventListener('selectionchange', sync);
      view.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
    };
  }, [viewport]);
  if (!selected) return null;
  return (
    <Button
      type="button"
      variant="secondary"
      aria-label="Quote selection"
      className="absolute z-10 -translate-x-1/2 rounded-lg border-border shadow-md pointer-coarse:right-3 pointer-coarse:bottom-3 pointer-coarse:h-9 pointer-coarse:translate-x-0"
      style={window.matchMedia('(pointer: coarse)').matches ? undefined : { left: selected.left, top: selected.top }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        document.getSelection()?.removeAllRanges();
        insertText(quoteMessage(selected.text));
        setSelected(undefined);
      }}
    >
      <HugeiconsIcon icon={QuoteUpIcon} strokeWidth={1.75} />
      Quote
    </Button>
  );
}
