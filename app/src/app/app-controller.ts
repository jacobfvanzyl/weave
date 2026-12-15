import type { CreateDurableThreadRequest, DurableThread, ThreadPlacements, InboxItem, BotColor, CreateElicitationResponse, McpServerStatus, Missed, OccurrenceState, PermissionPolicy, ProgramStatus, ScreenWindow, SessionBlock, SessionLayout, TextResourceContents, TurnState } from '@/host/protocol';
import type { AcpTranscript } from '@/chat/acp-transcript';
import type { PreviewFileResponse, PreviewRead, ReviewResponse, ReviewSource, Visual } from '@/host/protocol';
import type { StreamSocket } from '@/terminal/web/stream';
import type { ScreenLayers } from '@/screen/layer';
import type { DecoderFactory } from '@/screen/player';

/**
 * The connection to the Dispatcher's API, through which the app lists the person's Hosts and
 * reaches each (ADR 0030). `reconnecting` can't reach it now and keeps trying; `refused` (it
 * refused this device) and `revoked` (it revoked this device, which forgot the pairing) have to
 * pair again; `incompatible` shares no version of its API with this app.
 */
export type DispatcherStatus = 'connecting' | 'connected' | 'reconnecting' | 'refused' | 'revoked' | 'incompatible';

/** The Dispatcher this device is paired with: its only pairing. */
export type DispatcherSummary = {
  /** Its own id (`dispatcher/hello` `id`). */
  id: string;
  /** What it calls itself: its computer's name. */
  name: string;
  url: string;
  status: DispatcherStatus;
  error?: string;
};

/**
 * A Host's connection, which the Dispatcher carries. `unreachable` is a Host the Dispatcher
 * can't reach now, its error saying why, which comes back once the Dispatcher lists it
 * connected; `disconnected` isn't tried again until the person asks; `incompatible` shares no
 * protocol version with this app.
 */
export type HostStatus = 'connecting' | 'connected' | 'reconnecting' | 'unreachable' | 'disconnected' | 'incompatible';

/** One of the person's Hosts, as the Dispatcher lists it. */
export type HostSummary = {
  /** The Host's own id (`host/hello` `host.id`). */
  id: string;
  /** What the Dispatcher calls it: its computer's name, as it joined. */
  name: string;
  status: HostStatus;
  /** Why it isn't connected. */
  error?: string;
  /** Whether it lists entries (`files/list`), for choosing directories and completing paths. */
  canBrowse?: boolean;
  /** An attached Thread can inspect a path and request its contents on this Host. */
  canPreview?: boolean;
  canReviewGit?: boolean;
  /** The Host publishes individual human requests to the Dispatcher. */
  reportsRequests?: boolean;
  /** Whether it renames threads (`thread/rename`). */
  canRename?: boolean;
  /** The Dispatcher and this Host both support remote Thread views. */
  canViewThreads?: boolean;
  /** Whether it lists, makes and removes git worktrees (`worktrees`). */
  canWorktree?: boolean;
  /** Searchable Git refs and explicit fresh origin bases (`worktree_bases`). */
  canListBases?: boolean;
  /** Whether it has terminals to show beside a thread (`terminals`). */
  canTerminals?: boolean;
  /** Whether ending a Session there closes what's in it (`sessionsEnd`): the app ends none on a Host from before that. */
  canEndSessions?: boolean;
  /** Whether it can clone a git repository (`repos_clone`). */
  canClone?: boolean;
  /** Configured default parent directory for cloning Projects (`[host] projects_root`), if set. */
  projectsRoot?: string;
  /** Whether it shows its computer's windows (`screens`, WVE-236): a Host on a Mac with `weave-screen`. */
  canScreens?: boolean;
  /** The Host supports screens, but this viewer cannot receive a stream. Permission checks still work. */
  screenIssue?: string;
  /** Whether it moves a window onto a display of its own when its Block asks (`screens_display`). */
  canScreenDisplays?: boolean;
  /** A window can stay on its own display for a Session even without viewers. */
  canAppWindows?: boolean;
  /** A shared Virtual Desktop, isolated from the physical display (screens_desktop). */
  canScreenDesktop?: boolean;
  /** Whether it passes clicks, scrolls, keys and text from a screen Block to its window (`screens_input`). */
  canScreenInput?: boolean;
};

/** Where in a git repository a thread's directory is. */
export type ThreadGit = {
  /** The repository, by its primary worktree. */
  repo: string;
  /** The worktree the directory is in: the primary one or another. */
  worktree: string;
  /** None when its HEAD is detached. */
  branch?: string;
};

/** One of a repository's worktrees, as `worktrees/list` gives it. */
export type WorktreeSummary = {
  path: string;
  /** None when its HEAD is detached. */
  branch?: string;
  /** None before the first commit. */
  head?: string;
  /** The repository's own checkout, which can't be removed. */
  primary: boolean;
  /** Staged, unstaged or untracked changes. */
  changes: boolean;
  /** The ids of the threads the Host has in it. */
  threads: string[];
};

export type BranchRef = {
  name: string;
  remote?: string;
  head: string;
  /** For a local ref, the actual remote and branch it tracks, where configured. */
  fetch?: { remote: string; name: string };
};
export type WorktreeBases = { branches: BranchRef[]; nextCursor?: number; hasOrigin: boolean };
export type ListBases = { hostId: string; repo: string; query?: string; cursor?: number };
export type NewCheckout = { hostId: string; repo: string; branch: string; base?: string; fetchFrom?: string; requireLocal?: boolean };

/** A git repository on a Host's computer and its worktrees. */
export type RepositoryListing = {
  /** Its primary worktree. */
  repo: string;
  /** Its remote as a host and path, such as `github.com/owner/name`, when it has one. */
  remote?: string;
  /** The branch new worktrees start from unless told otherwise. */
  defaultBranch?: string;
  /** The primary worktree first. */
  worktrees: WorktreeSummary[];
};

/** What removing a worktree did: removed it, or left it because it has changes only `force` discards. */
export type WorktreeRemoval =
  | { outcome: 'removed'; branch?: string; branchDeleted: boolean }
  | { outcome: 'hasChanges' };

/** A directory on a Host's computer and the names in it, as `files/list` gives them. */
export type DirectoryListing = {
  /** Absolute on the Host's computer. */
  path: string;
  /** None at the root. */
  parent?: string;
  /** The Host user's home directory, which paths under it show as `~`. */
  home: string;
  /** The names of the directories in it, in the Host's order. */
  directories: string[];
  /** Ordinary file names for prompt completion. Never file contents. */
  files?: string[];
  /** The Host listed only so many of its entries. */
  truncated: boolean;
};

export type ThreadActivity = 'idle' | 'running' | 'waiting';

/** One row of the thread list: a thread on one of the person's Hosts. */
export type ThreadSummary = {
  /** Unique across Hosts: `${hostId}/${threadId}`. */
  key: string;
  hostId: string;
  threadId: string;
  title?: string;
  agentId: string;
  agentName: string;
  cwd: string;
  /** Where in a git repository `cwd` is; none outside one. */
  git?: ThreadGit;
  state: 'open' | 'suspended' | 'closed';
  /** Open threads only. */
  activity?: ThreadActivity;
  /** Clients attached now, this one included. */
  clients: number;
  headless: boolean;
  lastActivityAt?: number;
  /** A single-line preview of the agent's last message in the thread (WVE-265). */
  lastMessage?: string;
  /** When the agent last produced a message in the thread (WVE-265). */
  lastMessageAt?: number;
  /** What the thread waits on, for the banner, while its activity is `waiting`. */
  waitingOn?: string;
  /** The thread whose agent started it: its key, when this device lists it, and how to name it. */
  startedBy?: { key: string; label: string };
  /** The thread its work goes on in, its successor (WVE-168): its key, and how to name it. */
  continuedIn?: { key: string; label: string };
};

export type AgentChoice = { id: string; name: string };

/** A photo for a prompt, downscaled and base64-encoded. */
export type PromptImage = { mimeType: string; data: string; name?: string };

/** Prepared for the agent in the same order the person picked the files. */
export type PromptAttachment = PromptImage | { resource: TextResourceContents };

/**
 * A message waiting to go: queued behind the running turn, or with `steering` on its way into it.
 * `origin` names the client that queued it, when it isn't this device.
 */
export type QueuedPrompt = { id: string; text: string; attachments?: PromptAttachment[]; steering?: boolean; origin?: string };

/** A newer version of a thread's agent than the one it runs. */
export type AgentUpdateNotice = {
  agentId: string;
  /** What's updated, as people know it: the preset's package or the registry agent's name. */
  name: string;
  running: string;
  latest: string;
  /**
   * The version the Host's new threads of the agent launch, when it isn't the one this thread
   * runs: the agent was updated on the Host, and Move takes the thread there.
   */
  available?: string;
  /** No first prompt yet. The Host starts the new agent with a fresh ACP session in this thread. */
  blank?: boolean;
};

/**
 * A terminal on a Host's computer (ADR 0022). It belongs to a worktree, or to a directory outside
 * a repository, rather than to a thread, and lasts until its shell exits. `openedFrom`, `command`
 * and `programStatus` are weave's, which another owner (a Rex block) may not report.
 */
export type TerminalSummary = {
  id: string;
  /** The worktree it belongs to, or its directory outside a repository. */
  scope: string;
  /** The person's name for it. */
  label?: string;
  /** What the program titled it. */
  title?: string;
  /** The directory the shell last reported. */
  pwd?: string;
  /** The thread it was opened from, by id, which puts it in front by default. */
  openedFrom?: string;
  /** The foreground process: the shell, or the command it runs. */
  process?: string;
  size: { cols: number; rows: number };
  /** Whether a command runs, which, and how the last one ended. */
  command?: { running: boolean; command?: string; exitCode?: number };
  /** The program's status (OSC 7501), the root record first. */
  programStatus?: ProgramStatus[];
  startedAt: number;
};

/**
 * Where a terminal's stream is, and a ticket for it, good once and for a little while. The
 * Dispatcher carries the stream as it carries the Host's connection (ADR 0030): the native
 * terminal proves the device with the key `keyId` names and names the Host, then opens the stream
 * with the ticket, which is this device's. On the Mac the app's core has done that already, or
 * reached this Mac's Host on its socket: `url` is the stream itself, good once, and there's
 * nothing to carry (ADR 0032, WVE-205).
 */
export type TerminalTicket = {
  /** The Dispatcher's WebSocket, or on the Mac one its core offers for this stream alone. */
  url: string;
  ticket: string;
  carry?: { dispatcherId: string; deviceId: string; keyId: string; host: string };
};

/** Where a window's stream is, and a ticket for it, good once and for half a minute (WVE-236). */
export type ScreenTicket = {
  /** A WebSocket the app's core offers for this stream alone. */
  url: string;
  ticket: string;
  /**
   * The core's layers, where the window may be drawn from its surfaces instead of decoded (the
   * local path): on the Mac, for its own Host, when that Host hands surfaces over.
   */
  layers?: ScreenLayers;
};

/** The thread on screen. */
export type OpenThread = {
  key: string;
  transcript: AcpTranscript;
  /** The Host has opened this thread for this connection, even if other clients were already in it. */
  attached: boolean;
  /** Whether Send steers the running turn; otherwise it queues. */
  canSteer: boolean;
  queued: QueuedPrompt[];
  /**
   * The Host's queue waits rather than start the next turn: after a cancelled or failed turn, or
   * a Host restart. Sending a message, or `resumeQueue`, starts it again.
   */
  queuePaused?: boolean;
  /** Whether the agent takes images in prompts. */
  canAttachImages?: boolean;
  /** Whether the agent accepts embedded text resources in prompts. */
  canAttachTextFiles?: boolean;
  /** A newer version of its agent is out. */
  update?: AgentUpdateNotice;
  /** `updateAgent` is checking that the newest version starts, before the thread moves there. */
  updating?: boolean;
  /** `thread/reopen` is moving it to the version its agent's new threads launch. */
  reopening?: boolean;
  /** Its history is still replaying as it opens; the transcript shows once it's in. */
  loading?: boolean;
  /**
   * The MCP servers its agent was given, as the Host reports them (`mcpServers`): weave's own
   * first, then the Host's config's. None from a Host that doesn't report them.
   */
  mcpServers?: McpServerStatus[];
};

/** One directory on one Host, and what's in it (ADR 0031): what the sidebar lists. */
export type SessionSummary = {
  key: string;
  hostId: string;
  /** Its directory: a repository's worktree, or a directory outside one. */
  directory: string;
  /** Its repository's name, or its directory's. */
  name: string;
  /** Where in a repository it is, when it's a worktree of one. */
  git?: { repo: string; branch?: string };
  /** Its threads, by key, the most recently active first. */
  threads: string[];
  /** How many of its threads wait on the person, and how many run a turn. */
  waiting: number;
  running: number;
  /** A thread in it changed since the person last saw it. */
  unread: boolean;
  lastActivityAt?: number;
};

/** One of the person's Projects, as the Dispatcher keeps it (WVE-189): where it is on each Host. */
export type ProjectSummary = {
  id: string;
  name: string;
  /** A repository, or a directory outside one; unknown from a list kept before the app read it. */
  kind?: ProjectKind;
  /** A git Project's repository's remote, by which a clone on another Host may join it. */
  remote?: string;
  /** The token credential attached for git HTTPS access, when one is configured. */
  gitCredential?: string;
  /** At most one for each Host: a repository's primary worktree, or a directory. */
  locations: { hostId: string; path: string }[];
};

export type ProjectKind = 'git' | 'directory';

/** Where a Project is on one Host, as the Dispatcher is told of it. */
export type ProjectLocation = { hostId: string; path: string; kind: ProjectKind; remote?: string };

/** What `updateProject` changes, in this order and all or none: its name, a Host's location gone, a location added. */
export type ProjectChange = { name?: string; removeHost?: string; add?: ProjectLocation };

export type CloneProjectProtocol = 'https' | 'ssh';

/** Live progress reported while `projects/clone` runs on a Host (WVE-217). */
export type CloneProjectProgress = { phase?: string; percent?: number; message: string };

export type CloneProjectInput = {
  projectId: string;
  hostId: string;
  path?: string;
  protocol?: CloneProjectProtocol;
  url?: string;
  cloneId?: string;
  onProgress?(progress: CloneProjectProgress): void;
};

export type ClonedProject = { project: ProjectSummary; location: { hostId: string; path: string } };

/** A Session's directory on its Host, as the Host lists it, with or without a layout it keeps. */
export type KnownSession = {
  hostId: string;
  directory: string;
  git?: { repo: string; branch?: string };
  /** Its threads, by id, as of when its Host last said: those given a Block in it, and those they started. */
  threads: string[];
  /** Its terminals' ids, likewise. */
  terminals?: string[];
  /**
   * Its Host keeps what's its own (`sessions/add`). One from before that counts every thread in
   * the directory, and the app places them there itself.
   */
  keepsOwn?: boolean;
  updatedAt?: number;
  /**
   * Its tabs of Blocks, as this device would show them (WVE-231): what its Host keeps, with the
   * changes still to save. None before anyone gave it a Block.
   */
  layout?: SessionLayout;
};

/** The Session on screen: its layout as every device sees it, and its directory's terminals. */
export type OpenSession = {
  key: string;
  hostId: string;
  directory: string;
  /** Its tabs of Blocks: as its Host keeps it, or an empty tab before anyone gave it a Block. */
  layout: SessionLayout;
  /**
   * The threads and terminals its Host counts as its own, by id: none on a Host from before it
   * kept that, where everything in the directory is the Session's.
   */
  own?: { threads: string[]; terminals: string[] };
  /** Whether its Host keeps this layout yet. */
  saved: boolean;
  /**
   * The key it was asked for by, when its Host names its directory otherwise, as for one reached
   * through a symbolic link: it's the same Session, under the Host's name for it from now on.
   */
  movedFrom?: string;
  /** Its directory's terminals, kept up to date; none until its Host lists them, or on a Host without them. */
  terminals?: TerminalSummary[];
};

/** A change to a Session's layout, which may be made again on a newer one another device saved. */
export type LayoutChange = (layout: SessionLayout) => SessionLayout;

/** What a Bot's current thread is doing, as the Dispatcher last saw it on the Bot's Host. */
export type BotState = 'working' | 'needsYou' | 'idle';

/**
 * A Bot (ADR 0028, WVE-118): a named assistant the Dispatcher keeps, whose work goes on in one
 * thread at a time, in its home on the one Host it names. The app shows it as a Session of its
 * own, at its home (WVE-178).
 */
export type BotSummary = {
  id: string;
  name: string;
  /** Its avatar (WVE-223): an emoji, and the colour it's drawn on, each there once given. */
  emoji?: string;
  color?: BotColor;
  agentId: string;
  hostId: string;
  /** What the Dispatcher calls its Host now. */
  hostName: string;
  /** Whether the Dispatcher is connected to its Host now. */
  connected: boolean;
  /** Its home on its Host: absolute there, or from an older Dispatcher maybe `~/…`. */
  home: string;
  policy: PermissionPolicy;
  /** The mode its new threads start in; the agent's own when none. */
  mode?: string;
  /** `HH:MM` in `zone`: a new thread daily then, when set. */
  newThreadAt?: string;
  zone: string;
  /** How long a request may wait for the person before its schedules pause, in milliseconds. */
  pauseAfter: number;
  /** Its current thread, by id on its Host; none until its first prompt starts one. */
  thread?: string;
  /** Every thread it has had, oldest first, the current one last. */
  threads: { threadId: string; startedAt: number; endedAt?: number }[];
  state: BotState;
  waitingSince?: number;
  /** Why its schedules are paused, while they are. */
  paused?: string;
  /** A new thread is being started. */
  startingThread?: boolean;
  /** The Bot that made it, when one did, and that Bot's name while it's there. */
  createdBy?: string;
  createdByName?: string;
  /** A single-line preview of its last message (WVE-265). */
  lastMessage?: string;
  /** When it last produced a message (WVE-265). */
  lastMessageAt?: number;
  /** When the person last read it, synced across devices via the Dispatcher (WVE-265). */
  lastReadAt?: number;
  createdAt: number;
  updatedAt: number;
};

/** What `updateBot` changes: what's given. `mode`, `newThreadAt`, `emoji` and `color` are cleared with `null`. */
export type BotChange = {
  name?: string;
  emoji?: string | null;
  color?: BotColor | null;
  policy?: PermissionPolicy;
  mode?: string | null;
  newThreadAt?: string | null;
  zone?: string;
  pauseAfter?: number;
};

/** One run of a schedule, including attempts skipped before the Host got a prompt. */
export type ScheduleRun = {
  id: string;
  at: number;
  state: OccurrenceState;
  /** The thread that accepted the prompt, once the Host reports it. */
  threadId?: string;
  outcome?: TurnState;
  why?: string;
  manual?: boolean;
  late?: boolean;
};

/** A Bot supplies its own Host, agent and policy. The person chooses one time or a recurrence. */
export type NewBotSchedule = {
  name: string;
  prompt: string;
  zone: string;
  missed: Missed;
} & ({ at: number; cron?: never } | { cron: string; at?: never });

/** One of a Bot's schedules, or a wake-up it asked for, as the Dispatcher lists it. */
export type ScheduleSummary = {
  id: string;
  name: string;
  /** The Bot asked for it itself (`wake_me`): a one-off. */
  wakeUp: boolean;
  /** Its cron expression; empty for a one-off. */
  cron: string;
  /** A one-off's time. */
  at?: number;
  zone: string;
  /** What it prompts, as text. */
  prompt: string;
  /** Whether to catch up on the latest missed run. */
  missed: Missed;
  /** Why it's paused, when it is. */
  paused?: string;
  /** When it next runs, as people read it, unless it's paused or done. */
  next?: string;
  nextAt?: number;
  /** Its latest occurrence: how it stands, and why it was skipped or failed. */
  last?: ScheduleRun;
};

/** What can be done to a schedule from a Bot's page. */
export type ScheduleAction = 'pause' | 'resume' | 'run' | 'remove';

export type AppModel = {
  /** Loading the pairing, before anything is known. */
  starting?: boolean;
  /** None until this device pairs with the Dispatcher, which the app asks for first. */
  dispatcher?: DispatcherSummary;
  native?: import('@/host/native-threads').NativeThreads;
  /** Last known outstanding questions, scoped to this pairing. */
  canRegisterPush?: boolean;
  inbox?: import('@/host/inbox').InboxSnapshot;
  /** In the Dispatcher's order; the last it listed while it can't be reached. */
  hosts: HostSummary[];
  /** Only visible Durable views have routes. They cannot own directories or Sessions. */
  durableRoutes?: HostSummary[];
  canPlaceDurable?: boolean;
  threads: ThreadSummary[];
  /** The agents each Host offers, by Host id. */
  agents: Record<string, AgentChoice[]>;
  /** The person's Projects; none without the Dispatcher, or from one that keeps none. */
  projects?: ProjectSummary[];
  /** The Dispatcher keeps Projects and can be asked now, so the app adds and changes them (WVE-220). */
  canManageProjects?: boolean;
  /** The Dispatcher supports `projects/clone` (WVE-217). */
  canCloneProjects?: boolean;
  /** The Sessions the Hosts list: directories something was started in, or a layout was kept for. */
  known?: KnownSession[];
  /** The Session on screen. */
  session?: OpenSession;
  /** The threads on screen, by key: those `showThreads` named, as far as they've opened. */
  open?: Record<string, OpenThread>;
  /** The thread in front: the one with the keyboard. */
  selectedKey?: string;
  thread?: OpenThread;
  /** Threads whose turn ended since the person last looked at them, on this device. */
  unread: ReadonlySet<string>;
  /**
   * The person's Bots, by name, from a Dispatcher that keeps them (feature `bots`); none from one
   * that doesn't, which the app says nothing of Bots for.
   */
  bots?: BotSummary[];
  /** The Dispatcher makes a new Bot's home on its Host (`bots_home`), so the app can add Bots. */
  canAddBots?: boolean;
  /** The Dispatcher keeps a Bot's avatar (`bots_avatar`), so the app offers to pick one. */
  canSetBotAvatars?: boolean;
  /** The Dispatcher keeps synced Bot read state (`bots_read`, WVE-265). */
  canMarkBotRead?: boolean;
  /** What failed that belongs to no thread: pairing, listing, a Session's layout. */
  error?: string;
  /**
   * What failed in a thread, by its key (WVE-219): shown in the thread's own Block and nowhere
   * else, until the person dismisses it or does the same again.
   */
  threadErrors?: Record<string, string>;
  /**
   * What a thread's agent told the person outside the conversation (ACP's notices, WVE-230),
   * by the thread's key: shown in its Block until dismissed or the Block leaves. The Host
   * keeps none, so a device that opens the thread later doesn't have them.
   */
  threadNotices?: Record<string, ThreadNotice[]>;
};

/** One thing an agent told the person outside the conversation. */
export type ThreadNotice = {
  id: number;
  severity: 'info' | 'warning' | 'error';
  title: string;
  detail?: string;
};

/** What's done in one thread: `AppActions` does them in the thread in front, `forThread` in another. */
export type ThreadActions = {
  readVisual?(visual: Visual): Promise<{ html: string; offline?: boolean }>;
  previewFile?(path: string, read?: PreviewRead): Promise<PreviewFileResponse>;
  reviewChanges?(source: ReviewSource, path?: string): Promise<ReviewResponse>;
  /** The person can queue a follow-up even when this agent supports steering. */
  canChooseQueue?: boolean;
  /** With no intent, steer when possible. When idle either choice starts the next turn. */
  send(text: string, attachments?: PromptAttachment[], intent?: 'queue'): Promise<void> | void;
  removeQueued(id: string): void;
  /** Starts the thread's paused queue again (`queue/resume`). */
  resumeQueue(): Promise<void> | void;
  cancelTurn(): Promise<void> | void;
  /** Moves the thread to the version its agent's new threads launch (`thread/reopen`). */
  reopenThread(): Promise<void> | void;
  /**
   * Updates the thread's agent on its Host to the newest version (`agents/update`), then moves
   * the thread there, as the TUI's `/update` does.
   */
  updateAgent(): Promise<void> | void;
  /** Answers a pending request of the thread, or one of its subagents'. */
  respondToPermission(requestId: string, optionId: string): Promise<void> | void;
  respondToElicitation(requestId: string, response: CreateElicitationResponse): Promise<void> | void;
  setMode(modeId: string): Promise<void> | void;
  setConfigOption(optionId: string, value: string | boolean): Promise<void> | void;
  /** Takes away what the thread shows of its last failure (`AppModel.threadErrors`). */
  dismissError?(): void;
  /** Takes away one of the thread's notices (`AppModel.threadNotices`). */
  dismissNotice?(id: number): void;
};

/** A thread this device started, and the Session it's in. */
export type CreatedThread = { key: string; sessionKey: string };

/** A terminal this device started outside the Session on screen, and the Session it's in. */
export type StartedTerminal = { id: string; sessionKey: string };

/**
 * What a Session is asked to show once it's on screen: a thread, by its key, or a terminal just
 * started in it, which has no key of its own.
 */
export const terminalReveal = (id: string) => `terminal:${id}`;
export const revealedTerminal = (reveal: string) => reveal.startsWith('terminal:') ? reveal.slice('terminal:'.length) : undefined;

/** A saved Block is a location, never a request to create one or open a screen stream. */
export const blockReveal = (id: string) => `block:${id}`;
export const revealedBlock = (reveal: string) => reveal.startsWith('block:') ? reveal.slice('block:'.length) : undefined;

export type AppActions = ThreadActions & {
  /** Shows one thread alone, in front; with no key, none. */
  selectThread(key?: string): void;
  /** Shows a Session: its layout, and its directory's terminals. With no key, none. */
  selectSession?(key?: string): void;
  /** The threads on screen now, and the one in front; the others stop being followed. */
  showThreads?(keys: string[], front?: string, remoteViews?: string[]): void;
  /** What's done in the thread `key`, which needn't be in front. */
  forThread?(key: string): ThreadActions;
  /** Changes a Session's layout, for every device. */
  updateLayout?(sessionKey: string, change: LayoutChange): void;
  /** Has the Session's Host count threads and terminals as the Session's, as a Block shows them. */
  addToSession?(sessionKey: string, added: { threads: string[]; terminals: string[] }): void;
  /**
   * Ends a Session, for good: its Host closes the threads open in it, ends its terminals and
   * forgets its layout. Rejects saying why not, as while something in it is running.
   */
  endSession?(sessionKey: string): Promise<void>;
  listPlacements?(): Promise<ThreadPlacements>;
  createDurable?(input: CreateDurableThreadRequest): Promise<DurableThread>;
  createThread(input: { hostId: string; cwd: string; agentId: string }): Promise<CreatedThread | void> | CreatedThread | void;
  /**
   * The directories in `path` on a Host's computer, or in its user's home without one; rejects
   * saying why the Host couldn't list it.
   */
  listDirectory(input: { hostId: string; path?: string; hidden?: boolean }): Promise<DirectoryListing>;
  /**
   * The repository `path` is in on a Host's computer, with its worktrees; none outside one. Rejects
   * saying why the Host couldn't list them.
   */
  listWorktrees(input: { hostId: string; path: string }): Promise<RepositoryListing | undefined>;
  /** Local and remote-tracking branches, without fetching from the network. */
  listWorktreeBases?(input: ListBases): Promise<WorktreeBases>;
  /**
   * Makes a worktree of the repository `repo` is in, beside it, for `branch`: a new branch from
   * `base` (else the default branch) when it doesn't exist. Resolves to the worktree's path, for a
   * thread to start in; rejects saying why not.
   */
  createWorktree(input: NewCheckout): Promise<string>;
  /**
   * Removes a worktree other than the primary one, closing its threads, and its branch when that's
   * merged. Rejects saying why not, as when a thread in it runs a turn or waits on the person.
   */
  removeWorktree(input: { hostId: string; path: string; force?: boolean }): Promise<WorktreeRemoval>;
  closeThread(key: string, options?: { fromView: true }): Promise<void> | void;
  /** Gives an open thread a title of the Host's, for every client; rejects saying why not. */
  renameThread(key: string, title: string): Promise<void> | void;
  deleteThread(key: string): Promise<void> | void;
  /**
   * Pairs with the Dispatcher at the URL and code `weave pair` shows, in place of any
   * pairing before; `name` is what the Dispatcher calls this device. Rejects saying why not.
   */
  pairDispatcher(input: { url: string; code: string; name?: string }): Promise<void> | void;
  /** Forgets the pairing and deletes its key; the Dispatcher lists the device until it's revoked there. */
  forgetDispatcher(): Promise<void> | void;
  /** Tries the Dispatcher again at once. */
  reconnectDispatcher(): Promise<void> | void;
  /** Lists the Hosts and their threads again, and reconnects at once to what dropped, as pulling the list down asks. */
  refresh?(): Promise<void> | void;
  reconnectHost(hostId: string): Promise<void> | void;
  /** Starts a terminal in the Session on screen's directory; resolves to its id. */
  newTerminal(): Promise<string>;
  /** Recheck this Session before forgetting any terminal missing from this device's list. */
  confirmTerminalExits(sessionKey: string, ids: string[]): Promise<string[]>;
  /**
   * Starts a terminal in a directory that needn't be on screen, as a Session's first Block
   * (WVE-220): resolves to it and the Session it's in; rejects saying why not.
   */
  startTerminal?(input: { hostId: string; directory: string }): Promise<StartedTerminal>;
  /**
   * Adds a Project (`projects/add`) at its first location. Rejects in the Dispatcher's words, as
   * for a name another Project has, or a location that's another's already.
   */
  addProject?(input: { name: string; location: ProjectLocation }): Promise<ProjectSummary>;
  /** Renames a Project, or adds or removes a location of it (`projects/update`); rejects saying why not. */
  updateProject?(id: string, change: ProjectChange): Promise<ProjectSummary>;
  /** Forgets a Project (`projects/remove`): what's in its directories stays, and so do its Sessions. */
  removeProject?(id: string): Promise<void>;
  /** Clones a git Project onto a Host that doesn't have it yet (`projects/clone`, WVE-217). */
  cloneProject?(input: CloneProjectInput): Promise<ClonedProject>;
  /** Cancels an in-flight `projects/clone` by its `cloneId`. */
  cancelCloneProject?(cloneId: string): Promise<void>;
  /** Hangs a terminal's program up, which ends it on every device. */
  closeTerminal(id: string): Promise<void>;
  /** Names a terminal on every device, or without a label clears its name. */
  renameTerminal(id: string, label?: string): Promise<void>;
  /** A ticket for a terminal of the Session on screen's Host, and where its stream is. */
  attachTerminal(id: string): Promise<TerminalTicket>;
  /**
   * The windows of a Host's computer (`screens/list`), front to back. Rejects with a
   * `ScreenError`: `permission` while its computer hasn't let it record the screen, `unavailable`
   * where it has no screens.
   */
  listScreens?(hostId: string): Promise<ScreenWindow[]>;
  /** Only for a window explicitly chosen here. Save its Block, then ask the Host to keep that window. */
  keepWindow?(sessionKey: string, block: SessionBlock, change: LayoutChange): Promise<void>;
  /**
   * A ticket for a window's stream on a Host, and where the page opens it (WVE-236). Rejects
   * with a `ScreenError`, `unknownWindow` for an id its computer no longer has.
   */
  attachScreen?(hostId: string, window: number, pid?: number, binding?: string): Promise<ScreenTicket>;
  /** Check only. A permission prompt is available from the Host's local CLI. */
  screenPermissions?(hostId: string): Promise<{ screenRecording: boolean; accessibility: boolean }>;
  /** Opens a window's stream at a ticket's `url`: a WebSocket, unless this controller scripts one, as the mock does. */
  connectScreen?(url: string, subprotocol: string): StreamSocket;
  /** Only a scripted stream supplies its own decoder. Hardware video is decoded by the page. */
  screenDecoder?: DecoderFactory<VideoFrame>;
  /**
   * Shows the thread `key` to read only, beside what's on screen, or with no key stops: one that
   * wasn't open before is closed again once nothing else needs it, as a Bot's earlier thread.
   */
  peekThread?(key?: string): void;
  getInboxItem?(id: string): Promise<InboxItem | undefined>;
  updatePush?(request: import('@/host/protocol').RegisterPushRequest): void;
  markInboxSeen?(id: string): void;
  listConnections?(): Promise<Pick<import('@/host/protocol').Report, 'connections' | 'edge'> | undefined>;
  getInboxNotice?(id: string): Promise<import('@/host/protocol').InboxNotice | undefined>;
  dismissNoticeItem?(id: string): Promise<void>;
  setNotificationPreference?(preference: import('@/host/protocol').NotificationPreference): Promise<void>;
  /** Observe only an already open thread while locating the requested card. */
  inspectRequest?(key?: string): void;
  /**
   * Adds a Bot (`bots/add`), its Dispatcher making its home on its Host with `job` in its
   * `AGENTS.md`. Rejects saying why not, as for a name taken or a Host away.
   */
  addBot?(input: { name: string; hostId: string; agentId: string; job?: string }): Promise<BotSummary>;
  /** Changes a Bot (`bots/update`); rejects saying why not. */
  updateBot?(id: string, change: BotChange): Promise<void>;
  /** Forgets a Bot (`bots/remove`): its home and threads stay on its Host. */
  removeBot?(id: string): Promise<void>;
  /** Has the Dispatcher start a Bot's new thread (`bots/newThread`), after the old one saves its notes. */
  newBotThread?(id: string): Promise<void>;
  /** A prompt for a Bot (`bots/send`), which starts its first thread when it has none. */
  sendToBot?(id: string, text: string, images?: PromptImage[]): Promise<void>;
  /** A Bot's schedules, its wake-ups among them (`schedules/list`). */
  botSchedules?(id: string): Promise<ScheduleSummary[]>;
  /** Adds a schedule that prompts this Bot in its current thread. */
  addBotSchedule?(id: string, input: NewBotSchedule): Promise<ScheduleSummary>;
  /** The most recent runs of one schedule, newest first (`occurrences/list`). */
  scheduleRuns?(id: string): Promise<ScheduleRun[]>;
  /** Pauses, resumes, runs now or removes a schedule. */
  changeSchedule?(id: string, action: ScheduleAction): Promise<void>;
  /** Marks a Bot read up to `readAt` (or its latest message), synced across devices (WVE-265). */
  markBotRead?(id: string, readAt?: number): Promise<void> | void;
};

export type AppController = { model: AppModel; actions: AppActions };

/** The Dispatcher reserves this route for one Durable Thread. */
export const durableRoute = (threadId: string) => 'runtime:durable:' + threadId;

export const threadKey = (hostId: string, threadId: string) => `${hostId}/${threadId}`;

/** A Session's key: its Host and its directory there. Host ids have no colon. */
export const sessionKey = (hostId: string, directory: string) => `${hostId}:${directory}`;

export const sessionOfKey = (key: string) => {
  const at = key.indexOf(':');
  return { hostId: key.slice(0, at), directory: key.slice(at + 1) };
};

/**
 * A controller for one of the threads on screen: its model's open thread is that one, and its
 * actions act in it. The chat pane and its header read one thread, whichever Block they're in.
 */
export function threadController(controller: AppController, key: string): AppController {
  const { model, actions } = controller;
  return {
    model: { ...model, selectedKey: key, thread: model.open?.[key] ?? (model.selectedKey === key ? model.thread : undefined) },
    actions: { ...actions, ...(actions.forThread?.(key) ?? {}) },
  };
}
