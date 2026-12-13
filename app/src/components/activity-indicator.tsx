import type { ThreadActivity } from '@/app/app-controller';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

const indicators = {
  waiting: { label: 'Waiting for you', mark: 'bg-warning' },
  running: { label: 'Running', mark: 'wave' },
  unread: { label: 'Finished since you last looked', mark: 'bg-success' },
} as const;

/** Running work moves. Dots for requests and unread work stay still. */
export function ActivityMark({ slot, state, label, mark, className }: {
  slot: 'thread-activity' | 'bot-state';
  state: string;
  label: string;
  mark: 'wave' | 'bg-warning' | 'bg-unread' | 'bg-success';
  className?: string;
}) {
  return (
    <span role='img' aria-label={label} title={label} data-slot={slot} data-state={state}
      className={cn('inline-flex shrink-0', mark === 'wave' ? 'size-4' : ['size-2 rounded-full', mark], className)}>
      {mark === 'wave' && <Spinner className='size-full' aria-hidden />}
    </span>
  );
}

export function ActivityIndicator({ activity, unread }: {
  activity?: ThreadActivity;
  unread?: boolean;
}) {
  const state = activity === 'waiting' || activity === 'running' ? activity : unread ? 'unread' : undefined;
  return state ? <ActivityMark slot='thread-activity' state={state} {...indicators[state]} /> : null;
}
