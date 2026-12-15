import { useContext, useState } from 'react';
import { CITATION_LIMIT, type ReviewCitation } from '@/chat/citation';
import { Button } from '@/components/ui/button';
import type { Diff } from '@/chat/transcript-types';
import { cn } from '@/lib/utils';
import { annotationQuote, Annotations, reportedRevision, type Lines, type Origin, type Side } from './annotation';
import { RangeLocation } from './range-location';

export function containsLine(range: Lines | undefined, side: Side, number?: number) {
  return !!(range && range.side === side && number && range.from <= number && number <= range.to);
}

/** Pick the first and last gutter numbers. Slice the real source, including any folded lines. */
export function useLineSelection(origin: Origin | undefined, diff: Diff, onAdd?: (citation: ReviewCitation) => void) {
  const review = useContext(Annotations);
  const cite = onAdd ?? review?.add;
  const [anchor, setAnchor] = useState<{ side: Side; start: number; end: number }>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const range: Lines | undefined = anchor && { side: anchor.side, from: Math.min(anchor.start, anchor.end), to: Math.max(anchor.start, anchor.end) };
  const number = (side: Side, line?: number, className?: string) => {
    const base = cn('text-right text-muted-foreground select-none', className);
    if (!origin || !line || !cite) return <span aria-hidden="true" className={base}>{line}</span>;
    return (
      <button type="button" aria-label={'Select ' + side + ' line ' + line}
        aria-pressed={containsLine(range, side, line)} disabled={pending}
        className={cn(base, 'rounded-sm hover:bg-primary/15 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-primary aria-pressed:text-primary-foreground pointer-coarse:min-h-8')}
        onClick={() => {
          setError('');
          setAnchor((prev) => prev?.side === side ? { ...prev, end: line } : { side, start: line, end: line });
        }}>{line}</button>
    );
  };
  const add = async () => {
    if (!range || !origin || !cite || pending) return;
    const original = range.side === 'before' ? diff.oldText : diff.newText;
    if (original == null) return;
    const text = original.split(/\r\n?|\n/).slice(range.from - 1, range.to).join('\n');
    if (text.length > CITATION_LIMIT) {
      setError('Select a shorter range. Quotes can include up to 8,000 characters.');
      return;
    }
    setPending(true);
    try {
      const revision = origin.kind === 'reported' ? await reportedRevision(diff) : origin.revision;
      cite(annotationQuote({ ...origin, ...range, revision }, text));
      setAnchor(undefined);
    } catch { setError('Couldn’t add this quote. Select the lines again.'); }
    finally { setPending(false); }
  };
  const bar = range && origin && cite && (
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-t bg-card px-2 py-1 text-xs">
      <span role="status" className="mr-auto min-w-0"><RangeLocation range={{ path: origin.path, ...range }} /></span>
      <Button variant="ghost" type="button" size="sm" disabled={pending} onClick={() => { setAnchor(undefined); setError(''); }}>Cancel</Button>
      <Button size="sm" type="button" disabled={pending} onClick={() => void add()}>Add comment</Button>
      {error && <p role="alert" className="w-full p-1 text-destructive">{error}</p>}
    </div>
  );
  return { number, range, bar };
}
