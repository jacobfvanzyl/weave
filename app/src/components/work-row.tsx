import { HugeiconsIcon } from '@hugeicons/react';
import { AppWindowMacIcon, BotIcon, BubbleChatIcon, ComputerTerminal01Icon, MonitorDotIcon, Folder02Icon, GitBranchIcon, LaptopIcon, Link01Icon, PencilEdit02Icon, PinIcon, PinOffIcon } from '@hugeicons/core-free-icons';
import { useWorkspace } from '@/app/workspace';
import { BotAvatar } from '@/components/bots/bot-avatar';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { sinceLabel } from '@/lib/since-label';
import { type Destination } from '@/session/work-index';
import { botStateLabel } from '@/session/bots';

const icons = { App: AppWindowMacIcon, Terminal: ComputerTerminal01Icon, Process: ComputerTerminal01Icon, Note: PencilEdit02Icon,
  Screen: MonitorDotIcon, Link: Link01Icon, Thread: BubbleChatIcon, Project: Folder02Icon, Tree: Folder02Icon, Host: LaptopIcon, Session: GitBranchIcon };

export function WorkIcon({ item }: { item: Destination }) {
  return item.kind === 'Bot'
    ? <BotAvatar bot={item.bot} size='sm' className='border-border bg-muted' />
    : <span className={cn('flex size-6 shrink-0 items-center justify-center text-muted-foreground',
      (item.kind === 'Project' || item.kind === 'Tree') && 'text-green', item.kind === 'Link' && 'text-info', item.kind === 'Host' && 'text-peach', item.kind === 'Session' && 'text-primary',
      item.state === 'working' && 'text-info', !!item.request && 'text-warning')}>
      <HugeiconsIcon icon={item.kind === 'Thread' && item.native && item.named ? BotIcon : icons[item.kind]} strokeWidth={1.7} className='size-[18px]' />
    </span>;
}

export function WorkRow({ item }: { item: Destination }) {
  const { open, togglePin, pins } = useWorkspace();
  const pinned = pins.has(item.id);
  const { title, detail, request, state } = item;
  const detailed = item.kind === 'Process' || (item.kind === 'Thread' && item.native);
  const status = !detailed && state && state !== 'idle' && !request ? botStateLabel[state] : undefined;
  const spot = request ? [request, detail].join(' · ') : detail;
  return (
    <li className='group/row flex min-w-0 items-center rounded-xl pr-1.5 transition-colors hover:bg-muted/45 focus-within:bg-muted/45'>
      <button type='button'
        className='relative flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2.5 py-2.5 text-left outline-ring [@media(max-height:900px)]:py-2 focus-visible:outline-2'
        onClick={() => open(item)}>
        <span className='sr-only'>Open {item.kind==='Process'?(item.terminal?'Terminal':'command'):item.kind}</span>
        <WorkIcon item={item} />
        <span className='min-w-0 flex-1'>
          <span className='flex items-center gap-2'>
            <span className='truncate text-sm font-medium'>{title}</span>
            {request && <span className='size-1.5 shrink-0 rounded-full bg-warning' />}
          </span>
          <span className='block truncate text-xs/relaxed text-muted-foreground' title={spot}>
            {request && <><span className='text-warning'>{request}</span> · </>}
            {detail}
          </span>
        </span>
        <span className='flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground tabular-nums'>
          {status && <span className={cn('capitalize', state === 'working' && 'text-info', state === 'unread' && 'text-unread')}>{status}</span>}
          {item.at && <time dateTime={new Date(item.at).toISOString()} title={new Date(item.at).toLocaleString()}>{sinceLabel(item.at)}</time>}
        </span>
      </button>
      <Button variant='ghost' size='icon-lg' aria-label={`${pinned ? 'Unpin' : 'Pin'} ${title}`} title={pinned ? 'Unpin' : 'Pin to Home'}
        className={cn('rounded-lg text-muted-foreground pointer-coarse:size-11', pinned ? 'text-primary' : '[@media(hover:hover)]:opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100')}
        onClick={() => togglePin(item.id)}>
        <HugeiconsIcon icon={pinned ? PinOffIcon : PinIcon} strokeWidth={1.75} />
      </Button>
    </li>
  );
}
