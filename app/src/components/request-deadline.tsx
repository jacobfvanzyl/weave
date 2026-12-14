import { useContext } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Clock01Icon } from '@hugeicons/core-free-icons';
import { InboxContext, InboxThread } from '@/app/inbox-context';
import { requestKey } from '@/session/inbox';

/** Show the Host's deadline in local time. Only the Host decides whether an answer is late. */
export function Deadline({ at }: { at: number }) {
  const date = new Date(at);
  return (
    <time className="whitespace-nowrap tabular-nums" dateTime={date.toISOString()} title={date.toLocaleString()}>
      Expires {date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
    </time>
  );
}

export function RequestDeadline({ pendingId }: { pendingId?: string }) {
  const { items } = useContext(InboxContext);
  const key = useContext(InboxThread);
  const at = items?.find((item) => item.live && item.request.pendingId === pendingId && requestKey(item) === key)?.request.expiresAt;
  if (at == null) return null;
  return (
    <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
      <HugeiconsIcon icon={Clock01Icon} strokeWidth={1.75} className="size-3.5" aria-hidden />
      <Deadline at={at} />
    </div>
  );
}
