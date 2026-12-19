import { NativeThread } from './native-thread';
import { ProcessPane } from './processes/pane';
import { CloudProjectsDialog, useProjects } from './cloud-projects';
import type { CloudProject } from '@/host/cloud-projects';
import { WorkingTreeDialog } from './working-tree';
import { ProcessPicker } from './processes/picker';
import { processSelection, selectedProcess } from '@/host/native-threads';
import { NativePicker, NewNamedThread } from './native-threads';
import { selectedNative, selection } from '@/host/native-threads';
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowLeft01Icon, SidebarLeftIcon } from '@hugeicons/core-free-icons';
import type { AppController, BotSummary, CreatedThread, OpenSession, SessionSummary, StartedTerminal, ThreadSummary } from '@/app/app-controller';
import { blockReveal, sessionKey, sessionOfKey, terminalReveal } from '@/app/app-controller';
import { modalOpen, useCommand, useCommandKeys } from '@/app/commands';
import type { SearchRequest } from '@/app/search-link';
import { useProjectLinks } from '@/app/project-links';
import { ProjectLinksDialog } from '@/components/project-links-dialog';
import { useSessionHistory, useWorkspaceNavigation, WorkspaceContext } from '@/app/workspace';
import { NoteLibrary, useNoteIndex } from '@/components/quick-note';
import type { Notes } from '@/app/notes';
import { Home } from '@/components/home';
import { InboxContext } from '@/app/inbox-context';
import { useInboxNavigation } from './inbox';
import { useOpenThreadRequests } from '@/app/open-thread';
import { platform } from '@/app/platform';
import { useQuickMenu } from '@/app/use-quick-menu';
import { useSidebarView } from '@/app/sidebar-view';
import { usePhoneLayout } from '@/app/use-phone-layout';
import { forgetDraftAttachments } from '@/chat/composer-drafts';
import { BotPage } from '@/components/bots/bot-page';
import { BotView, useFirstPromptDrafts } from '@/components/bots/bot-view';
import { NewBotDialog } from '@/components/bots/new-bot-dialog';
import { CommandPalette } from '@/components/command-palette';
import { EndSessionDialog } from '@/components/end-session-dialog';
import { HostsDialog } from '@/components/hosts-dialog';
import { type AddProjectTarget, AddProjectDialog } from '@/components/add-project-dialog';
import { type CloneProjectTarget, CloneProjectDialog } from '@/components/clone-project-dialog';
import { type NewSessionTarget, NewSessionDialog } from '@/components/new-session-dialog';
import { PairingScreen } from '@/components/pair-dispatcher';
import { SettingsDialog } from '@/components/settings-dialog';
import { SessionList } from '@/components/session-list';
import { SessionView } from '@/components/session/session-view';
import { ResizableSidebarProvider } from '@/components/sidebar-resize';
import { ThreadHeader } from '@/components/thread-view';
import { WaitingBanner } from '@/components/waiting-banner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Sidebar, SidebarInset, useSidebar } from '@/components/ui/sidebar';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { threadDestination } from '@/session/thread-destination';
import { botSelection, selectedBot, waitingBots } from '@/session/bots';
import { type ThreadTab, botSessionKey, directoryName, sessionListView, sessionSummaries, sessionWith, threadDirectories, threadDirectory, waitingSessions } from '@/session/sessions';
import { worktreeTarget } from '@/session/worktree';
import { loadLastSession, loadView, saveLastSession } from '@/session/view';

function WaitingBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return <Badge className='bg-warning text-background' aria-label={`${count} waiting`}>{count}</Badge>;
}

/** iPhone: Back to the list, with how many other Sessions have something waiting on the person. */
function BackButton({ count, onBack }: { count: number; onBack(): void }) {
  return (
    <Button variant='ghost' size='lg' aria-label={count ? `Sessions, ${count} waiting` : 'Sessions'} className='min-h-11 shrink-0 px-1.5' onClick={onBack}>
      <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} />
      <WaitingBadge count={count} />
    </Button>
  );
}

/** Whether the list of Sessions is out of sight: collapsed, or in a narrow window its sheet closed. */
const useSidebarHidden = () => {
  const { isMobile, openMobile, state } = useSidebar();
  return isMobile ? !openMobile : state === 'collapsed';
};

/**
 * iPad and wider: shows and hides the list of Sessions. Shown, it's in the list's own top rail;
 * hidden, it's first in the rail beside it, with a count of what waits. On the Mac that's after
 * the window's traffic lights.
 */
function SidebarToggle({ waiting }: { waiting: number }) {
  const { toggleSidebar } = useSidebar();
  const hidden = useSidebarHidden();
  const count = hidden ? waiting : 0;
  return (
    <Button variant='ghost' size='lg' aria-label={hidden ? (count ? `Show Sessions, ${count} waiting` : 'Show Sessions') : 'Hide Sessions'}
      aria-expanded={!hidden} className={cn('min-h-11 shrink-0 px-1.5 aria-expanded:bg-transparent', hidden && platform().titleBar === 'overlay' && 'ml-[calc(var(--traffic-lights-width)-0.5rem)]',
        // What follows it in the Session's rail comes as close as it does to the lights.
        hidden && '-mr-1')}
      onClick={toggleSidebar}>
      <HugeiconsIcon icon={SidebarLeftIcon} strokeWidth={2} />
      <WaitingBadge count={count} />
    </Button>
  );
}

/** What's beside the list, or in its place on the iPhone, while no Session shows. */
function NoSession({ controller, selected, known, leading, children }: {
  controller: AppController;
  selected?: string;
  children?: React.ReactNode;
  /** Whether a Host keeps the Session picked: one it doesn't, as one that ended, isn't waited for. */
  known: boolean;
  leading?: React.ReactNode;
}) {
  const { model } = controller;
  const picked = selected ? model.hosts.find(({ id }) => id === sessionOfKey(selected).hostId) : undefined;
  // Until its Host has listed its Sessions, the one picked may yet be among them.
  const host = picked && (known || picked.status !== 'connected' || model.session?.key !== selected) ? picked : undefined;
  const directory = selected ? directoryName(sessionOfKey(selected).directory) : undefined;
  return (
    <>
      <ThreadHeader leading={leading} divided={false} />
      {selected && host
        ? (
          <Empty className='flex-1'>
            <EmptyHeader>
              <EmptyTitle>{directory}</EmptyTitle>
              <EmptyDescription>
                {host.status === 'connected'
                  ? <><Spinner aria-hidden className='mr-1.5 h-4 w-5' />Opening the Session…</>
                  : `${host.name} isn't connected.${host.error ? ` ${host.error}` : ''}`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )
        : children ?? <div data-slot='no-session' className='flex-1' />}
    </>
  );
}

const NONE: readonly string[] = [];
/** A Session's threads, by key. */
const membersOf = (sessions: readonly SessionSummary[], key: string) => sessions.find((session) => session.key === key)?.threads ?? NONE;

type ShellProps = {
  controller: AppController;
  sidebarView: ReturnType<typeof useSidebarView>;
  sessions: SessionSummary[];
  /** The Session on screen, once its Host has listed what's in it. */
  session?: OpenSession;
  /** The Session to show, by key, or a Bot (`botSelection`), and the thread in it to bring to the front. */
  selected?: string;
  /** The Bot on screen, and its Session once the store shows it. */
  bot?: BotSummary;
  botSession?: OpenSession;
  /** Waiting work outside the current destination. */
  waiting: number;
  onOpenBotPage(): void;
  onNewBot(): void;
  reveal?: string;
  onRevealed(): void;
  onOpenSession(key?: string): void;
  /** Opens a tab from the list's Threads view: its Session, with that tab in front (WVE-231). */
  onOpenTab(tab: ThreadTab): void;
  /** The tab in front in the Session on screen, and the Session's own telling of it. */
  frontTab?: string;
  onFrontTab(key: string, tab: string): void;
  onOpenThread(key: string): void;
  /** A thread was started in a directory with no Session shown: its Session's, which it starts. */
  onCreated(thread: CreatedThread): void;
  onOpenHosts(): void;
  onNewSession(target?: NewSessionTarget): void;
  onAddProject(target?: AddProjectTarget): void;
  onCloneProject(target: CloneProjectTarget): void;
  onEndSession(session: SessionSummary): void;
  /** A Session ended with its last Block (WVE-228): it leaves the screen, unless another has taken it. */
  onSessionEnded(key: string): void;
};

function PhoneShell({ controller, sidebarView, sessions, session, selected, onOpenTab, onFrontTab, bot, botSession, waiting, onOpenBotPage, onNewBot, reveal, onRevealed, onOpenSession, onOpenThread, onCreated, onOpenHosts, onNewSession, onAddProject, onCloneProject, onEndSession, onSessionEnded }: ShellProps) {
  const back = () => onOpenSession(undefined);
  const leading = <BackButton count={waiting} onBack={back} />;
  const native = selectedNative(selected);
  const process = selectedProcess(selected);
  if (process) return <ProcessPane id={process} client={controller.model.native} leading={leading} />;
  if (native) return <NativeThread id={native} controller={controller} leading={leading} />;
  if (!selected) {
    return <SessionList controller={controller} sidebarView={sidebarView} sessions={sessions} onOpen={onOpenSession} onOpenTab={onOpenTab} onOpenBot={(id) => onOpenSession(botSelection(id))} onNewBot={onNewBot}
      onOpenHosts={onOpenHosts} onNewSession={onNewSession} onAddProject={onAddProject} onCloneProject={onCloneProject} onEndSession={onEndSession} />;
  }
  if (bot) {
    return (
      <BotView controller={controller} bot={bot} session={botSession} phone leading={leading} reveal={reveal} onRevealed={onRevealed}
        onOpenBot={onOpenBotPage} onOpenThread={onOpenThread} onCreated={onCreated} onBack={back} />
    );
  }
  if (!session) return <NoSession controller={controller} selected={selected} known={sessions.some(({ key }) => key === selected)} leading={leading} />;
  return (
    <SessionView key={session.key} controller={controller} session={session} members={membersOf(sessions, session.key)} phone leading={leading}
      reveal={reveal} onRevealed={onRevealed} onOpenThread={onOpenThread} onCreated={onCreated} onBack={back} onEnded={() => onSessionEnded(session.key)}
      onFrontTab={(tab) => onFrontTab(session.key, tab)} />
  );
}

function SplitShell({ controller, sidebarView, sessions, session, selected, frontTab, onOpenTab, onFrontTab, bot, botSession, waiting, onOpenBotPage, onNewBot, reveal, onRevealed, onOpenSession, onOpenThread, onCreated, onOpenHosts, onNewSession, onAddProject, onCloneProject, onEndSession, onSessionEnded }: ShellProps) {
  const native = selectedNative(selected);
  const process = selectedProcess(selected);
  const { setOpenMobile, toggleSidebar } = useSidebar();
  useCommand('sidebar.toggle', toggleSidebar);
  // The toggle is in the list's rail while the list shows, and in the Session's while it doesn't.
  const hidden = useSidebarHidden();
  const leading = hidden ? <SidebarToggle waiting={waiting} /> : undefined;
  const open = (key: string) => {
    onOpenSession(key);
    setOpenMobile(false);
  };
  return (
    <>
      {/* No line at its edge beside a Session, whose Blocks have edges: the resize handle shows one
          under the pointer and while it drags. Beside nothing, the line is what sets the list apart. */}
      <Sidebar collapsible='offcanvas' className={cn(Boolean(bot || session) && 'group-data-[side=left]:border-r-0')}>
        <SessionList controller={controller} sidebarView={sidebarView} sessions={sessions} selected={selected} selectedBot={selectedBot(selected)} onOpenHosts={onOpenHosts}
          onNewSession={(target) => { setOpenMobile(false); onNewSession(target); }}
          onAddProject={onAddProject} onCloneProject={onCloneProject} onEndSession={onEndSession} onOpen={open} frontTab={frontTab}
          onOpenTab={(tab) => { onOpenTab(tab); setOpenMobile(false); }} onOpenBot={(id) => open(botSelection(id))} onNewBot={() => { setOpenMobile(false); onNewBot(); }}
          leading={hidden ? undefined : <SidebarToggle waiting={waiting} />} />
      </Sidebar>
      <SidebarInset className='min-h-0 min-w-0 overflow-hidden'>
        {process ? <ProcessPane id={process} client={controller.model.native} leading={leading} />
          : native
          ? <NativeThread id={native} controller={controller} leading={leading} />
          : bot
          ? <BotView controller={controller} bot={bot} session={botSession} leading={leading} reveal={reveal} onRevealed={onRevealed}
              onOpenBot={onOpenBotPage} onOpenThread={onOpenThread} onCreated={onCreated} />
          : session
          ? <SessionView key={session.key} controller={controller} session={session} members={membersOf(sessions, session.key)} leading={leading}
              reveal={reveal} onRevealed={onRevealed} onOpenThread={onOpenThread} onCreated={onCreated} onEnded={() => onSessionEnded(session.key)}
      onFrontTab={(tab) => onFrontTab(session.key, tab)} />
          : <NoSession controller={controller} selected={selected} known={sessions.some(({ key }) => key === selected)} leading={leading}>
              <Home model={controller.model} />
            </NoSession>}
      </SidebarInset>
    </>
  );
}

/**
 * The app's layout (ADR 0031, WVE-203): the person's Sessions in a list, and one of them on
 * screen as tabs of Blocks. An iPhone stacks the list and a Session; an iPad, or anything wider,
 * shows the list as a sidebar beside the Session, as wide as its edge is dragged. Which follows
 * the device, not the window's width. Until the app is paired with the Dispatcher, or once the
 * Dispatcher revoked it, it shows the pairing screen instead.
 */
type AppShellProps = {
  notes?: Notes;
  push?: import('@/mac/push').PushPreference;
  controller: AppController;
  /** A `weave pair` link the app was opened with, for the person to confirm. */
  pairingOffer?: { url: string; code: string };
  onOfferShown?(): void;
  searchRequest?: SearchRequest;
  onSearchHandled?(): void;
};

export function AppShell(props: AppShellProps) {
  const { dispatcher, starting } = props.controller.model;
  const id = dispatcher?.status === 'revoked' ? undefined : dispatcher?.id;
  // Start-up may learn the Dispatcher after accepting a thread link. Retain that
  // request on first connection, then reset the entire navigation stack and all
  // open forms when an established pairing ends or is replaced.
  const [pairing, setPairing] = useState({ id, generation: 0 });
  if (pairing.id !== id) {
    setPairing({ id, generation: pairing.generation + (pairing.id ? 1 : 0) });
  }
  return <NoteLibrary notes={props.notes}>
    <WorkspaceShell key={pairing.generation} {...props} restore={pairing.generation === 0 && Boolean(starting || id)} />
  </NoteLibrary>;
}

const noThreads = () => () => {};
const noInventory = () => undefined;

function WorkspaceShell({ controller, push, pairingOffer, onOfferShown, searchRequest, onSearchHandled, restore }: AppShellProps & { restore: boolean }) {
  const phone = usePhoneLayout();
  const { model, actions } = controller;
  // The Session on screen: the controller's when it starts with one, as a fixture does, else the
  // one this device last showed.
  const [selected, setSelected] = useState<string | undefined>(() => restore ? model.session?.key ?? loadLastSession() : undefined);
  // The Sessions the Hosts keep, and the one on screen before its Host has made it.
  // A Session being started here shows before its Host has it: its first Block makes it.
  const [starting, setStarting] = useState<string>();
  const sessions = useMemo(() => sessionSummaries(model, { also: starting }), [model.threads, model.known, model.unread, model.bots, starting]);
  const [reveal, setReveal] = useState<string>();
  // The tab in front in the Session on screen, as it says, for the list's Threads view.
  const [front, setFront] = useState<{ key: string; tab: string }>();
  // A thread asked for before its Host listed it, as by the link the app was opened with.
  const [wanted, setWanted] = useState<{ key: string }>();
  const [hostsOpen, setHostsOpen] = useState(false);
  const [newSession, setNewSession] = useState<NewSessionTarget>();
  // Add Project, and whether New Session asked for it, so opens again with the Project it added.
  const [addProject, setAddProject] = useState<AddProjectTarget & { forSession?: boolean }>();
  // Clone Project, and whether New Session asked for it, so opens again with the cloned Host selected.
  const [cloneProject, setCloneProject] = useState<CloneProjectTarget & { forSession?: boolean }>();
  const [settings, setSettings] = useState(false);
  const [palette, setPalette] = useState<{ dispatcher?: string; query?: string }>();
  // The Session the person asked to end, until they confirm or don't.
  const [ending, setEnding] = useState<SessionSummary>();
  const [botPage, setBotPage] = useState(false);
  const [linksFor, setLinksFor] = useState<string>();
  const projectLinks = useProjectLinks(model.dispatcher?.id);
  const linkProject = model.projects?.find((project) => project.id === linksFor);
  const [newBot, setNewBot] = useState(false);
  const openHosts = () => setHostsOpen(true);
  const unpaired = !model.starting && (!model.dispatcher || model.dispatcher.status === 'revoked');
  // A Bot on screen is the Session at its home (WVE-178).
  const botId = selectedBot(selected);
  const bot = botId ? model.bots?.find(({ id }) => id === botId) : undefined;
  const botSessionAt = bot ? botSessionKey(bot, model.threads) : undefined;
  const showing = selectedNative(selected) || selectedProcess(selected) ? undefined : botId ? botSessionAt : selected;

  useEffect(() => saveLastSession(selected), [selected]);
  // Session switches within one pairing retain selected files in memory.
  const pairedWith = unpaired ? undefined : model.dispatcher?.id;
  useLayoutEffect(() => () => { if (pairedWith) forgetDraftAttachments(); }, [pairedWith]);
  useFirstPromptDrafts(pairedWith ? model.bots : undefined);
  // Again once the controller can show one: at launch the store isn't there yet when this first
  // runs, and the Session this device last showed would wait on it for good.
  useEffect(() => {
    actions.selectSession?.(showing);
  }, [showing, actions.selectSession, pairedWith]);
  useEffect(() => {
    if (!botId) setBotPage(false);
  }, [botId]);

  // Its Host names the Session's directory otherwise: the same Session, under that name.
  useEffect(() => {
    if (model.session?.movedFrom && model.session.movedFrom === selected) setSelected(model.session.key);
  }, [model.session?.movedFrom, model.session?.key, selected]);

  const inbox = useInboxNavigation(controller, (selection, block) => {
    setWanted(undefined);
    setBotPage(false);
    setSelected(selection);
    setReveal(block ? blockReveal(block) : undefined);
  });
  const openInbox = (id: string) => {
    setWanted(undefined);
    setReveal(undefined);
    inbox.open(id);
  };
  const select = (key?: string) => {
    inbox.dismiss();
    setWanted(undefined);
    setReveal(undefined);
    setSelected(key);
  };
  // A direct navigation that cannot resolve reports back to its caller. Never leave
  // a delayed jump armed after the person has dismissed the relationship sheet.
  const openThread = (key: string) => {
    const place = threadDestination(model, sessions, key);
    if (!place) return false;
    select(place.selection);
    setReveal(place.reveal);
    return true;
  };
  useOpenThreadRequests((key) => {
    if (!unpaired && !pairingOffer && !modalOpen()) {
      inbox.dismiss();
      setWanted({ key });
    }
  }, (id) => {
    if (!unpaired && !pairingOffer && !modalOpen()) openInbox(id);
  });
  useEffect(() => {
    if (!wanted) return;
    // A link or notification may have waited for its thread to be listed.
    // Don't replace a form opened in the meantime, or queue it for later.
    if (unpaired || pairingOffer || modalOpen()) {
      setWanted(undefined);
      return;
    }
    // A native link only selects a view. The paired Dispatcher still
    // verifies the opaque ID before returning any history.
    if (selectedNative(wanted.key)) {
      if (model.native) {
        setSelected(wanted.key);
        setReveal(undefined);
        setWanted(undefined);
      }
      return;
    }
    const place = threadDestination(model, sessions, wanted.key);
    if (!place) return;
    setSelected(place.selection);
    setReveal(place.reveal);
    setWanted(undefined);
  }, [wanted, sessions, model.native, model.bots, model.known, model.session, unpaired, pairingOffer]);
  const created = (thread: CreatedThread) => {
    setStarting(thread.sessionKey);
    select(thread.sessionKey);
    setReveal(thread.key);
  };
  /** A Session started with a terminal: its first Block shows it, which makes the Session. */
  const started = (terminal: StartedTerminal) => {
    setStarting(terminal.sessionKey);
    select(terminal.sessionKey);
    setReveal(terminalReveal(terminal.id));
  };
  /**
   * A thread a Bot started elsewhere, given a Block in its directory's Session, which is made if
   * there's none: the Host counts it the Session's, and the Session places it as any Block.
   */
  const bringIn = (thread: ThreadSummary) => {
    setBotPage(false);
    const listed = sessionWith(sessions, thread.key);
    const key = listed?.key ?? sessionKey(thread.hostId, threadDirectories(model.threads, model.known ?? []).get(thread.key) ?? threadDirectory(thread));
    if (!listed) {
      actions.addToSession?.(key, { threads: [thread.threadId], terminals: [] });
      setStarting(key);
    }
    select(key);
    setReveal(thread.key);
  };
  const removed = (gone: BotSummary) => {
    setBotPage(false);
    // Its Session is an ordinary one now, under its Host, if one was made.
    const key = botSessionKey(gone, model.threads);
    setSelected(key && model.known?.some((known) => sessionKey(known.hostId, known.directory) === key) ? key : undefined);
  };
  /**
   * A matching title or an unanswered request takes precedence over the remembered Block,
   * even if another Block in the same tab already has the keyboard.
   */
  const openTab = (tab: ThreadTab) => {
    const focused = loadView(tab.session.key).focus[tab.tabId];
    select(tab.session.key);
    if (tab.focusThread) setReveal(tab.focusThread);
    else if (tab.session.key !== selected || tab.tabId !== front?.tab) {
      setReveal((tab.blocks.find(({ id }) => id === focused) ?? tab.blocks[0])?.thread);
    }
  };
  useEffect(() => {
    if (starting && (selected !== starting || model.known?.some(({ hostId, directory }) => sessionKey(hostId, directory) === starting))) {
      setStarting(undefined);
    }
  }, [starting, selected, model.known]);

  useEffect(() => {
    if (!pairingOffer || model.starting) return;
    if (!unpaired) setHostsOpen(true);
    onOfferShown?.();
  }, [pairingOffer, model.starting, unpaired, onOfferShown]);

  useEffect(() => {
    if (!searchRequest || model.starting) return;
    // Don't replace a pairing offer, another search or a form the person is editing.
    // Drop the request here so it cannot pop up later against a different pairing.
    if (pairedWith && !pairingOffer && !modalOpen()) {
      setPalette({ dispatcher: pairedWith, query: searchRequest.query });
    }
    onSearchHandled?.();
  }, [searchRequest, model.starting, pairedWith, pairingOffer, onSearchHandled]);
  useEffect(() => {
    if (palette && palette.dispatcher !== pairedWith) setPalette(undefined);
  }, [palette, pairedWith]);

  // On the Mac the menu bar has the keys; elsewhere a hardware keyboard's reach the page.
  const notes = useNoteIndex();
  const localSearch = unpaired && !!notes && !pairingOffer;
  useCommandKeys(platform().keys === 'page' && (!unpaired || localSearch));
  useEffect(() => { if (palette) notes?.refresh(); }, [palette, notes?.refresh]);
  const independent = useSyncExternalStore(model.native?.subscribe ?? noThreads, model.native?.ids ?? noInventory);
  const ordered = useMemo(() => {
    const view = sessionListView(sessions, model.hosts, model.projects);
    return [
      ...(independent ?? []).map(selection),
      ...(model.bots ?? []).map(({ id }) => botSelection(id)),
      ...view.projects.flatMap(({ sessions: under }) => under.map(({ session }) => session.key)),
      ...view.hosts.flatMap(({ sessions: under }) => under.map(({ key }) => key)),
    ];
  }, [sessions, model.hosts, model.projects, model.bots, independent]);
  const step = (by: number) => {
    if (ordered.length === 0) return;
    const at = selected ? ordered.indexOf(selected) : -1;
    select(ordered[at < 0 ? (by > 0 ? 0 : ordered.length - 1) : (at + by + ordered.length) % ordered.length]);
  };
  const canStart = model.hosts.some(({ status }) => status === 'connected');
  useCommand('session.next', () => step(1), !unpaired && ordered.length > 1);
  useCommand('session.previous', () => step(-1), !unpaired && ordered.length > 1);
  useCommand('session.new', () => setNewSession({}), !unpaired && canStart);
  useCommand('project.add', () => setAddProject({}), !unpaired && canStart && Boolean(model.canManageProjects && actions.addProject));
  // The Session on screen, where its Host keeps it and closes what's in it when it ends.
  const current = sessions.find(({ key }) => key === selected);
  const currentHost = current ? model.hosts.find(({ id }) => id === current.hostId) : undefined;
  const gitHere = current?.git && currentHost?.status === 'connected' && currentHost.canWorktree;
  const canWorktree = model.hosts.some((host) => host.status === 'connected' && host.canWorktree);
  useCommand('worktree.new', () => {
    setNewSession(gitHere && current?.git
      ? worktreeTarget(model.projects, current.hostId, current.git.repo)
      : { newWorktree: true });
  }, !unpaired && canWorktree);
  const endable = Boolean(current && currentHost?.status === 'connected' && currentHost.canEndSessions
    && model.known?.some((known) => known.hostId === current.hostId && known.directory === current.directory));
  useCommand('session.end', () => setEnding(current), !unpaired && endable);
  // With a Session on screen, a new thread starts in it: the Session's own command.
  const [pickNative, showPicker] = useState(false);
  type Target = { pairing?:string; project?:CloudProject };
  const [filesFor, showFiles] = useState<Target>();
  const [processFor, showProcesses] = useState<Target>();
  const [projectsFor, showProjects] = useState<{pairing?:string; id?:string}>();
  const cloud=useProjects(model.native);
  const context=cloud?.threads.get(selectedNative(selected)??'');
  const service = useSyncExternalStore(model.native?.subscribeService ?? noThreads, model.native?.service ?? noInventory);
  useCommand('projects.open',()=>showProjects({pairing:pairedWith,id:context?.id}),!!pairedWith&&!!service?.projects);
  useCommand('tree.open', () => {
    if(service?.projects && !context) showProjects({pairing:pairedWith});
    else showFiles({pairing:pairedWith,project:context});
  }, !!pairedWith && !!service?.tree);
  useCommand('process.open', () => showProcesses({pairing:pairedWith,project:context}), !!pairedWith && !showing && !!service?.compute);
  useEffect(() => {
    if (filesFor?.pairing !== pairedWith) showFiles(undefined);
    if (processFor?.pairing !== pairedWith) showProcesses(undefined);
    if (projectsFor?.pairing !== pairedWith) showProjects(undefined);
  }, [pairedWith, filesFor, processFor,projectsFor]);
  useCommand('thread.new', () => model.native ? showPicker(true) : setNewSession({}),
    !unpaired && (model.native ? !showing : canStart && model.session?.key !== showing));
  const workspace = useWorkspaceNavigation(model, sessions, selected, {
    block: (key, id) => { select(key); setReveal(blockReveal(id)); },
    cloudProject:id=>showProjects({pairing:pairedWith,id}),
    select, reveal: openThread, start: setNewSession, links: setLinksFor, connections: openHosts,
    search: (query) => setPalette({ dispatcher: pairedWith, query }),
    manageBot: (key) => { select(key); setBotPage(true); },
  }, projectLinks.links, openInbox, !!palette);
  useSessionHistory(selected, [...ordered, ...workspace.work.filter(item => item.kind === 'Process').map(item => item.key)], select);
  useCommand('palette.open', () => setPalette({ dispatcher: pairedWith }), !unpaired || localSearch);
  useCommand('settings.open', () => setSettings(true), !unpaired);
  useCommand('connections.open', openHosts, !unpaired);
  const sidebarView = useSidebarView();
  const [sidebar, changeSidebar] = sidebarView;
  useCommand('home.open', () => {
    if (phone) changeSidebar((current) => ({ ...current, view: 'home' }));
    select();
  }, !unpaired && (!!selected || (phone && sidebar.view !== 'home' && (model.hosts.length > 0 || !!model.native))));
  useCommand('bot.new', () => setNewBot(true), !unpaired && (!!model.native?.managed || (canStart && !!model.canAddBots && !!actions.addBot)));

  const quickMenu = useQuickMenu(platform().quickMenu, {
    paired: !model.starting && !unpaired, waiting: workspace.waiting.length, canStart, canWorktree,
  });

  if (unpaired) return <WorkspaceContext.Provider value={workspace}>
    <PairingScreen controller={controller} offer={pairingOffer} />
    {localSearch && palette && !palette.dispatcher &&
      <CommandPalette open localOnly onOpenChange={next => { if (!next) setPalette(undefined); }} />}
  </WorkspaceContext.Provider>;
  // Only a Session there is shows: one this device last showed may have ended since.
  const shown = model.session?.key === selected && sessions.some(({ key }) => key === selected) ? model.session : undefined;
  const shell: ShellProps = {
    controller,
    sidebarView,
    sessions,
    session: shown,
    selected,
    bot,
    botSession: bot && botSessionAt && model.session?.key === botSessionAt ? model.session : undefined,
    waiting: waitingSessions(sessions, selected) + waitingBots(model.bots, botId) +
      workspace.waiting.filter(item => item.kind === 'Thread' && item.native && item.key !== selected).length,
    onOpenBotPage: () => setBotPage(true),
    onNewBot: () => setNewBot(true),
    reveal: shown || (bot && botSessionAt === model.session?.key) ? reveal : undefined,
    onRevealed: () => setReveal(undefined),
    onOpenSession: select,
    onOpenTab: openTab,
    frontTab: front && front.key === selected ? front.tab : undefined,
    onFrontTab: (key, tab) => setFront((current) => current?.key === key && current.tab === tab ? current : { key, tab }),
    onOpenThread: openThread,
    onCreated: created,
    onOpenHosts: openHosts,
    onNewSession: (target) => setNewSession(target ?? {}),
    onAddProject: (target) => setAddProject(target ?? {}),
    onCloneProject: (target) => setCloneProject(target),
    onEndSession: setEnding,
    onSessionEnded: (key) => setSelected((current) => current === key ? undefined : current),
  };
  return (
    <InboxContext.Provider value={inbox.context}>
    <WorkspaceContext.Provider value={workspace}>
    <ResizableSidebarProvider keyboardShortcut={false} className='h-(--app-height) min-h-0' cookieName={false} data-layout={phone ? 'phone' : 'split'}>
      {pairedWith && projectsFor?.pairing===pairedWith && model.native && <CloudProjectsDialog key={pairedWith} client={model.native} initial={projectsFor.id}
        onThread={id=>{showProjects(undefined);select(selection(id));}} onClose={()=>showProjects(undefined)}
        onFiles={project=>{showProjects(undefined);showFiles({pairing:pairedWith,project});}}
        onProcess={project=>{showProjects(undefined);showProcesses({pairing:pairedWith,project});}} />}
      {pairedWith && filesFor?.pairing === pairedWith && model.native && <WorkingTreeDialog key={pairedWith+'/'+(filesFor.project?.id??'')} project={filesFor.project} files={filesFor.project ? model.native.projects.files(filesFor.project.id) : model.native.files}
        download={service?.download ? model.native.download : undefined}
        onClose={() => showFiles(undefined)} />}
      {pairedWith && processFor?.pairing === pairedWith && model.native && <ProcessPicker key={pairedWith} project={processFor.project} client={model.native}
        onClose={() => showProcesses(undefined)} onPick={id => { showProcesses(undefined); select(processSelection(id)); }} />}
      {pickNative && model.native && <NativePicker client={model.native} onClose={() => showPicker(false)}
        onPick={(id) => { showPicker(false); select(selection(id)); }} />}
      {phone ? <PhoneShell {...shell} /> : <SplitShell {...shell} />}
      {inbox.dialog}
      <WaitingBanner controller={controller} onOpen={openThread} />
      <HostsDialog controller={controller} open={hostsOpen} onOpenChange={setHostsOpen} offer={model.starting ? undefined : pairingOffer} />
      <NewSessionDialog controller={controller} sessions={sessions} target={newSession} onCreated={created} onStarted={started}
        suspended={addProject?.forSession || cloneProject?.forSession}
        onAddProject={() => setAddProject({ forSession: true })}
        onCloneProject={(target) => setCloneProject({ ...target, forSession: true })}
        onClose={() => setNewSession(undefined)} />
      <AddProjectDialog controller={controller} target={addProject} onClose={() => setAddProject(undefined)}
        onAdded={(project) => { if (addProject?.forSession) setNewSession({ projectId: project.id }); }} />
      <CloneProjectDialog controller={controller} target={cloneProject} onClose={() => setCloneProject(undefined)}
        onCloned={({ project, location }) => { if (cloneProject?.forSession) setNewSession({ projectId: project.id, hostId: location.hostId }); }} />
      <EndSessionDialog controller={controller} session={ending} onClose={() => setEnding(undefined)}
        onEnded={(key) => { if (key === selected) setSelected(undefined); }} />
      <SettingsDialog controller={controller} push={push} open={settings} onOpenChange={setSettings} quickMenu={quickMenu} />
      {linkProject && <ProjectLinksDialog key={linkProject.id} project={linkProject} store={projectLinks} onClose={() => setLinksFor(undefined)} />}
      {palette && palette.dispatcher === pairedWith && (
        <CommandPalette open linkedQuery={palette.query} onOpenChange={(next) => { if (!next) setPalette(undefined); }} />
      )}
      <BotPage controller={controller} bot={bot} open={botPage && bot !== undefined} onOpenChange={setBotPage} phone={phone}
        onOpenThread={openThread} onBringIn={bringIn} onRemoved={removed} />
      {model.native?.managed
        ? newBot && <NewNamedThread client={model.native} onClose={() => setNewBot(false)}
            onPick={(id) => { setNewBot(false); select(selection(id)); }} />
        : <NewBotDialog controller={controller} open={newBot} onClose={() => setNewBot(false)} onAdded={(added) => setSelected(botSelection(added.id))} />}
    </ResizableSidebarProvider>
    </WorkspaceContext.Provider>
    </InboxContext.Provider>
  );
}
