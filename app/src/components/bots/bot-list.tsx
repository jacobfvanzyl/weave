// The Bots in the list of Sessions (WVE-178): a group above the Projects, a row for each Bot, as a
// chat app lists its conversations, with what it's doing. A Bot's Session is listed here only.
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, PinIcon, PinOffIcon } from '@hugeicons/core-free-icons';
import type { BotSummary } from '@/app/app-controller';
import { useWorkspace } from '@/app/workspace';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { BotAvatar } from '@/components/bots/bot-avatar';
import { type GroupFold, SectionHeading } from '@/components/group-heading';
import { SidebarGroup, SidebarGroupAction, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';
import { type BotRowState, botSelection, botRowState, botRowSubscript, botStateLabel } from '@/session/bots';

const dots: Record<BotRowState, string | undefined> = {
  needsYou: 'bg-warning',
  working: 'bg-info motion-safe:animate-pulse',
  unread: 'bg-unread',
  away: undefined,
  idle: undefined,
};

/** A Bot's state as a dot, as a thread's activity shows: needs you, working, or unread. */
export function BotStateDot({ state, className }: { state: BotRowState; className?: string }) {
  const color = dots[state];
  if (!color) return null;
  return (
    <span role='img' aria-label={botStateLabel[state]} title={botStateLabel[state]} data-slot='bot-state' data-state={state}
      className={cn('size-2 shrink-0 rounded-full', className)}>
      <span aria-hidden='true' className={cn('block size-full rounded-full', color)} />
    </span>
  );
}

/** One Bot: its avatar, name, single-line last-message subscript, and right-edge state dot. */
function BotRow({ bot, unread, selected, onOpen }: { bot: BotSummary; unread: ReadonlySet<string>; selected: boolean; onOpen(): void }) {
  const { pins, togglePin } = useWorkspace();
  const pin = botSelection(bot.id);
  const pinned = pins.has(pin);
  const state = botRowState(bot, unread);
  const detail = botRowSubscript(bot, state);
  return (
    <SidebarMenuItem>
      <ContextMenu>
        <ContextMenuTrigger className='[-webkit-touch-callout:none]'>
          <SidebarMenuButton size='lg' isActive={selected} aria-current={selected ? 'page' : undefined} data-bot-state={state}
            className='h-auto min-h-11 items-center gap-2.5 rounded-lg border border-transparent py-1 pl-1.5 data-active:border-sidebar-border'
            title={state === 'away' ? `${bot.hostName} isn't connected to the Dispatcher.` : undefined}
            onClick={onOpen}>
            <BotAvatar bot={bot} className={cn('border-sidebar-border bg-sidebar-accent text-sidebar-foreground/80', state === 'away' && 'opacity-60')} />
            <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
              <span className={cn('truncate text-sm/snug', state === 'away' ? 'text-muted-foreground' : 'text-sidebar-foreground', state === 'unread' || state === 'needsYou' ? 'font-semibold' : 'font-medium')}>{bot.name}</span>
              <span data-bot-preview className={cn('truncate text-xs', state === 'needsYou' ? 'text-warning' : 'text-muted-foreground')}>{detail}</span>
            </span>
            {pinned && <HugeiconsIcon icon={PinIcon} className='size-3 text-primary' strokeWidth={1.8} />}
            <BotStateDot state={state} className='mr-1 shrink-0' />
          </SidebarMenuButton>
        </ContextMenuTrigger>
        <ContextMenuContent aria-label={`${bot.name} actions`}>
          <ContextMenuItem onClick={() => togglePin(pin)}>
            <HugeiconsIcon icon={pinned ? PinOffIcon : PinIcon} strokeWidth={1.8} />
            {pinned ? 'Unpin from Home' : 'Pin to Home'}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </SidebarMenuItem>
  );
}

const foldPriority: readonly BotRowState[] = ['needsYou', 'working', 'unread'];

/** The most pressing Bot state to surface on a collapsed Bots heading. */
function botsFoldState(bots: readonly BotSummary[], unread: ReadonlySet<string>): BotRowState | undefined {
  const states = bots.map((bot) => botRowState(bot, unread));
  return foldPriority.find((state) => states.includes(state));
}

/**
 * The Bots, by name, above the Projects: shown whenever the Dispatcher keeps Bots, with New Bot
 * where it makes their homes (`bots_home`). Filtered with the Sessions, by name and Host.
 */
export function BotList({ bots, unread, canAdd, canStart, query, selected, fold, onOpen, onNewBot }: {
  bots: readonly BotSummary[];
  unread: ReadonlySet<string>;
  /** The Dispatcher makes a new Bot's home. */
  canAdd: boolean;
  /** A Host is connected to start one on. */
  canStart: boolean;
  query: string;
  /** The Bot on screen, by id. */
  selected?: string;
  fold?: Pick<GroupFold, 'open' | 'onToggle'>;
  onOpen(id: string): void;
  onNewBot(): void;
}) {
  const filter = query.trim().toLocaleLowerCase();
  const shown = filter ? bots.filter((bot) => [bot.name, bot.hostName].some((value) => value.toLocaleLowerCase().includes(filter))) : bots;
  if (filter && shown.length === 0) return null;
  const open = fold?.open ?? true;
  const state = !open ? botsFoldState(bots, unread) : undefined;
  return (
    <SidebarGroup role='group' aria-label='Bots' data-slot='bot-list' className='py-1.5'>
      {/* A section's title, as Projects' and Hosts' are, with its chevron aligned with Project headings. */}
      <SectionHeading name='Bots' fold={fold} indicator={state ? <BotStateDot state={state} /> : undefined} />
      {canAdd && (
        <SidebarGroupAction aria-label='New Bot' title='New Bot' className='top-3 right-2.5 text-muted-foreground' disabled={!canStart} onClick={onNewBot}>
          <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
        </SidebarGroupAction>
      )}
      {open && (
        <>
          <SidebarMenu className='gap-0.5'>
            {shown.map((bot) => <BotRow key={bot.id} bot={bot} unread={unread} selected={bot.id === selected} onOpen={() => onOpen(bot.id)} />)}
          </SidebarMenu>
          {bots.length === 0 && (
            <p className='px-2 pb-1 text-xs text-muted-foreground'>
              {canAdd ? 'No Bots yet. A Bot is an assistant you come back to by name, with a home on one of your Hosts.' : 'No Bots yet.'}
            </p>
          )}
        </>
      )}
    </SidebarGroup>
  );
}
