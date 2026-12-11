import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AiBrainIcon, ArrowRight01Icon, Loading03Icon } from '@hugeicons/core-free-icons';
import { cn } from '@/lib/utils';
import type { TranscriptMessage } from './acp-transcript';
import { ContentBlocksView } from './content-block-view';
import { durationText, workLogLabel, type WorkLogRow, type WorkLogStep } from './timeline';

/**
 * Elapsed timer for a running turn: writes directly to the DOM on a 1s interval so ticking never
 * triggers React re-renders across the transcript.
 */
function LiveDuration({ since }: { since: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const tick = () => {
      if (ref.current) ref.current.textContent = durationText(Date.now() - since);
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [since]);
  return (
    <span ref={ref} className="shrink-0 text-muted-foreground tabular-nums" data-slot="work-log-timer">
      {durationText(Date.now() - since)}
    </span>
  );
}

/** A 1-line collapsible thinking step inside an expanded work trace. */
export function ThoughtStepView({
  message,
  summary,
  isStreaming,
}: {
  message: TranscriptMessage;
  summary?: string;
  isStreaming: boolean;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <div className="min-w-0" data-slot="thought-step">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((was) => !was)}
        className="flex min-h-6 w-full min-w-0 items-center gap-2 rounded-sm py-0.5 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <HugeiconsIcon icon={AiBrainIcon} strokeWidth={1.75} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{summary ?? 'Thinking'}</span>
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          strokeWidth={2}
          className={cn('ml-auto size-3 shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
        />
      </button>
      {open && (
        <div id={bodyId} className="mt-1 ml-5 flex flex-col gap-2 text-xs/relaxed text-muted-foreground">
          {message.chunks.map((chunk, index) => (
            <ContentBlocksView
              key={`${chunk.messageId ?? 'thought'}-${index}`}
              blocks={chunk.content}
              isStreaming={isStreaming && index === message.chunks.length - 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A flat work-trace row (WVE-268): either the live activity row while a turn runs (`Working · …`),
 * or a finished/stopped/continued fold (`Worked for 2m 17s · 2 commands, 1 edit`). Expanding it
 * reveals flat chronological trace steps along a quiet left rail — never cards inside cards.
 */
export function WorkLogView({
  row,
  open,
  onOpenChange,
  renderStep,
}: {
  row: WorkLogRow;
  open: boolean;
  onOpenChange(open: boolean): void;
  renderStep(step: WorkLogStep): ReactNode;
}) {
  const stepsId = useId();
  const working = row.mode === 'working';
  const expandable = row.steps.length > 0;
  const label = workLogLabel(row);

  return (
    <div
      className="flex min-w-0 flex-col"
      data-slot="work-log"
      data-mode={row.mode}
      data-working={working || undefined}
      data-open={open || undefined}
    >
      <button
        type="button"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        aria-controls={expandable ? stepsId : undefined}
        onClick={() => onOpenChange(!open)}
        className="flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md py-1 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0"
      >
        {working
          ? <HugeiconsIcon icon={Loading03Icon} strokeWidth={2} className="animate-spin motion-reduce:animate-none" />
          : (
            <HugeiconsIcon
              icon={ArrowRight01Icon}
              strokeWidth={2}
              className={cn('transition-transform motion-reduce:transition-none', open && 'rotate-90')}
            />
          )}
        <span className={cn('shrink-0 font-medium', working && 'text-foreground shimmer')}>{label}</span>
        {working && row.since !== undefined && <LiveDuration since={row.since} />}
        {working && row.activeStep && (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.activeStep}</span>
        )}
        {!working && row.summary && (
          <>
            <span aria-hidden="true" className="shrink-0">·</span>
            <span className="min-w-0 flex-1 truncate">{row.summary}</span>
          </>
        )}
        {row.failedCount > 0 && (
          <span className="ml-auto shrink-0 font-medium text-destructive">{row.failedCount} failed</span>
        )}
      </button>
      {open && expandable && (
        <div
          id={stepsId}
          data-slot="work-log-steps"
          className="mt-1 ml-1.5 flex min-w-0 flex-col gap-1.5 border-l border-border/70 pl-3"
        >
          {row.steps.map((step) => (
            <div key={step.id} className="min-w-0">
              {renderStep(step)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
