import { inTrial } from '@/app/pairing-profile';
import { NativeList } from './native-threads';
import { selection } from '@/host/native-threads';
import { Spinner } from '@/components/ui/spinner';
import { useEffect, useId, useRef, useState, type ReactNode, type TouchEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, Cancel01Icon, FilterHorizontalIcon, FolderAddIcon, GitBranchIcon, GitBranchPlusIcon, Home01Icon, LaptopIcon, PencilEdit02Icon, PinIcon, PinOffIcon, Search01Icon, ServerStack01Icon, Settings02Icon } from '@hugeicons/core-free-icons';
import type { AppController, DispatcherSummary, HostStatus, HostSummary, ProjectSummary, SessionSummary, ThreadActivity } from '@/app/app-controller';
import { type CommandId, keysLabel, runCommand } from '@/app/commands';
import { useWorkspace } from '@/app/workspace';
import { usePhoneLayout } from '@/app/use-phone-layout';
import { dragsWindow, platform } from '@/app/platform';
import { type SidebarViewName, hostGroup, projectGroup, sectionGroup, toggleGroup, type useSidebarView } from '@/app/sidebar-view';
import { type GroupFold, GroupHeading, SectionHeading } from '@/components/group-heading';
import { ActivityIndicator } from '@/components/activity-indicator';
import { FirstHost, Home } from '@/components/home';
import { ProcessLauncher } from '@/components/processes/picker';
import { WorkRow } from '@/components/work-row';
import { SidebarResizeHandle } from '@/components/sidebar-resize';
import { BotList } from '@/components/bots/bot-list';
import { RemoveWorktreeDialog } from '@/components/remove-worktree-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarHeader,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from '@/components/ui/sidebar';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import type { AddProjectTarget } from '@/components/add-project-dialog';
import { type CloneProjectTarget, cloneableHosts } from '@/components/clone-project-dialog';
import { worktreeTarget } from '@/session/worktree';
import type { NewSessionTarget } from '@/components/new-session-dialog';
import { ProjectHeading } from '@/components/project-heading';
import { type ListedSession, type ThreadTab, sessionLabel, sessionListView, sessionsActivity, threadTabs } from '@/session/sessions';

import { sinceLabel } from '@/lib/since-label';
export { sinceLabel } from '@/lib/since-label';

/** What's waiting or running, in words, after a tile's label. */
const stateOf = ({ waiting, running }: { waiting: number; running: number }) =>
  waiting > 0 ? `${waiting} waiting on you` : running > 0 ? `${running} running` : undefined;

/**
 * A tile in the list, a Session's or a tab's: its name, a dot for what its threads are doing, how
 * long since something happened in it, and under them where it is, when it says.
 */
function Tile({ name, label, branch, pinned, title, activity, unread, state, at, selected, onOpen }: {
  name: string;
  branch?: string;
  pinned?: boolean;
  /** Under its name; none for a tile of one line. */
  label?: string;
  title?: string;
  activity?: ThreadActivity;
  unread: boolean;
  state?: string;
  at?: number;
  selected: boolean;
  onOpen(): void;
}) {
  return (
    <SidebarMenuButton
      size='lg'
      isActive={selected}
      aria-current={selected ? 'page' : undefined}
      className={cn('h-auto rounded-lg border border-transparent py-1.5 pl-3.5 data-active:border-sidebar-border', label === undefined ? 'min-h-9' : 'min-h-12')}
      onClick={onOpen}
    >
      {/* Under a Project, a branch distinguishes worktrees even when their directories share a name. */}
      <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <span className='flex min-w-0 items-center gap-2'>
          {branch && <span className='sr-only'>{name}</span>}
          {branch && <HugeiconsIcon icon={GitBranchIcon} strokeWidth={1.7} className='size-3.5 shrink-0 text-icon-muted' />}
          <span className='truncate text-sm font-medium text-sidebar-foreground' title={title}>{branch ?? name}</span>
          {pinned && <HugeiconsIcon icon={PinIcon} strokeWidth={1.8} className='size-3 shrink-0 text-primary' />}
          <ActivityIndicator activity={activity} unread={unread} />
          <span className='ml-auto shrink-0 text-xs text-muted-foreground tabular-nums'>{sinceLabel(at)}</span>
        </span>
        {label !== undefined && (
          <span className='flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground'>
            <span className='truncate' title={title}>{label}</span>
            {state && <span className='shrink-0'>· {state}</span>}
          </span>
        )}
      </span>
    </SidebarMenuButton>
  );
}

/**
 * One Session in the list: a tile with its name, where it is, and a mark when a thread in it
 * waits on the person, runs, or ended a turn they haven't seen. What else a tile shows of what's
 * inside is still to come (WVE-192). A long press, or a right-click, offers End Session, which
 * closes what's in it for good, and Remove worktree for a worktree other than its repository's first.
 */
function SessionRow({ session, host, label, selected, onOpen, onWorktree, onEnd, actions, away }: {
  away?: boolean;
  session: SessionSummary;
  host?: HostSummary;
  /** Under its name: its Host's name and its branch, under a Project. None under its Host, which shows its name alone (WVE-231). */
  label?: string;
  selected: boolean;
  onOpen(): void;
  onWorktree?(): void;
  /** Asks to end the Session; none where its Host can't, or isn't connected. */
  onEnd?(): void;
  actions: AppController['actions'];
}) {
  const { pins, togglePin } = useWorkspace();
  const pin = `session:${session.key}`;
  const pinned = pins.has(pin);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const unreachable = host !== undefined && host.status !== 'connected';
  const { git } = session;
  const removable = git !== undefined && session.directory !== git.repo && !unreachable && host?.canWorktree === true;
  const activity = session.waiting > 0 ? 'waiting' : session.running > 0 ? 'running' : undefined;
  const tile = (
    <Tile name={session.name} label={label} branch={label && session.git ? sessionLabel(session) : undefined} pinned={pinned}
      title={session.directory} activity={activity} unread={session.unread} state={stateOf(session)}
      at={session.lastActivityAt} selected={selected} onOpen={onOpen} />
  );
  return (
    <SidebarMenuItem data-away={away || undefined} title={label && unreachable ? host.error : undefined}>
      <ContextMenu>
        <ContextMenuTrigger className='[-webkit-touch-callout:none]'>{tile}</ContextMenuTrigger>
        <ContextMenuContent aria-label={`${[session.name, label, label && session.git ? sessionLabel(session) : undefined].filter(Boolean).join(' ')} actions`}>
          <ContextMenuItem onClick={() => togglePin(pin)}>
            <HugeiconsIcon icon={pinned ? PinOffIcon : PinIcon} strokeWidth={1.8} />
            {pinned ? 'Unpin from Home' : 'Pin to Home'}
          </ContextMenuItem>
          {onWorktree && (
            <ContextMenuItem onClick={onWorktree}>
              <HugeiconsIcon icon={GitBranchPlusIcon} strokeWidth={1.8} />
              <span className='max-w-64 truncate'>{git?.branch ? `New worktree from ${git.branch}…` : 'New worktree…'}</span>
            </ContextMenuItem>
          )}
          {onEnd && (
            <ContextMenuItem variant='destructive' onClick={onEnd}>
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
              End Session…
            </ContextMenuItem>
          )}
          {removable && (
            <ContextMenuItem variant='destructive' onClick={() => setConfirmRemove(true)}>
              <HugeiconsIcon icon={GitBranchIcon} strokeWidth={2} />
              Remove worktree…
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {git && removable && (
        <RemoveWorktreeDialog hostId={session.hostId} worktree={{ repo: git.repo, worktree: session.directory, ...(git.branch ? { branch: git.branch } : {}) }}
          actions={actions} open={confirmRemove} onOpenChange={setConfirmRemove} />
      )}
    </SidebarMenuItem>
  );
}

const hostStatus: Record<HostStatus, string | undefined> = {
  connected: undefined,
  connecting: 'connecting',
  reconnecting: 'reconnecting',
  unreachable: 'unreachable',
  disconnected: 'disconnected',
  incompatible: 'incompatible',
};

/**
 * A Host's heading, over its Sessions no Project has: its name, and how it's connected when it
 * isn't. A click collapses it, when it has any.
 */
function HostHeading({ host, fold, onNewSession }: { host: HostSummary; fold?: GroupFold; onNewSession(): void }) {
  const status = hostStatus[host.status];
  return (
    <>
      <GroupHeading name={host.name} icon={LaptopIcon} iconClassName='text-peach' fold={fold} title={host.error}>
        {status && <span className='shrink-0 text-xs font-normal text-muted-foreground'>· {status}</span>}
      </GroupHeading>
      <SidebarGroupAction aria-label={`New Session on ${host.name}`} title={`New Session on ${host.name}`}
        className='top-3.5 right-2.5' disabled={host.status !== 'connected'} onClick={onNewSession}>
        <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
      </SidebarGroupAction>
    </>
  );
}

/**
 * The Dispatcher can't be reached, or won't take this device: no Host is reached through it until
 * it can, so the list below is as it last was.
 */
function DispatcherBanner({ dispatcher, actions, onOpenHosts }: {
  dispatcher: DispatcherSummary;
  actions: AppController['actions'];
  onOpenHosts(): void;
}) {
  const unreachable = dispatcher.status === 'reconnecting';
  const title = unreachable
    ? `Can't reach the Dispatcher on ${dispatcher.name}`
    : dispatcher.status === 'incompatible'
      ? `The Dispatcher on ${dispatcher.name} needs another version of the app`
      : `The Dispatcher on ${dispatcher.name} refused this device`;
  return (
    <div role='alert' data-slot='dispatcher-banner' className='mx-2 mt-2 grid gap-1.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs'>
      <p className='font-medium text-sidebar-foreground'>{title}</p>
      <p className='text-muted-foreground'>
        {unreachable ? 'Your Hosts are shown as it last listed them, until it can be reached. ' : ''}
        {dispatcher.error}
      </p>
      <div className='flex gap-1.5'>
        {unreachable
          ? <Button size='sm' variant='outline' onClick={() => void actions.reconnectDispatcher()}>Try again</Button>
          : <Button size='sm' variant='outline' onClick={onOpenHosts}>Pair again</Button>}
      </div>
    </div>
  );
}

/** Pulling the list down from its top, past a threshold, lists everything again. */
function usePullToRefresh(onRefresh?: () => Promise<void> | void) {
  const start = useRef<number>(undefined);
  const [state, setState] = useState<'idle' | 'pulled' | 'refreshing'>('idle');
  if (!onRefresh) return { state, handlers: {} };
  return {
    state,
    handlers: {
      onTouchStart(event: TouchEvent<HTMLDivElement>) {
        start.current = event.currentTarget.scrollTop <= 0 ? event.touches[0]?.clientY : undefined;
      },
      onTouchMove(event: TouchEvent<HTMLDivElement>) {
        const y = event.touches[0]?.clientY;
        if (start.current !== undefined && y !== undefined && y - start.current > 70 && state === 'idle') setState('pulled');
      },
      async onTouchEnd() {
        start.current = undefined;
        if (state !== 'pulled') return;
        setState('refreshing');
        try {
          await onRefresh();
        } finally {
          setState('idle');
        }
      },
    },
  };
}

const VIEWS = [{ name: 'sessions', label: 'Sessions' }, { name: 'threads', label: 'Threads' }] as const;
const PHONE_VIEWS = [{ name: 'home', label: 'Home' }, ...VIEWS] as const;

/** On a phone Home shares the bottom rail with Sessions and Threads. */
function ViewToggle({ phone, view, onChange }: { phone: boolean; view: SidebarViewName; onChange(view: SidebarViewName): void }) {
  return (
    <Tabs className='min-w-0 flex-1' value={view} onValueChange={(name) => {
      if (name === 'sessions' || name === 'threads' || (phone && name === 'home')) onChange(name);
    }}>
      <TabsList aria-label='View' activateOnFocus loopFocus
        className='w-full gap-0.5 rounded-full bg-muted/50 p-1 group-data-horizontal/tabs:h-9 pointer-coarse:p-0.5 pointer-coarse:group-data-horizontal/tabs:h-12'>
        {(phone ? PHONE_VIEWS : VIEWS).map(({ name, label }) => (
          <TabsTrigger key={name} value={name}
            className='h-full min-w-0 flex-auto rounded-full px-0.5 font-normal text-muted-foreground data-active:border-foreground/10 data-active:bg-muted data-active:text-foreground dark:data-active:bg-muted'>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/**
 * The sidebar. Above everything, the Bots, from a Dispatcher that keeps them (WVE-178). Below
 * them, one of two views, which the pill at the bottom switches between and the device remembers
 * (WVE-231). Sessions (ADR 0031, WVE-203): under "Projects", each Project's, saying which Host
 * each is on, and under "Hosts" every Host, with each Session of its own no Project has, by name
 * alone; a heading collapses, unless it's a Host with none. Threads: a tile for each tab that has
 * a Thread Block, under no heading. While the Dispatcher can't be reached, a banner says so, and
 * the Sessions of the Hosts it last listed stay, greyed out unless their Host is still connected.
 */
export function SessionList({ controller, sidebarView, sessions, selected, selectedBot, frontTab, leading, onOpen, onOpenTab, onOpenBot, onNewBot, onOpenHosts, onNewSession, onAddProject, onCloneProject, onEndSession }: {
  controller: AppController;
  sidebarView: ReturnType<typeof useSidebarView>;
  /** First in its top rail: the toggle that hides it, beside a Session. */
  leading?: ReactNode;
  sessions: SessionSummary[];
  /** The Session on screen, by key. */
  selected?: string;
  /** The Bot on screen, by id. */
  selectedBot?: string;
  /** The tab in front in the Session on screen, by id. */
  frontTab?: string;
  onOpen(key: string): void;
  /** Opens a tab's Session with that tab in front. */
  onOpenTab(tab: ThreadTab): void;
  onOpenBot?(id: string): void;
  onNewBot?(): void;
  onOpenHosts(): void;
  /** Starts a Session: in a Project, or in a directory on a Host, when one is named. */
  onNewSession(target?: NewSessionTarget): void;
  /** Adds a Project, or a location on another Host to one there is (WVE-220). */
  onAddProject?(target?: AddProjectTarget): void;
  /** Clones a git Project onto a connected Host that doesn't have it yet (WVE-217). */
  onCloneProject?(target: CloneProjectTarget): void;
  /** Asks to end a Session. */
  onEndSession(session: SessionSummary): void;
}) {
  const { model, actions } = controller;
  const [query, setQuery] = useState('');
  // The filter is closed until asked for, on every launch; closing it shows everything again.
  const [filtering, setFiltering] = useState(false);
  const filterId = useId();
  const filterInput = useRef<HTMLInputElement>(null);
  const phone = usePhoneLayout();
  const { waiting, pinned } = useWorkspace();
  const { isMobile, setOpenMobile } = useSidebar();
  function navigate(id: CommandId) {
    // A narrow tablet presents the sidebar as a modal sheet. Move focus to the
    // destination, so the sheet cannot keep the workspace covered after navigation.
    if (isMobile) setOpenMobile(false);
    runCommand(id);
  }
  const filterButton = useRef<HTMLButtonElement>(null);
  const showFilter = (show: boolean) => {
    setFiltering(show);
    if (!show) setQuery('');
  };
  useEffect(() => {
    if (filtering) filterInput.current?.focus();
  }, [filtering]);
  const pull = usePullToRefresh(actions.refresh);
  const [sidebar, changeSidebar] = sidebarView;
  const selectedView = !phone && sidebar.view === 'home' ? 'sessions' : sidebar.view;
  const home = selectedView === 'home' && (model.hosts.length > 0 || !!model.native);
  const threadsView = selectedView === 'threads';
  const view = sessionListView(sessions, model.hosts, model.projects, { query });
  const tabs = threadsView ? threadTabs(sessions, model, { query }) : [];
  const listed = threadsView ? tabs.length > 0 : view.projects.length > 0 || view.hosts.length > 0;
  /**
   * How a heading folds: open unless the device collapsed it, and while the list is filtered,
   * which looks inside and leaves what's remembered alone.
   */
  const fold = (group: string, under: readonly SessionSummary[]): GroupFold => ({
    open: Boolean(query) || !sidebar.collapsed.includes(group),
    onToggle: () => changeSidebar((current) => toggleGroup(current, group)),
    ...sessionsActivity(under),
  });
  const botsFold = {
    open: Boolean(query) || !sidebar.collapsed.includes(sectionGroup('bots')),
    onToggle: () => changeSidebar((current) => toggleGroup(current, sectionGroup('bots'))),
  };
  const projectsFold = view.projects.length > 0
    ? fold(sectionGroup('projects'), view.projects.flatMap(({ sessions: under }) => under.map(({ session }) => session)))
    : undefined;
  const hostsFold = fold(sectionGroup('hosts'), view.hosts.flatMap(({ sessions: under }) => under));
  const canStart = model.hosts.some(({ status }) => status === 'connected');
  const canAddProject = Boolean(model.canManageProjects && onAddProject && model.hosts.length > 0);
  const projectsHeading = view.projects.length > 0 || (canAddProject && !query);
  const { dispatcher } = model;
  const away = dispatcher !== undefined && dispatcher.status !== 'connected';
  // A Host still connected while the Dispatcher is away, as the Mac's own over its socket, isn't greyed out.
  const hostAway = (listedHost?: HostSummary) => away && listedHost?.status !== 'connected';
  const unreachable = model.hosts.filter(({ status }) => status !== 'connected').length + (away ? 1 : 0);
  const kept = (session: SessionSummary) => (model.known ?? []).some((known) => known.hostId === session.hostId && known.directory === session.directory);
  /**
   * A Session's tile. Under a Project it says which Host it's on, a Session being one Host's, and
   * how that Host stands when it isn't connected; under its Host's own heading, that says it.
   */
  const row = ({ session, host }: ListedSession, named: boolean) => {
    const on = named && host ? `${host.name}${hostStatus[host.status] ? `, ${hostStatus[host.status]}` : ''}` : undefined;
    const { git } = session;
    const label = named && !session.git ? [on, sessionLabel(session)].filter(Boolean).join(' · ') : on;
    return (
      <SessionRow key={session.key} session={session} host={host} label={label} away={named && hostAway(host)}
        selected={session.key === selected} onOpen={() => onOpen(session.key)} actions={actions}
        onWorktree={git && host?.canWorktree && host.status === 'connected'
          ? () => onNewSession(worktreeTarget(model.projects, session.hostId, git.repo, git.branch))
          : undefined}
        // Only a Session its Host keeps, on a Host that closes what's in it.
        onEnd={kept(session) && host?.status === 'connected' && host.canEndSessions ? () => onEndSession(session) : undefined} />
    );
  };
  /** Whether a Session can start in a Project now: one of its Hosts is connected, or another can clone it. */
  const startable = (project: ProjectSummary) =>
    project.locations.some(({ hostId }) => model.hosts.some(({ id, status }) => id === hostId && status === 'connected'))
    || Boolean(model.canCloneProjects && actions.cloneProject && onCloneProject && cloneableHosts(model.hosts, project).length > 0);

  return (
    <nav aria-label='Workspace' data-slot='session-list' className='flex h-full min-h-0 w-full flex-col bg-sidebar text-sidebar-foreground'>
      {/* As tall as the Session's tab bar beside it, so their edges line up; on the Mac the
          window's title row, after its traffic lights, whose empty parts drag the window. */}
      <SidebarHeader {...dragsWindow()}
        className={cn('h-[calc(env(safe-area-inset-top)+var(--title-bar-height))] shrink-0 flex-row items-center gap-1 pt-[env(safe-area-inset-top)] pr-1.5 pb-0 pl-2',
          platform().titleBar === 'overlay' && 'pl-(--traffic-lights-width)')}>
        <h1 className='sr-only'>Sessions</h1>
        {leading}
        {phone ? (
          <>
            <span className='ml-1 min-w-0 truncate text-lg font-semibold tracking-tight'>Weave</span>
            {waiting.length > 0 && (
              <Button variant='ghost' size='lg' className='h-11 gap-1.5 rounded-lg px-1.5 text-warning' onClick={() => navigate('work.waiting')}>
                <span className='size-1.5 rounded-full bg-warning' />{waiting.length} waiting
              </Button>
            )}
          </>
        ) : (
          <Button size='icon' variant='ghost' aria-label='Home' title={`Home (${keysLabel('Mod+Shift+H')})`}
            className='relative shrink-0 rounded-lg aria-[current=page]:bg-sidebar-accent' aria-current={selected ? undefined : 'page'}
            onClick={() => navigate('home.open')}>
            <HugeiconsIcon icon={Home01Icon} strokeWidth={1.8} />
            {selected && waiting.length > 0 && <span className='absolute top-0.5 right-0.5 size-1.5 rounded-full bg-warning' />}
          </Button>
        )}
        {platform().notes && !home && (
          <Button size='icon' variant='ghost' aria-label='New note' title='New note'
            className='shrink-0 rounded-lg' onClick={() => navigate('note.new')}>
            <HugeiconsIcon icon={PencilEdit02Icon} strokeWidth={1.8} />
          </Button>
        )}
        {!home && <Button size='icon' variant='ghost' aria-label='Quick search' title={`Search work and commands (${keysLabel('Mod+K')})`}
          className='ml-auto shrink-0 rounded-lg' onClick={() => navigate('palette.open')}>
          <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} />
        </Button>}
        {!home && model.hosts.length > 0 && (
          <Button ref={filterButton} size='icon' variant='ghost' aria-label='Filter Sessions' title='Filter Sessions' aria-expanded={filtering} aria-controls={filterId}
            data-sidebar='header-action' className='shrink-0 rounded-lg aria-expanded:bg-sidebar-accent' onClick={() => showFilter(!filtering)}>
            <HugeiconsIcon icon={FilterHorizontalIcon} strokeWidth={1.8} />
          </Button>
        )}
        {phone && canStart && (
          <Button size='icon-lg' className={cn('shrink-0 rounded-full', home ? 'ml-auto' : 'ml-0.5')} aria-label='Start a new Session' onClick={() => onNewSession({})}>
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
          </Button>
        )}
      </SidebarHeader>
      {!home && filtering && model.hosts.length > 0 && (
        <div className='relative mx-2 mb-1.5 shrink-0'>
          <HugeiconsIcon icon={Search01Icon} strokeWidth={2}
            className='pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-icon-muted' />
          <SidebarInput ref={filterInput} id={filterId} type='search' aria-label='Filter Sessions' placeholder='Filter Sessions' className='pl-7'
            value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              showFilter(false);
              filterButton.current?.focus();
            }} />
        </div>
      )}

      <SidebarContent key={selectedView} {...pull.handlers}>
        {pull.state !== 'idle' && (
          <p role='status' className='py-2 text-center text-xs text-muted-foreground'>
            {pull.state === 'pulled' ? 'Release to refresh' : <><Spinner aria-hidden className='mr-1.5 size-4' />Refreshing…</>}
          </p>
        )}
        {inTrial && (
          <button type='button' className='mx-2 mt-1 flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs hover:bg-accent pointer-coarse:min-h-11' onClick={onOpenHosts}>
            <strong className='font-medium'>Cloud trial</strong>
            <span className='text-muted-foreground'>Switch pairing</span>
          </button>
        )}
        {dispatcher && away && dispatcher.status !== 'connecting' && (
          <DispatcherBanner dispatcher={dispatcher} actions={actions} onOpenHosts={onOpenHosts} />
        )}
        {model.error && !selected && (
          <p role='alert' className='px-3 py-2 text-xs text-destructive'>{model.error}</p>
        )}
        {dispatcher && !away && !model.native && model.hosts.length === 0 && (phone
          ? <div className='min-w-0 px-2'><FirstHost /></div>
          : <p className='px-4 py-3 text-sm text-muted-foreground'>Waiting for your first Host</p>)}
        {!home && model.native && <NativeList client={model.native} onNewBot={onNewBot} query={query} selected={selected} onPick={(id) => onOpen(selection(id))} />}
        {!home && model.native?.managed && <ProcessLauncher client={model.native} selected={selected} onOpen={onOpen} />}
        {home ? <Home model={model} inline /> : (
          <>
            {phone && !query && pinned.length > 0 && (
              <section aria-label='Pinned' className='min-w-0 px-2 pt-1.5'>
                <h2 className='px-2 py-1 text-xs font-medium text-muted-foreground'>Pinned</h2>
                <ul>{pinned.map((item) => <WorkRow key={item.id} item={item} />)}</ul>
              </section>
            )}
            {model.bots && ((!model.native?.managed && model.hosts.length > 0) || model.bots.length > 0) && (
              <BotList legacy={model.native?.managed} bots={model.bots} unread={model.unread} canAdd={Boolean(!model.native?.managed && model.canAddBots && onNewBot)} canStart={canStart} query={query}
                selected={selectedBot} fold={botsFold} onOpen={(id) => onOpenBot?.(id)} onNewBot={() => onNewBot?.()} />
            )}
            {/* What's the person's own to arrange, apart from their Bots: the Projects, under a heading
                that adds one, where the first is added too. */}
            {model.bots && !query && model.hosts.length > 0 && <SidebarSeparator className='my-1' />}
            {!threadsView && projectsHeading && (
              <div data-slot='projects-heading' className='relative px-2 pt-1'>
                <SectionHeading name='Projects' fold={projectsFold} />
                {canAddProject && (
                  <Button size='icon' variant='ghost' aria-label='Add Project' title='Add Project' className='absolute top-1.5 right-2.5 size-7 text-muted-foreground'
                    disabled={!canStart} onClick={() => onAddProject?.()}>
                    <HugeiconsIcon icon={FolderAddIcon} strokeWidth={1.75} />
                  </Button>
                )}
              </div>
            )}
            {!threadsView && projectsFold?.open && view.projects.map(({ project, sessions: under }) => {
              const folded = fold(projectGroup(project.id), under.map(({ session }) => session));
              return (
                <SidebarGroup key={project.id} role='group' aria-label={project.name} className='py-1.5'>
                  <ProjectHeading controller={controller} project={project} fold={folded}
                    onNewSession={startable(project) ? () => onNewSession({ projectId: project.id }) : undefined}
                    onNewWorktree={project.kind === 'git' && project.locations.some(({ hostId }) => model.hosts.some((host) => host.id === hostId && host.status === 'connected' && host.canWorktree))
                      ? () => onNewSession({ projectId: project.id, newWorktree: true }) : undefined}
                    onAddLocation={onAddProject ? () => onAddProject({ to: project }) : undefined}
                    onClone={onCloneProject ? () => onCloneProject({ project }) : undefined} />
                  {folded.open && <SidebarMenu className='gap-0.5'>{under.map((listedSession) => row(listedSession, true))}</SidebarMenu>}
                  {folded.open && under.length === 0 && <p className='px-2 pb-1 text-xs text-muted-foreground'>No Sessions yet</p>}
                </SidebarGroup>
              );
            })}
            {!threadsView && view.hosts.length > 0 && (
              <div data-slot='hosts-heading' className='relative px-2 pt-1'>
                <SectionHeading name='Hosts' fold={hostsFold} />
              </div>
            )}
            {!threadsView && hostsFold.open && view.hosts.map(({ host, sessions: under }) => {
              // A Host with no Session of its own to show has nothing to fold, and no chevron.
              const folded = under.length > 0 ? fold(hostGroup(host.id), under) : undefined;
              return (
                <SidebarGroup key={host.id} role='group' aria-label={host.name} data-away={hostAway(host) || undefined}
                  className='py-1.5'>
                  <HostHeading host={host} fold={folded} onNewSession={() => onNewSession({ hostId: host.id })} />
                  {!hostAway(host) && host.status !== 'connected' && host.error && (
                    <p className='px-2 pb-1 text-xs text-muted-foreground'>{host.error}</p>
                  )}
                  {folded?.open && <SidebarMenu className='gap-0.5'>{under.map((session) => row({ session, host }, false))}</SidebarMenu>}
                </SidebarGroup>
              );
            })}
            {threadsView && listed && (
              <SidebarGroup role='group' aria-label='Threads' className='py-1.5'>
                <div data-slot='threads-heading' className='flex h-8 items-center px-2 pt-1'>
                  <h2 className='text-xs font-medium tracking-wide text-muted-foreground'>{model.native ? 'Session tabs' : 'Threads'}</h2>
                </div>
                <SidebarMenu className='gap-0.5'>
                  {tabs.map((tab) => {
                    const { session, host } = tab;
                    const front = session.key === selected && tab.tabId === frontTab;
                    return (
                      <SidebarMenuItem key={tab.key} data-away={hostAway(host) || undefined}>
                        <Tile name={tab.name} title={session.directory}
                          label={[session.name, host?.name, session.git ? sessionLabel(session) : undefined].filter(Boolean).join(' · ')}
                          activity={tab.waiting > 0 ? 'waiting' : tab.running > 0 ? 'running' : undefined} unread={tab.unread} state={stateOf(tab)}
                          at={tab.lastActivityAt} selected={front} onOpen={() => onOpenTab(tab)} />
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            )}
            {model.hosts.length > 0 && !listed && !(threadsView && model.native) && (
              <Empty className='p-6'>
                <EmptyHeader>
                  <EmptyTitle>{threadsView ? (query ? 'No matching threads' : 'No threads') : query ? 'No matching Sessions' : 'No Sessions'}</EmptyTitle>
                  <EmptyDescription>
                    {query
                      ? 'Try another filter.'
                      : threadsView
                        ? 'A tab with a thread in it shows here.'
                        : 'A Session is a directory you work in. Start one with New Session.'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </>
        )}
      </SidebarContent>

      <SidebarFooter className='shrink-0 flex-row items-center gap-1 border-t border-sidebar-border/70 px-2 pt-1.5 pointer-coarse:gap-0 pointer-coarse:px-1 pb-[calc(env(safe-area-inset-bottom)+0.375rem)]'>
        <Button variant='ghost' size='icon-lg' className='relative shrink-0 pointer-coarse:size-11' aria-label={unreachable ? `Connections, ${unreachable} unreachable` : 'Connections'} title='Connections' onClick={onOpenHosts}>
          <HugeiconsIcon icon={ServerStack01Icon} strokeWidth={2} />
          {unreachable > 0 && (
            <Badge variant='destructive' className='absolute -top-1 -right-1' aria-label={`${unreachable} unreachable`}>{unreachable}</Badge>
          )}
        </Button>
        {(model.hosts.length > 0 || !!model.native && phone) && <ViewToggle phone={phone} view={selectedView}
          onChange={(next) => changeSidebar((current) => ({ ...current, view: next }))} />}
        <Button variant='ghost' size='icon-lg' aria-label='Settings' title={`Settings (${keysLabel('Mod+,')})`} className='ml-auto shrink-0 rounded-lg pointer-coarse:size-11' onClick={() => navigate('settings.open')}>
          <HugeiconsIcon icon={Settings02Icon} strokeWidth={1.8} />
        </Button>
      </SidebarFooter>
      {!phone && <SidebarResizeHandle />}
    </nav>
  );
}
