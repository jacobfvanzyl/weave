import { useEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowRight01Icon, ArrowTurnBackwardIcon, Copy01Icon, FileEditIcon, TextWrapIcon, Tick02Icon } from '@hugeicons/core-free-icons';
import { platform } from '@/app/platform';
import { PathLabel } from '@/components/path-label';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import type { Diff, ToolCallStatus } from '@/host/protocol';
import { cn } from '@/lib/utils';
import { changesOf, type ReportedEdit, withContext } from './changes';

const statusLabel: Record<ToolCallStatus, string> = {
  completed: 'Completed', pending: 'Pending', in_progress: 'In progress', failed: 'Failed',
};

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function CopyPath({ path }: { path: string }) {
  const [status, setStatus] = useState<string>();
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    try {
      await platform().writeClipboard(path);
      setStatus('Path copied');
    } catch {
      setStatus('Couldn’t copy the path');
    }
  };
  return (
    <Button variant='ghost' size='sm' aria-label='Copy path' title='Copy path' className='text-muted-foreground' onClick={() => void copy()}>
      <HugeiconsIcon icon={status === 'Path copied' ? Tick02Icon : Copy01Icon} strokeWidth={1.75} />
      <span role='status'>{status}</span>
    </Button>
  );
}

/** The same numbered line view in a tool call and in the thread's Changes sheet. */
export function EditView({ diff, review, reveal, onShow }: {
  diff: Diff;
  review?: ReportedEdit;
  reveal?: ReportedEdit;
  onShow?(): void;
}) {
  const target = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [limit, setLimit] = useState(300);
  const [wrap, setWrap] = useState(true);
  const changes = useMemo(() => changesOf(diff), [diff.oldText, diff.newText]);
  const rows = useMemo(() => {
    if (!changes) return [];
    return withContext(changes.lines).flatMap((row) => row.kind === 'gap' && expanded.has(row.from)
      ? changes.lines.slice(row.from, row.from + row.count)
      : [row]);
  }, [changes, expanded]);
  const unchanged = changes && !changes.added && !changes.removed;

  useEffect(() => {
    if (!reveal) return;
    // The fold, the tool and its detail have all mounted. Wait for the sheet to release focus.
    const frame = requestAnimationFrame(() => {
      target.current?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      target.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  return (
    <section ref={target} tabIndex={-1} data-slot='reported-edit' className='@container/edit flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border bg-input-background outline-none focus:ring-2 focus:ring-primary/70'
      aria-label={`Edit to ${diff.path}`}>
      <header className='flex shrink-0 items-center gap-2 border-b bg-muted/35 px-2 py-1.5 text-xs'>
        <HugeiconsIcon icon={FileEditIcon} strokeWidth={1.75} className='size-3.5 shrink-0 text-icon-muted' />
        <PathLabel path={diff.path} className='flex-1' />
        {diff.oldText == null && <span className='text-muted-foreground'>New file</span>}
        {changes && !unchanged && (
          <span className='flex gap-1.5 font-mono tabular-nums'>
            <span className='text-success'>+{changes.added}</span>
            <span className='text-destructive'>−{changes.removed}</span>
          </span>
        )}
        <Button variant='ghost' size='icon-sm' aria-label='Wrap lines' title='Wrap lines' aria-pressed={wrap}
          className='text-icon-muted aria-pressed:bg-accent aria-pressed:text-foreground pointer-coarse:size-8' onClick={() => setWrap(!wrap)}>
          <HugeiconsIcon icon={TextWrapIcon} strokeWidth={1.75} />
        </Button>
      </header>
      {!changes ? (
        <div className='max-h-96 overflow-auto p-3'>
          <p className='mb-2 text-muted-foreground'>Large edit. Showing the original and updated text.</p>
          {diff.oldText != null && <pre aria-label='Original' className={cn('bg-destructive-background p-2 font-mono text-xs/relaxed', wrap && 'break-all whitespace-pre-wrap')}>{diff.oldText}</pre>}
          <pre aria-label='Updated' className={cn('bg-success-background p-2 font-mono text-xs/relaxed', wrap && 'break-all whitespace-pre-wrap')}>{diff.newText}</pre>
        </div>
      ) : unchanged ? (
        <p className='p-3 text-xs text-muted-foreground'>{diff.oldText == null ? 'Empty file' : 'No text changes'}</p>
      ) : (
        <>
          <div className={cn('min-h-0 overflow-auto', review ? 'max-h-[55dvh]' : 'max-h-80')} tabIndex={0} aria-label={`Line changes in ${diff.path}`} role='region'>
            <div className={cn('min-w-full font-mono text-xs/relaxed tabular-nums', !wrap && 'w-max')}>
              {rows.slice(0, limit).map((row, index) => row.kind === 'gap' ? (
                <button key={index} type='button' className='flex w-full bg-muted/35 px-3 py-1 text-left font-sans text-muted-foreground hover:bg-muted focus-visible:bg-muted pointer-coarse:py-2'
                  onClick={() => setExpanded((current) => new Set(current).add(row.from))}>
                  Show {row.count} unchanged {row.count === 1 ? 'line' : 'lines'}
                </button>
              ) : (
                <div key={index} data-change={row.kind} className={cn(
                  'grid grid-cols-[2.6em_2.6em_1.6em_minmax(0,1fr)] pr-2 @md/edit:grid-cols-[3.5em_3.5em_2em_minmax(0,1fr)]',
                  row.kind === 'added' && 'bg-success-background', row.kind === 'removed' && 'bg-destructive-background',
                )}>
                  <span aria-hidden className='text-right text-muted-foreground select-none'>{row.before}</span>
                  <span aria-hidden className='text-right text-muted-foreground select-none'>{row.after}</span>
                  <span className={cn('text-center select-none', row.kind === 'added' ? 'text-success' : row.kind === 'removed' ? 'text-destructive' : '')}>{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ''}</span>
                  <span className={wrap ? 'wrap-anywhere whitespace-pre-wrap' : 'whitespace-pre'}>{row.text}</span>
                  {row.noNewline && <span className='col-span-full pl-3 text-icon-muted italic'>No newline at end of file</span>}
                </div>
              ))}
            </div>
          </div>
          {(limit < rows.length || expanded.size > 0) && (
            <div className='flex shrink-0 flex-wrap gap-1 border-t p-1'>
              {limit < rows.length && <Button variant='ghost' onClick={() => setLimit(limit + 300)}>Show more lines</Button>}
              {expanded.size > 0 && <Button variant='ghost' onClick={() => setExpanded(new Set())}>Changes only</Button>}
            </div>
          )}
        </>
      )}
      {review && (
        <footer className='flex flex-wrap items-center gap-1 border-t bg-card px-2 py-1.5 text-xs'>
          <span className={cn('mr-auto pl-1 text-muted-foreground', review.status === 'failed' && 'text-destructive')}>
            {statusLabel[review.status]}{review.at && ` · ${time.format(review.at)}`}
          </span>
          <CopyPath path={diff.path} />
          <Button variant='ghost' size='sm' onClick={onShow}>
            <HugeiconsIcon icon={ArrowTurnBackwardIcon} strokeWidth={1.8} />Show in thread
          </Button>
        </footer>
      )}
    </section>
  );
}

export function ChangesSheet({ edits, onClose, onReveal }: {
  edits: ReportedEdit[];
  onClose(): void;
  onReveal(edit: ReportedEdit): void;
}) {
  const [limit, setLimit] = useState(30);
  const files = new Set(edits.map(({ diff }) => diff.path)).size;
  const recent = edits.slice(-limit).reverse();
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent className='w-full! max-w-3xl! gap-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'>
        <SheetHeader className='shrink-0 gap-1 border-b px-5 pt-4 pr-12 pb-4'>
          <SheetTitle className='flex items-baseline gap-2 text-base'>
            Thread changes
            <span className='text-xs font-normal text-muted-foreground'>{edits.length} {edits.length === 1 ? 'edit' : 'edits'} · {files} {files === 1 ? 'file' : 'files'}</span>
          </SheetTitle>
          <SheetDescription>Reported by the agent, newest first. Files may have changed since.</SheetDescription>
        </SheetHeader>
        <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 pt-3 pb-8 sm:px-5'>
          {recent.map((edit, index) => (
            <div key={edit.id} className='min-w-0'>
              {edit.prompt?.label && edit.prompt.id !== recent[index - 1]?.prompt?.id && (
                <h3 className='mt-2 mb-3 line-clamp-2 text-sm font-medium' title={edit.prompt.label}>{edit.prompt.label}</h3>
              )}
              <Collapsible defaultOpen={index < 2}>
                <CollapsibleTrigger className='group flex w-full items-center gap-2 rounded-lg px-1 py-2 text-xs text-muted-foreground outline-ring hover:bg-accent focus-visible:outline-2'>
                  <HugeiconsIcon icon={ArrowRight01Icon} className='size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90' strokeWidth={2} />
                  <span>Edit {edits.length - index}</span>
                  <PathLabel path={edit.diff.path} className='flex-1 group-aria-expanded:hidden' />
                  <span className={cn('ml-auto group-aria-expanded:hidden', edit.status === 'failed' && 'text-destructive')}>{statusLabel[edit.status]}</span>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <EditView diff={edit.diff} review={edit} onShow={() => onReveal(edit)} />
                </CollapsibleContent>
              </Collapsible>
            </div>
          ))}
          {limit < edits.length && <Button variant='outline' onClick={() => setLimit(limit + 30)}>Show earlier edits</Button>}
          {!edits.length && <p className='p-3 text-muted-foreground'>No edits to show.</p>}
        </div>
      </SheetContent>
    </Sheet>
  );
}
