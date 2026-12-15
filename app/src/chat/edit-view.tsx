import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowTurnBackwardIcon, Copy01Icon, FileEditIcon, TextWrapIcon, Tick02Icon } from '@hugeicons/core-free-icons';
import { OpenFile } from '@/review/file-target';
import type { ChangeHit } from '@/review/change-find';
import { containsLine, useLineSelection } from '@/review/line-selection';
import type { Lines, Origin } from '@/review/annotation';
import { platform } from '@/app/platform';
import { PathLabel } from '@/components/path-label';
import { Button } from '@/components/ui/button';
import type { Diff, ToolCallStatus } from '@/host/protocol';
import { cn } from '@/lib/utils';
import { changesOf, type ReportedEdit, withContext } from './changes';

export const statusLabel: Record<ToolCallStatus, string> = {
  completed: 'Completed', pending: 'Pending', in_progress: 'In progress', failed: 'Failed',
};

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function CopyPath({ path }: { path: string }) {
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

export function OpenCurrentFile({ path }: { path: string }) {
  const open = useContext(OpenFile);
  if (!open || /^[a-z]:[\\/]/i.test(path)) return null;
  return <Button variant="ghost" size="sm" onClick={(event) => open({
    path, destination: path, name: path.split('/').at(-1) || path, location: '',
  }, event.currentTarget)}>Open current file</Button>;
}

/** The same numbered line view in a tool call and in the thread's Changes sheet. */
export function EditView({ diff, review, reveal, onShow, hit, origin, quoted }: {
  diff: Diff;
  review?: ReportedEdit;
  reveal?: ReportedEdit;
  hit?: ChangeHit;
  origin?: Origin;
  quoted?: Lines;
  onShow?(): void;
}) {
  const target = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [limit, setLimit] = useState(300);
  const [wrap, setWrap] = useState(true);
  const selection = useLineSelection(origin, diff);
  const selected = quoted ?? selection.range;
  const changes = useMemo(() => changesOf(diff), [diff.oldText, diff.newText]);
  const match = changes?.lines.find((row) => hit
    ? row.before === hit.line.before && row.after === hit.line.after && row.text === hit.line.text
    : quoted && (containsLine(quoted, 'before', row.before) || containsLine(quoted, 'after', row.after)));
  const rows = useMemo(() => {
    if (!changes) return [];
    return withContext(changes.lines, 3, match).flatMap((row) => row.kind === 'gap' && expanded.has(row.from)
      ? changes.lines.slice(row.from, row.from + row.count)
      : [row]);
  }, [changes, expanded, match]);
  const start = match ? Math.max(0, Math.min(rows.length - limit, rows.indexOf(match) - 100)) : 0;
  useEffect(() => {
    if (hit || quoted) target.current?.querySelector('mark,[data-quoted]')?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [hit, quoted]);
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
              {rows.slice(start, start + limit).map((row, index) => row.kind === 'gap' ? (
                <button key={index} type='button' className='flex w-full bg-muted/35 px-3 py-1 text-left font-sans text-muted-foreground hover:bg-muted focus-visible:bg-muted pointer-coarse:py-2'
                  onClick={() => setExpanded((current) => new Set(current).add(row.from))}>
                  Show {row.count} unchanged {row.count === 1 ? 'line' : 'lines'}
                </button>
              ) : (
                <div key={index} data-change={row.kind}
                  data-quoted={containsLine(selected, 'before', row.before) || containsLine(selected, 'after', row.after) ? '' : undefined}
                  className={cn('data-quoted:bg-primary/15',
                  'grid grid-cols-[2.6em_2.6em_1.6em_minmax(0,1fr)] pr-2 @md/edit:grid-cols-[3.5em_3.5em_2em_minmax(0,1fr)]',
                  row.kind === 'added' && 'bg-success-background', row.kind === 'removed' && 'bg-destructive-background',
                )}>
                  {selection.number('before', row.before)}
                  {selection.number('after', row.after)}
                  <span className={cn('text-center select-none', row.kind === 'added' ? 'text-success' : row.kind === 'removed' ? 'text-destructive' : '')}>{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ''}</span>
                  <span className={wrap ? 'wrap-anywhere whitespace-pre-wrap' : 'whitespace-pre'}>{row === match && hit
                    ? <>{row.text.slice(0, hit.start)}<mark className="rounded-sm bg-primary text-primary-foreground">{row.text.slice(hit.start, hit.end)}</mark>{row.text.slice(hit.end)}</>
                    : row.text}</span>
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
      {selection.bar}
      {review && (
        <footer className='flex flex-wrap items-center gap-1 border-t bg-card px-2 py-1.5 text-xs'>
          <span className={cn('mr-auto pl-1 text-muted-foreground', review.status === 'failed' && 'text-destructive')}>
            {statusLabel[review.status]}{review.at && ` · ${time.format(review.at)}`}
          </span>
          <CopyPath path={diff.path} />
          <OpenCurrentFile path={diff.path} />
          <Button variant='ghost' size='sm' onClick={onShow}>
            <HugeiconsIcon icon={ArrowTurnBackwardIcon} strokeWidth={1.8} />Show in thread
          </Button>
        </footer>
      )}
    </section>
  );
}
