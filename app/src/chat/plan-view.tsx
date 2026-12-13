import { Spinner } from '@/components/ui/spinner';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  CheckmarkCircle02Icon,
  CircleIcon,
  Task01Icon,
} from '@hugeicons/core-free-icons';
import type { TranscriptPlan } from './acp-transcript';
import { Plan, PlanContent, PlanHeader, PlanTrigger } from '@/components/ai-elements/plan';
import { cn } from '@/lib/utils';

const stepStatus = {
  pending: { label: 'Pending', icon: CircleIcon, color: 'text-muted-foreground' },
  in_progress: { label: 'In progress' },
  completed: { label: 'Completed', icon: CheckmarkCircle02Icon, color: 'text-success' },
} as const;

export function PlanView({ plan }: { plan: TranscriptPlan }) {
  const entries = plan.entries ?? [];
  const done = entries.filter(entry => entry.status === 'completed').length;
  const empty = !entries.length && !plan.content && !plan.uri;
  const title = (
    <>
      <HugeiconsIcon icon={Task01Icon} strokeWidth={1.75} className="size-3.5" aria-hidden />
      <span className="mr-auto">Plan</span>
    </>
  );
  return (
    <Plan aria-label="Agent plan" defaultOpen>
      <PlanHeader className="text-xs font-medium">
        {empty ? (
          <div className="flex w-full items-center gap-2 px-3 py-3">
            {title}
            <span className="text-muted-foreground">No steps yet</span>
          </div>
        ) : (
          <PlanTrigger className="h-10 w-full gap-2 px-3 aria-expanded:bg-transparent pointer-coarse:h-11">
            {title}
            {entries.length > 0 && (
              <span className={cn('tabular-nums', done === entries.length ? 'text-success' : 'text-muted-foreground')}>
                {done} of {entries.length} done
              </span>
            )}
          </PlanTrigger>
        )}
      </PlanHeader>
      {!empty && (
        <PlanContent className="px-3 pb-3">
          {entries.length > 0 && (
            <ol className="grid gap-1.5">
              {entries.map((entry, index) => {
                const status = stepStatus[entry.status];
                return (
                  <li key={`${entry.content}-${index}`} className="flex items-start gap-2 text-sm/relaxed">
                    {'icon' in status
                      ? <HugeiconsIcon icon={status.icon} strokeWidth={1.75} className={cn('mt-1 size-4 shrink-0', status.color)} aria-hidden />
                      : <Spinner className="mt-1 size-4" aria-hidden />}
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <span className="sr-only">{status.label}. </span>
                      {entry.content}
                    </span>
                    <span className="pt-0.5 text-xs text-muted-foreground">{entry.priority}<span className="sr-only"> priority</span></span>
                  </li>
                );
              })}
            </ol>
          )}
          {plan.content && <pre className="font-mono text-xs/relaxed whitespace-pre-wrap wrap-anywhere">{plan.content}</pre>}
          {plan.uri && <p className="text-xs text-muted-foreground wrap-anywhere">{plan.uri}</p>}
        </PlanContent>
      )}
    </Plan>
  );
}
