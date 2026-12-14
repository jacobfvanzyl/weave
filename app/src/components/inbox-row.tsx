import { HugeiconsIcon } from '@hugeicons/react';
import { BubbleChatIcon, Shield01Icon } from '@hugeicons/core-free-icons';
import { cn } from '@/lib/utils';
import { sinceLabel } from '@/lib/since-label';
import type { InboxRow } from '@/session/inbox';
import { Deadline } from './request-deadline';

export function RequestRow({ row, open }: { row: InboxRow; open(id: string): void }) {
  return (
    <li>
      <button type="button" onClick={() => open(row.id)}
        className="flex min-h-11 w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left hover:bg-muted/45 focus-visible:outline-2 focus-visible:outline-ring">
        <RequestLabel row={row} />
      </button>
    </li>
  );
}

export function RequestLabel({ row }: { row: InboxRow }) {
  const seen = row.item.seenAt != null;
  const request = 'request' in row.item ? row.item.request : undefined;
  return (
    <>
      <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', row.offline || seen
        ? 'bg-muted text-muted-foreground' : 'bg-warning/10 text-warning')}>
        <HugeiconsIcon icon={request?.kind === 'permission' ? Shield01Icon : BubbleChatIcon}
          aria-hidden strokeWidth={1.7} className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{row.title}</span>
          {!seen && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />}
        </span>
        <span className="block truncate text-xs/relaxed text-muted-foreground">
          <span className={cn(!seen && !row.offline && 'text-warning')}>{row.label}</span> · {row.detail}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground">
        <span className={cn(row.offline && 'text-peach')}>{row.offline ? 'Offline' : seen ? 'Seen' : 'New'}</span>
        {request?.expiresAt != null
          ? <Deadline at={request.expiresAt} />
          : <time className="tabular-nums" dateTime={new Date(row.at).toISOString()}>{sinceLabel(row.at)}</time>}
      </span>
    </>
  );
}
