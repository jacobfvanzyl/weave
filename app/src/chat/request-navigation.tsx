import { InboxContext, InboxThread, useVisibleRequests } from '@/app/inbox-context';
import { pendingId } from '@/session/inbox';
import { useContext, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown02Icon, ArrowUp02Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { useMessageScrollerVisibility } from '@/components/ui/message-scroller';
import { pendingRequests, type AcpTranscript } from './acp-transcript';
import { useMessageJump } from './use-message-jump';
import type { TimelineRow } from './timeline';

/** Both kinds of request are pinned to their own timeline row. A jump can focus that row for
 * keyboard navigation, without putting the next Return on an answer or opening the keyboard. */
export function useRequestTargets(model: AcpTranscript | undefined) {
  return useMemo(() => new Map((model ? pendingRequests(model) : []).map((entry) => [entry.id, {
    'data-request-id': pendingId(entry),
    role: 'group',
    'aria-label': entry.kind === 'tool' ? 'Permission request' : 'Input request',
    tabIndex: -1,
    className: 'rounded-lg outline-none focus:ring-1 focus:ring-warning/60 focus:ring-offset-2 focus:ring-offset-chat-background focus-visible:ring-2',
  }])), [model?.entries]);
}

type Targets = ReturnType<typeof useRequestTargets>;

/** Subscribe to scroll visibility only when there are requests to reach. */
function JumpControls({ requests, rows, chosen, jump }: {
  requests: Targets;
  rows: readonly TimelineRow[];
  chosen?: string;
  jump(id: string): void;
}) {
  const { visibleMessageIds } = useMessageScrollerVisibility();
  const order = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows]);
  const first = order.get(visibleMessageIds[0]);
  if (first === undefined) return null;
  const ids = [...requests.keys()];
  const shown = new Set(visibleMessageIds);
  if (ids.every((id) => shown.has(id))) return null;

  // The tail of a large form may still be visible after a jump, or the next one may just be
  // peeking in. Step through requests in order, including the ones that are only partly on screen.
  const current = chosen && shown.has(chosen) && requests.has(chosen)
    ? ids.indexOf(chosen)
    : ids.findIndex((id) => shown.has(id));
  const before = current >= 0 ? current : ids.filter((id) => (order.get(id) ?? first) < first).length;
  const after = current >= 0 ? ids.length - current - 1 : ids.length - before;
  const button = (up: boolean) => {
    const count = up ? before : after;
    if (!count) return null;
    const id = ids[up ? before - 1 : ids.length - after];
    const label = `Jump to ${up ? 'previous' : 'next'} request (${count} ${up ? 'above' : 'below'})`;
    return (
      <Button
        type="button" size="sm" variant="ghost"
        className="gap-1 px-2 text-muted-foreground pointer-coarse:h-10 pointer-coarse:min-w-10"
        aria-label={label}
        title={label}
        onClick={() => jump(id)}
      >
        <HugeiconsIcon icon={up ? ArrowUp02Icon : ArrowDown02Icon} strokeWidth={2} />
        <span className={before && after ? 'hidden @sm:inline' : undefined}>{up ? 'Previous' : 'Next'}</span>
      </Button>
    );
  };
  return (
    <div role="group" aria-label="Pending requests" className="min-w-0 flex-1">
      <div className="flex min-h-8 items-center gap-1 border-t border-border/70 pt-0.5 text-xs">
        <span className="mx-1 size-1.5 shrink-0 rounded-full bg-warning" />
        <span className="min-w-0 flex-1 truncate font-medium text-warning">
          {current >= 0
            ? `Request ${current + 1} of ${ids.length}`
            : ids.length === 1 ? '1 request waiting' : `${ids.length} requests waiting`}
        </span>
        {button(true)}
        {button(false)}
      </div>
    </div>
  );
}

export function RequestNavigation({ threadId, requests, rows, viewport, finding }: {
  threadId: string;
  requests: Targets;
  rows: readonly TimelineRow[];
  viewport: RefObject<HTMLDivElement | null>;
  finding: boolean;
}) {
  const show = useMessageJump(viewport);
  useVisibleRequests(viewport, requests);
  const { target } = useContext(InboxContext);
  const key = useContext(InboxThread);
  const opened = useRef<string>(undefined);
  const [chosen, setChosen] = useState<string>();
  const jump = (id: string, focus = true) => {
    show(id, focus);
    if (focus) setChosen(id);
  };

  // This component mounts after history has loaded. Mark even a thread with no pending request
  // opened, so a new event, resolving another request or closing Find never steals the viewport.
  useLayoutEffect(() => {
    if (target && target.key === key && target.transcriptId === threadId
      && requests.get(target.entryId)?.['data-request-id'] === target.pendingId) {
      opened.current = threadId;
      const frame = requestAnimationFrame(() => {
        jump(target.entryId);
        target.reached?.();
      });
      return () => cancelAnimationFrame(frame);
    }
    if (opened.current === threadId) return;
    opened.current = threadId;
    const first = requests.keys().next().value;
    if (!finding && first !== undefined) jump(first, false);
  }, [threadId, requests, finding, target, key]);
  if (!requests.size || finding) return null;
  return <JumpControls requests={requests} rows={rows} chosen={chosen} jump={jump} />;
}
