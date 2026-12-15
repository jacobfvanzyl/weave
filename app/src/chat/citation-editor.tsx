import { useLayoutEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Cancel01Icon, Edit02Icon, QuoteUpIcon } from '@hugeicons/core-free-icons';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { CITATION_LIMIT, type Citation } from './citation';
import { rangeLabel } from '@/review/annotation';
import { RangeLocation } from '@/review/range-location';

export function CitationEditor({ citation, editing, change, edit, done, remove, jump }: {
  citation: Citation;
  editing: boolean;
  change(comment: string): void;
  edit(): void;
  done(): void;
  remove(): void;
  jump(unavailable: () => void): void;
}) {
  const [missing, setMissing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (editing) field.current?.focus();
  }, [editing]);
  return (
    <li className="flex min-w-0 flex-col rounded-xl border border-border/70 bg-muted/45 px-2.5 py-1">
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <button type="button" aria-label="Jump to source" title={citation.text}
          aria-description={citation.review ? rangeLabel(citation.review) : citation.text}
          className="@container flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded text-start hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-10"
          onClick={() => {
            setMissing(false);
            jump(() => setMissing(true));
          }}>
          <HugeiconsIcon aria-hidden icon={QuoteUpIcon} className="size-3.5 shrink-0 text-primary" strokeWidth={1.8} />
          <span className="flex min-w-0 flex-1 flex-col @md:flex-row @md:items-baseline @md:gap-2">
            {citation.review && <span className="min-w-0 @md:max-w-[65%] @md:shrink-0"><RangeLocation range={citation.review} /></span>}
            <span className="truncate" dir="auto">{citation.text || 'Blank line'}</span>
          </span>
        </button>
        {editing ? (
          <Button variant="ghost" size="sm" type="button" className="text-primary pointer-coarse:h-10" onClick={done}>Done</Button>
        ) : (
          <Button type="button" aria-label="Edit comment" title="Edit comment" variant="ghost" size="icon"
            className="pointer-coarse:size-10" onClick={edit}>
            <HugeiconsIcon icon={Edit02Icon} strokeWidth={1.75} />
          </Button>
        )}
        <Button type="button" aria-label="Remove citation" title="Remove citation" variant="ghost" size="icon"
          className="pointer-coarse:size-10" onClick={() => citation.comment.trim() ? setConfirming(true) : remove()}>
          <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.75} />
        </Button>
      </div>
      {missing && <span role="status" className="text-xs text-muted-foreground">The cited passage is no longer available.</span>}
      {confirming && (
        <AlertDialog open onOpenChange={setConfirming}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Discard this comment?</AlertDialogTitle>
              <AlertDialogDescription>This removes the passage and your comment from this draft.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep comment</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={remove}>Discard comment</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {editing ? (
        <Textarea ref={field} rows={1} aria-label="Citation comment" placeholder="Add a comment…" dir="auto"
          variant="frameless" maxLength={CITATION_LIMIT}
          className="max-h-32 min-h-8 resize-none px-0 py-1 text-sm/relaxed md:text-sm/relaxed"
          value={citation.comment} onChange={(event) => change(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey)) {
              event.preventDefault();
              event.stopPropagation();
              done();
            }
          }} />
      ) : citation.comment && (
        <button type="button" className="mb-1 line-clamp-2 text-start text-sm/relaxed whitespace-pre-wrap wrap-anywhere"
          dir="auto" onClick={edit}>{citation.comment}</button>
      )}
    </li>
  );
}
