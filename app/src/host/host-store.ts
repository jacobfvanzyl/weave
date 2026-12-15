import { NativeThreads, nativeDirectory, threadId as nativeId } from './native-threads';
import {
  type AcpTranscript,
  type AcpTranscriptEvent,
  createTranscript,
  queueOptimisticPrompt,
  reduceAcpEvent,
  reduceJournalEvent,
} from '@/chat/acp-transcript';
import { Inbox } from './inbox';
import { PushRegistration } from './push';
import { promptBlocks, queuedContent } from '@/chat/prompt-blocks';
import { discardComposerDraft } from '@/chat/composer-drafts';
import type {
  AgentChoice,
  AgentUpdateNotice,
  AppActions,
  BotChange,
  BotSummary,
  CloneProjectInput,
  CloneProjectProgress,
  ScheduleAction,
  ScheduleRun,
  ScheduleSummary,
  CreatedThread,
  DirectoryListing,
  AppModel,
  LayoutChange,
  ListBases,
  NewCheckout,
  OpenSession,
  OpenThread,
  ProjectChange,
  ProjectSummary,
  ThreadActions,
  DispatcherStatus,
  HostStatus,
  HostSummary,
  PromptAttachment,
  QueuedPrompt,
  RepositoryListing,
  TerminalSummary,
  StartedTerminal,
  ScreenTicket,
  TerminalTicket,
  ThreadGit,
  ThreadSummary,
  WorktreeRemoval,
  ThreadNotice,
} from '@/app/app-controller';
import { durableRoute, sessionKey, sessionOfKey, threadKey } from '@/app/app-controller';
import { ThreadReadState } from '@/app/thread-read-state';
import { ScreenError } from '@/screen/screens';
import { screenOf, screenSource } from '@/session/blocks';
import { findBlock } from '@/session/layout';
import { type ClientTool, toolError } from './client-tools';
import { CONNECTION_CLOSED, ConnectError, HostConnection, HostError, type HostEvent, type OpenedThread } from './connection';
import type { DeviceKey } from './device-key';
import type { DispatcherConnection, DispatcherNotification, SocketOpener } from './dispatcher';
import { JournalFollower, originLabel, transcriptEvents } from './journal';
import { type Routes, hostCredentials, webRoutes } from './routes';
import { HostSessions } from './sessions';
import {
  HOST_PROTOCOL,
  type AgentDidNotStart,
  type AgentSummary,
  type AnswerPendingRequest,
  type Bot,
  type ClientCapabilities,
  type ClientInfo,
  type ContentBlock,
  type DispatcherHost,
  type GitLocation,
  type HostSession,
  type HostTerminal,
  type Occurrence,
  type PendingRequest,
  type PendingResolvedNotification,
  type Project,
  type QueuedPrompt as HostQueuedPrompt,
  type Schedule,
  type ScreenWindow,
  type SessionBlock,
  type SessionLayout,
  type ThreadEventNotification,
  type ThreadListing,
  type ThreadState,
  type TurnOrigin,
} from './protocol';
import { type DispatcherRecord, type PairingStorage, websocketUrl } from './storage';

export type HostStoreOptions = {
  storage: PairingStorage;
  /** The device key the Dispatcher knows this device by, or an earlier version's for a Host. */
  keyFor(keyId: string): DeviceKey;
  /** A new device key, for pairing with the Dispatcher. */
  newKey(): Promise<{ keyId: string; key: DeviceKey }>;
  /** A WebSocket to the Dispatcher: its API, or a connection it carries to a Host. */
  socket?: SocketOpener;
  /**
   * How the device reaches the Dispatcher and the Hosts, in place of `socket`'s WebSockets: the
   * Mac's core (ADR 0032), which also reaches this Mac's own Host over its socket.
   */
  routes?: Routes;
  client: ClientInfo;
  /** What a new pairing calls this device when the person names it nothing else. */
  deviceName: string;
  /**
   * Delays between reconnecting tries, in milliseconds, and between listing the Hosts again
   * while one is away; the last repeats.
   */
  backoff?: number[];
  /** How long connecting and saying hello may take before it counts as a failed try. Defaults to 15 seconds. */
  connectTimeout?: number;
  /**
   * How long a connection has to answer when the app comes to the front or the network changes,
   * before it's taken for dead and replaced. Defaults to 5 seconds.
   */
  probeTimeout?: number;
  /** The client tools this device runs for agents, by name (`capabilities.clientTools`). */
  clientTools?: Record<string, ClientTool>;
  /**
   * When to tell subscribers the model changed. Changes made meanwhile are told once, so a
   * replay of thousands of events renders a frame at a time. Defaults to the next frame.
   */
  schedule?(notify: () => void): void;
};

/** The Dispatcher this device is paired with (ADR 0030), and the connection to its API. */
type DispatcherEntry = {
  native?: NativeThreads;
  inbox: Inbox;
  record: DispatcherRecord;
  key: DeviceKey;
  status: DispatcherStatus;
  error?: string;
  connection?: DispatcherConnection;
  /** The try under way; a newer one abandons it. */
  connecting?: AbortController;
  /** Whether it connected before, so a try is reconnecting, as is any after the first. */
  connected: boolean;
  attempt: number;
  retry?: ReturnType<typeof setTimeout>;
  /** Listing the Hosts again, while one is away, and how many times since none was. */
  relist?: ReturnType<typeof setTimeout>;
  relists: number;
  /** No more tries until the person asks: it refused or revoked this device, or speaks another version. */
  stopped: boolean;
  /** What `bots/watch` told before its answer came, to make again on what the answer lists. */
  botsEarly?: DispatcherNotification[];
};

/** One of the person's Hosts, as the Dispatcher lists it, and its connection through the Dispatcher. */
type HostEntry = {
  hostId: string;
  name: string;
  /** How the Dispatcher last listed it; none before it has. */
  listed?: DispatcherHost;
  status: HostStatus;
  error?: string;
  connection?: HostConnection;
  /** The try under way; a newer one abandons it. */
  connecting?: AbortController;
  /** Whether it connected before, so a try is reconnecting, as is any after the first. */
  connected: boolean;
  /** Whether it has listed its threads, so what a Session first shows is known. */
  listedThreads?: boolean;
  threads: ThreadListing[];
  agents: AgentSummary[];
  /** An attach was cut off by the connection ending before its answer, as a replay that fell behind would be. */
  attachCut?: boolean;
  /** No more tries until the person asks: the Host refuses this device, or speaks another protocol. */
  stopped: boolean;
  /** A single carried Thread, opened only while its Block is visible. */
  durable?: boolean;
  /** This computer's own Host, reached over its socket rather than through the Dispatcher. */
  local?: boolean;
  /** Reconnecting to this computer's own Host, which the Dispatcher's listing doesn't drive. */
  retry?: ReturnType<typeof setTimeout>;
  attempt?: number;
};

/** A thread this client follows: where its journal is up to, what it shows, and what waits to be sent. */
type Followed = {
  /** Verified pages for link loss only. Lifetime is this Host's copy of this journal. */
  visuals?: Map<string, string>;
  /** A view in a Session on a different Host. Detaching it can never close the Thread. */
  remoteView?: boolean;
  hostId: string;
  threadId: string;
  follower: JournalFollower;
  transcript: AcpTranscript;
  /** A listing can stay open across a disconnect. Only an open reply on this connection counts. */
  attached: boolean;
  /** The tag of the attach whose answer it waits for. */
  tag?: number;
  /** The thread as attaching gave it, kept up to date: its agent, whether it's blank, its activity. */
  state?: ThreadState;
  /** The Host's queue, which holds messages for after the running turn (feature `queue`). */
  held: QueuedPrompt[];
  /** The Host's queue waits for someone to start it again. */
  queuePaused: boolean;
  /** Messages for after the running turn, sent in order as turns end, for a Host without a queue. */
  queued: QueuedPrompt[];
  /** Steers on their way, until the agent takes them or the Host says no turn runs. */
  steering: QueuedPrompt[];
  /** A newer version is out (`agents/updateAvailable`, or `ThreadState.update`). */
  update?: Omit<AgentUpdateNotice, 'available'>;
  updating: boolean;
  reopening: boolean;
  /** What waits in it now, as the Host says (`ThreadState.pending`, then `pending/added` and `pending/resolved`). */
  pending: PendingRequest[];
  /**
   * Whether the transcript shows what's pending. Not while an attach replays history: a request
   * shows after what came before it.
   */
  pendingShown: boolean;
  /**
   * Opened with nothing of it shown yet, its history still replaying: the transcript shows once
   * the replay has caught up, all at once, rather than filling in a frame at a time.
   */
  loading: boolean;
  /** Clients that prompted it, by client id, for naming who runs a client tool. */
  clients: Map<string, string>;
};

/** The Session on screen, and its directory's terminals while it is (`terminals/watch`). */
type ShownSession = {
  hostId: string;
  directory: string;
  /** The key it was asked for by, when its Host names its directory otherwise. */
  movedFrom?: string;
  terminals?: { scope: string; list: HostTerminal[] };
  /** Until watch answers, neither a notification nor a single created terminal is a complete list. */
  watching?: {
    connection: HostConnection;
    ready: Promise<boolean>;
    checking?: SessionLayout;
    changes: Map<string, TerminalChange>;
    release: Set<string>;
  };
};

/** A removal has a scope but no terminal. A local start fills a gap in the snapshot. */
type TerminalChange = { scope: string; terminal?: HostTerminal; startedHere?: boolean };

type PendingKind<K extends PendingRequest['kind']> = Extract<PendingRequest, { kind: K }>;

/** A `thread/create` waiting for its answer. */
type Creating = { hostId: string; agentId: string; resolve(created: CreatedThread): void; reject(error: Error): void };

/** ACP's error for an agent that needs signing in, passed through by the Host. */
const AUTH_REQUIRED = -32000;

/**
 * An error in words. A Host's refusal says why in its `data`; its message is JSON-RPC's name for
 * the code ("Invalid request"), which tells the person nothing.
 */
const describe = (error: unknown) => {
  if (error instanceof HostError && typeof error.data === 'string' && error.data.trim()) return error.data.trim();
  return error instanceof Error ? error.message : String(error);
};

/**
 * Why an agent didn't start (WVE-245): the Host's message, which ends with the agent's last line
 * of stderr, under the agent's own name, and the lines it wrote before that beneath it.
 */
export function didNotStart(error: HostError, entry?: HostEntry): string {
  const why = (typeof error.data === 'object' && error.data !== null ? error.data : {}) as Partial<AgentDidNotStart>;
  const name = entry?.agents.find(({ id }) => id === why.agentId)?.name;
  const message = name && why.agentId && error.message.startsWith(`${why.agentId} `)
    ? `${name}${error.message.slice(why.agentId.length)}`
    : error.message;
  const stderr = (why.stderr ?? []).filter((line) => line.trim());
  const earlier = stderr.slice(Math.max(0, stderr.length - 8), -1);
  return earlier.length ? `${message}\n\n${earlier.join('\n')}` : message;
}

/** `text` as a sentence of its own: the Host writes its reasons to follow a colon. */
const sentence = (text: string) => {
  const capital = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
};

/** The service includes "Dispatcher on " in its default name. Keep the pairing unchanged. */
const dispatcherComputer = ({ name }: DispatcherRecord) => name.replace(/^Dispatcher on (?=\S)/, '');

const keyOf = (followed: { hostId: string; threadId: string }) => threadKey(followed.hostId, followed.threadId);

const failedWith = (error: unknown, code: number) => error instanceof HostError && error.code === code;

const terminalSummary = (terminal: HostTerminal): TerminalSummary => ({
  id: terminal.id,
  scope: terminal.scope,
  ...(terminal.label ? { label: terminal.label } : {}),
  ...(terminal.title ? { title: terminal.title } : {}),
  ...(terminal.pwd ? { pwd: terminal.pwd } : {}),
  ...(terminal.openedFrom ? { openedFrom: terminal.openedFrom } : {}),
  ...(terminal.process?.foreground?.name ? { process: terminal.process.foreground.name } : {}),
  size: terminal.size,
  ...(terminal.command
    ? {
        command: {
          running: terminal.command.running,
          ...(terminal.command.command ? { command: terminal.command.command } : {}),
          ...(terminal.command.exitCode !== undefined && terminal.command.exitCode !== null ? { exitCode: terminal.command.exitCode } : {}),
        },
      }
    : {}),
  ...(terminal.programStatus?.length ? { programStatus: terminal.programStatus } : {}),
  startedAt: terminal.startedAt,
});

const threadGit = (git: GitLocation): ThreadGit => ({
  repo: git.repo,
  worktree: git.worktree,
  ...(git.branch ? { branch: git.branch } : {}),
});

/** What failed, and why as the Host says it: its error's text, when it gave one, says more than its message. */
/** Why a worktree can't go: its threads at work, its terminals running commands, or both. */
const busyWorktree = (error: unknown) => {
  const data = error instanceof HostError ? error.data as { threads?: unknown[]; terminals?: unknown[] } | undefined : undefined;
  const threads = (data?.threads?.length ?? 0) > 0 || !data?.terminals?.length;
  const terminals = (data?.terminals?.length ?? 0) > 0;
  const busy = [
    ...(threads ? ['a thread in it is running a turn or waiting on you'] : []),
    ...(terminals ? ['a terminal in it is running a command'] : []),
  ].join(', and ');
  return `${busy.charAt(0).toUpperCase()}${busy.slice(1)}. Let ${threads && terminals ? 'them' : 'it'} finish, or stop ${threads && terminals ? 'them' : 'it'}, first.`;
};

const failed = (what: string, error: unknown) =>
  new Error(`${what}: ${error instanceof HostError && typeof error.data === 'string' ? error.data : describe(error)}`);

/** A Host's refusal of a screen as a `ScreenError` of its kind, in the Host's words. */
const screenError = (what: string, error: unknown) => {
  const errors = HOST_PROTOCOL.errors;
  const kind = failedWith(error, errors.screenPermission)
    ? 'permission'
    : failedWith(error, errors.screensUnavailable)
      ? 'unavailable'
      : failedWith(error, errors.unknownWindow) ? 'unknownWindow' : 'other';
  // The permission's message says where to allow it, as the person should read it.
  const message = error instanceof HostError ? error.message : describe(error);
  return new ScreenError(kind, kind === 'other' ? `${what}: ${message}` : message.charAt(0).toUpperCase() + message.slice(1));
};

const nextFrame = (notify: () => void) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => notify());
  else setTimeout(notify, 16);
};

export { promptBlocks };

/** Check the current agent again when sending, including a queued prompt after a reopen. */
function threadPrompt(followed: Followed, prompt: QueuedPrompt): ContentBlock[] {
  const capabilities = followed.state?.agent.initialize.agentCapabilities?.promptCapabilities;
  for (const item of prompt.attachments ?? []) {
    if ('resource' in item) {
      if (!capabilities?.embeddedContext) throw new Error("This agent doesn't accept text files.");
    } else if (!capabilities?.image) throw new Error("This agent doesn't accept photos.");
  }
  return promptBlocks(prompt.text, prompt.attachments);
}

/** Why the Dispatcher isn't connected to a Host, as it lists it. */
const hostAway = (host: DispatcherHost) => {
  if (host.why) return host.why;
  switch (host.status) {
    case 'unchecked': return "It hasn't connected to the Dispatcher since the Dispatcher started.";
    case 'refused': return 'It left the Dispatcher: `weave hosts add` on its computer joins it again.';
    case 'unjoined': return 'It was paired before Hosts joined the Dispatcher: `weave hosts add` on its computer joins it.';
    default: return "The Dispatcher can't reach it now.";
  }
};

/** A Bot as the app keeps it, with nothing the wire leaves empty. */
const botSummary = (bot: Bot): BotSummary => ({
  id: bot.id,
  name: bot.name,
  ...(bot.emoji ? { emoji: bot.emoji } : {}),
  ...(bot.color ? { color: bot.color } : {}),
  agentId: bot.agentId,
  hostId: bot.hostId,
  hostName: bot.hostName,
  connected: bot.connected,
  home: bot.home,
  policy: bot.policy,
  ...(bot.mode ? { mode: bot.mode } : {}),
  ...(bot.newThreadAt ? { newThreadAt: bot.newThreadAt } : {}),
  zone: bot.zone,
  pauseAfter: bot.pauseAfter,
  ...(bot.thread ? { thread: bot.thread } : {}),
  threads: (bot.threads ?? []).map(({ threadId, startedAt, endedAt }) => ({ threadId, startedAt, ...(endedAt !== undefined && endedAt !== null ? { endedAt } : {}) })),
  state: bot.state,
  ...(bot.waitingSince !== undefined && bot.waitingSince !== null ? { waitingSince: bot.waitingSince } : {}),
  ...(bot.paused ? { paused: bot.paused } : {}),
  ...(bot.startingThread ? { startingThread: true } : {}),
  ...(bot.createdBy ? { createdBy: bot.createdBy } : {}),
  ...(bot.createdByName ? { createdByName: bot.createdByName } : {}),
  ...(bot.lastMessage ? { lastMessage: bot.lastMessage } : {}),
  ...(bot.lastMessageAt !== undefined && bot.lastMessageAt !== null ? { lastMessageAt: bot.lastMessageAt } : {}),
  ...(bot.lastReadAt !== undefined && bot.lastReadAt !== null ? { lastReadAt: bot.lastReadAt } : {}),
  createdAt: bot.createdAt,
  updatedAt: bot.updatedAt,
});

const scheduleRun = (run: Occurrence): ScheduleRun => ({
  id: run.id,
  at: run.scheduledAt,
  state: run.state,
  ...(run.threadId ? { threadId: run.threadId } : {}),
  ...(run.outcome ? { outcome: run.outcome } : {}),
  ...(run.why ? { why: run.why } : {}),
  ...(run.manual ? { manual: true } : {}),
  ...(run.late ? { late: true } : {}),
});

/** A schedule as a Bot's page lists it. */
const scheduleSummary = (schedule: Schedule): ScheduleSummary => ({
  id: schedule.id,
  name: schedule.name,
  wakeUp: schedule.wakeUp === true,
  cron: schedule.cron,
  ...(schedule.at !== undefined && schedule.at !== null ? { at: schedule.at } : {}),
  zone: schedule.zone,
  missed: schedule.missed,
  // A manual run may include attachments added by another client. Name them in the preview
  // without fetching a resource or rendering untrusted content.
  prompt: typeof schedule.prompt === 'string' ? schedule.prompt : schedule.prompt.map((block) => block.type === 'text' ? block.text : `[${block.type.replace('_', ' ')}]`).join(' '),
  ...(schedule.paused ? { paused: schedule.paused } : {}),
  ...(schedule.next ? { next: schedule.next } : {}),
  ...(schedule.nextAt !== undefined && schedule.nextAt !== null ? { nextAt: schedule.nextAt } : {}),
  ...(schedule.last ? { last: scheduleRun(schedule.last) } : {}),
});

/** What the Dispatcher refused, as the person should read it: its message says why. */
const refused = (what: string | undefined, error: unknown) => {
  const why = error instanceof HostError
    ? error.code === CONNECTION_CLOSED ? "The Dispatcher can't be reached now." : error.message
    : describe(error);
  return new Error(what ? `${what}: ${why}` : why);
};

const projectSummary = ({ id, name, kind, remote, gitCredential, locations }: Project): ProjectSummary => ({
  id,
  name,
  kind,
  ...(remote ? { remote } : {}),
  ...(gitCredential ? { gitCredential } : {}),
  locations: (locations ?? []).map(({ hostId, path }) => ({ hostId, path })),
});

const meta = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((current, key) => typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined, value);

/**
 * The Dispatcher this device is paired with, the Hosts it lists, and the thread on screen, kept up
 * to date from their connections, for the app's controller (`use-host-controller.ts`). The app
 * pairs only with the Dispatcher and reaches every Host through it (ADR 0030): one connection to
 * its API lists the Hosts, and each Host has a connection of its own that the Dispatcher carries.
 */
export class HostStore {
  readonly #options: HostStoreOptions;
  readonly #routes: Routes;
  readonly #cloneListeners = new Map<string, (progress: CloneProjectProgress) => void>();
  #dispatcher?: DispatcherEntry;
  readonly #push = new PushRegistration();
  /** This computer's own Host, which the device reaches over its socket: only on the Mac. */
  #local?: string;
  /** In the Dispatcher's order. */
  #hosts = new Map<string, HostEntry>();
  readonly #followed = new Map<string, Followed>();
  /** The threads on screen, which this client is attached to; `#selectedKey` is the one in front. */
  #shown = new Set<string>();
  /** Threads this device started that no layout has shown yet: they stay until one does. */
  readonly #fresh = new Set<string>();
  readonly #sessions: HostSessions;
  #session?: ShownSession;
  #projects: ProjectSummary[] = [];
  /** The Bots, by id, from a Dispatcher that keeps them (`bots`); none from one that doesn't. */
  #bots?: Map<string, Bot>;
  /** The Dispatcher makes a new Bot's home (`bots_home`). */
  #canAddBots = false;
  #canSetBotAvatars = false;
  #canMarkBotRead = false;
  /** A thread shown to read only (`peekThread`), beside the threads on screen. */
  #peeked?: string;
  #inspecting?: string;
  #visible: string[] = [];
  /** Threads opened only to be read, which close again once nothing needs them. */
  readonly #closeWhenLeft = new Set<string>();
  readonly #perThread = new Map<string, ThreadActions>();
  readonly #creating = new Map<number, Creating>();
  /** Client tool calls running on this device, by pending id. */
  readonly #running = new Set<string>();
  readonly #read = new ThreadReadState();
  readonly #listeners = new Set<() => void>();
  #selectedKey?: string;
  /** What failed that belongs to no thread. */
  #error?: string;
  /** What failed in a thread, by its key, while the thread is on screen. */
  readonly #threadErrors = new Map<string, string>();
  /** What a thread's agent told the person outside the conversation, by its key, while the thread is on screen. */
  readonly #threadNotices = new Map<string, ThreadNotice[]>();
  #nextNotice = 1;
  #nextTag = 1;
  #nextLocal = 1;
  #snapshot?: AppModel;
  #notifying = false;
  #stopped = false;
  #starting = true;

  constructor(options: HostStoreOptions) {
    this.#options = options;
    if (options.routes) this.#routes = options.routes;
    else if (options.socket) this.#routes = webRoutes(options.socket);
    else throw new Error('The store needs a way to reach the Dispatcher: `socket` or `routes`.');
    this.#sessions = new HostSessions({
      connection: (hostId) => this.#hosts.get(hostId)?.connection,
      changed: () => this.#changed(),
      failed: (message) => {
        this.#error = message;
        this.#changed();
      },
      moved: (from, to) => {
        const shown = this.#session;
        if (!shown || sessionKey(shown.hostId, shown.directory) !== from) return;
        shown.directory = sessionOfKey(to).directory;
        shown.movedFrom = from;
      },
    });
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  /** The model as it is now; a new object only when something changed. */
  snapshot = (): AppModel => {
    this.#snapshot ??= this.#model();
    return this.#snapshot;
  };

  /**
   * Loads the pairing and connects to the Dispatcher, which lists the Hosts to connect to. Once
   * paired with it, the app no longer keeps the Hosts an earlier version paired with one by one.
   */
  async start() {
    const record = await this.#options.storage.load();
    this.#starting = false;
    if (!record || this.#stopped) {
      this.#changed();
      return;
    }
    this.#adopt(record);
    this.#changed();
    await this.#findLocal();
    await this.#connectDispatcher();
  }

  /**
   * This computer's own Host, if one answers on its socket: listed with the others, but reached
   * over its socket, with or without the Dispatcher (ADR 0030's local clients).
   */
  async #findLocal() {
    const local = this.#routes.local;
    if (!local || this.#stopped) return;
    const hostId = await local.find().catch(() => undefined);
    if (!hostId || this.#stopped) return;
    this.#local = hostId;
    this.#adoptLocal();
  }

  /** Lists this computer's own Host and connects to it, once it's known. */
  #adoptLocal() {
    const hostId = this.#local;
    if (!hostId || !this.#dispatcher) return;
    let entry = this.#hosts.get(hostId);
    if (!entry) {
      entry = this.#entry(hostId, 'This Mac');
      this.#hosts.set(hostId, entry);
    }
    entry.local = true;
    this.#changed();
    if (!entry.connection && !entry.connecting) void this.#connect(entry);
  }

  /** Closes every connection. */
  stop() {
    this.#stopped = true;
    if (this.#dispatcher) this.#letGo(this.#dispatcher);
    for (const entry of this.#hosts.values()) this.#closeHost(entry);
  }

  /**
   * Lists the Hosts and every Host's threads again, and reconnects at once to what dropped, or
   * doesn't answer within `probeTimeout`: the app came to the front, the network changed, or the
   * list was pulled down. A Host that keeps the list live (`threads/watch`) is asked to start
   * over, so nothing older than what it last said comes after it.
   */
  async refresh() {
    const dispatcher = this.#dispatcher;
    if (!dispatcher || this.#stopped) return;
    // This computer's own Host answers without the Dispatcher.
    if (dispatcher.stopped) {
      await Promise.all([...this.#hosts.values()].filter((entry) => entry.local).map((entry) => this.#wake(entry)));
      return;
    }
    dispatcher.relists = 0;
    dispatcher.inbox.refresh();
    void this.#listProjects(dispatcher);
    if (!dispatcher.connection?.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.botsWatch)) void this.#watchBots(dispatcher);
    await Promise.all([this.#wakeDispatcher(dispatcher), ...[...this.#hosts.values()].map((entry) => this.#wake(entry))]);
  }

  /** Lists the Hosts again, or replaces the Dispatcher's connection when it doesn't answer within `probeTimeout`. */
  async #wakeDispatcher(dispatcher: DispatcherEntry) {
    const connection = dispatcher.connection;
    if (connection && !connection.closed) {
      const listing = connection.request('hosts/list', {});
      if (await this.#within(listing.then(() => !connection.closed, () => false))) {
        await this.#hostsListed(dispatcher, (await listing).hosts);
        return;
      }
      // Likely on a network that's gone: the Dispatcher will see it go, and this device needn't wait.
      if (dispatcher.connection === connection) {
        this.#push.disconnect();
        dispatcher.inbox.disconnect();
        dispatcher.connection = undefined;
        connection.close();
      }
    }
    if (this.#dispatcher !== dispatcher || dispatcher.stopped || dispatcher.connection) return;
    dispatcher.attempt = 0;
    await this.#connectDispatcher();
  }

  async #wake(entry: HostEntry) {
    if (entry.stopped) return;
    const connection = entry.connection;
    if (connection && !connection.closed) {
      if (await this.#answers(entry, connection)) return;
      // Likely on a network that's gone: the Host will see it go, and this device needn't wait.
      if (entry.connection === connection) this.#drop(entry);
    }
    if (entry.connection || entry.connecting || entry.stopped || this.#hosts.get(entry.hostId) !== entry) return;
    // One the Dispatcher can't reach comes back when it lists it connected.
    if (!entry.local && entry.listed && !entry.listed.connected) return;
    await this.#connect(entry);
  }

  /** Whether a connection still answers: it lists the threads again within `probeTimeout`. */
  #answers(entry: HostEntry, connection: HostConnection): Promise<boolean> {
    return this.#within(this.#list(entry).then(() => !connection.closed));
  }

  /** Whether `answered` says yes within `probeTimeout`. */
  async #within(answered: Promise<boolean>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silent = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), this.#options.probeTimeout ?? 5_000);
    });
    try {
      return await Promise.race([answered, silent]);
    } finally {
      clearTimeout(timer);
    }
  }

  readonly actions: AppActions = {
    selectThread: (key) => this.#select(key),
    selectSession: (key) => this.#selectSession(key),
    showThreads: (keys, front, views = []) => this.#show(keys, front, false, views),
    forThread: (key) => {
      let actions = this.#perThread.get(key);
      if (!actions) {
        actions = this.#threadActions(() => this.#followed.get(key));
        this.#perThread.set(key, actions);
      }
      return actions;
    },
    updateLayout: (key, change) => this.#updateLayout(key, change),
    addToSession: (key, added) => this.#addToSession(key, added),
    endSession: (key) => this.#endSession(key),
    refresh: () => this.refresh(),
    pairDispatcher: (input) => this.#pair(input),
    forgetDispatcher: () => this.#forget(),
    reconnectDispatcher: async () => {
      const dispatcher = this.#dispatcher;
      // A revoked device has no pairing left to connect with.
      if (!dispatcher || dispatcher.status === 'revoked') return;
      dispatcher.stopped = false;
      dispatcher.attempt = 0;
      await this.#connectDispatcher();
    },
    reconnectHost: async (hostId) => {
      const entry = this.#hosts.get(hostId);
      if (!entry || this.#dispatcher?.stopped) return;
      entry.stopped = false;
      await this.#connect(entry);
    },
    listPlacements: () => this.#dispatcherApi().request('threads/placements', {}),
    createDurable: async (input) => {
      const dispatcher = this.#dispatcherApi();
      const result = await dispatcher.request('threads/createDurable', input);
      if (dispatcher !== this.#dispatcher?.connection || result.computeHostId !== input.computeHostId
        || result.authority.hostId !== durableRoute(result.authority.threadId)) {
        throw new Error('Could not verify the Durable Thread placement.');
      }
      return result;
    },
    createThread: (input) => this.#create(input),
    listDirectory: (input) => this.#listDirectory(input),
    listWorktrees: (input) => this.#listWorktrees(input),
    listWorktreeBases: (input) => this.#listWorktreeBases(input),
    createWorktree: (input) => this.#createWorktree(input),
    removeWorktree: (input) => this.#removeWorktree(input),
    closeThread: (key, options) => {
      if (!options?.fromView) return this.#reportGone(() => this.#close(key));
      const followed = this.#followed.get(key);
      if (!followed?.remoteView || !followed.attached) return Promise.reject(new Error('Wait for the owning Host to connect.'));
      return this.#close(key);
    },
    renameThread: (key, title) => this.#rename(key, title),
    deleteThread: (key) => this.#reportGone(() => this.#delete(key)),
    ...this.#threadActions(() => this.#selected()),
    newTerminal: () => this.#newTerminal(),
    confirmTerminalExits: (key, ids) => this.#confirmTerminalExits(key, ids),
    startTerminal: (input) => this.#startTerminal(input),
    addProject: async ({ name, location }) => {
      try {
        const { project } = await this.#dispatcherApi().request('projects/add', { name, location });
        return this.#projectUpdated(project);
      } catch (error) {
        throw refused(undefined, error);
      }
    },
    updateProject: async (id, change: ProjectChange) => {
      try {
        const { project } = await this.#dispatcherApi().request('projects/update', { project: id, ...change });
        return this.#projectUpdated(project);
      } catch (error) {
        throw refused(undefined, error);
      }
    },
    removeProject: async (id) => {
      try {
        await this.#dispatcherApi().request('projects/remove', { project: id });
      } catch (error) {
        throw refused("Couldn't remove the Project", error);
      }
      this.#projects = this.#projects.filter((project) => project.id !== id);
      this.#changed();
    },
    cloneProject: async ({ projectId, hostId, path, protocol, url, cloneId, onProgress }: CloneProjectInput) => {
      const id = cloneId ?? (onProgress ? `app-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : undefined);
      if (id && onProgress) this.#cloneListeners.set(id, onProgress);
      try {
        const result = await this.#dispatcherApi().request('projects/clone', {
          project: projectId,
          host: hostId,
          ...(id ? { cloneId: id } : {}),
          ...(path?.trim() ? { path: path.trim() } : {}),
          ...(protocol ? { protocol } : {}),
          ...(url?.trim() ? { url: url.trim() } : {}),
        });
        const project = this.#projectUpdated(result.project);
        return { project, location: { hostId: result.location.hostId, path: result.location.path } };
      } catch (error) {
        throw refused(undefined, error);
      } finally {
        if (id) this.#cloneListeners.delete(id);
      }
    },
    cancelCloneProject: async (cloneId) => {
      try {
        await this.#dispatcherApi().request('projects/cloneCancel', { cloneId });
      } catch {
        // Ignore if the clone already finished or the connection dropped.
      }
    },
    closeTerminal: async (id) => {
      const { connection } = this.#sessionHost();
      try {
        await connection.request('terminals/close', { id });
      } catch (error) {
        throw failed("Couldn't close the terminal", error);
      }
    },
    renameTerminal: async (id, label) => {
      const { shown, connection } = this.#sessionHost();
      try {
        const { terminal } = await connection.request('terminals/setLabel', { id, ...(label?.trim() ? { label: label.trim() } : {}) });
        if (this.#session === shown && this.#hosts.get(shown.hostId)?.connection === connection) {
          this.#terminalUpdated(shown.hostId, terminal);
        }
      } catch (error) {
        throw failed("Couldn't rename the terminal", error);
      }
    },
    attachTerminal: (id) => this.#attachTerminal(id),
    listScreens: (hostId) => this.#listScreens(hostId),
    keepWindow: (key, block, change) => this.#keepWindow(key, block, change),
    attachScreen: (hostId, window, pid, binding) => this.#attachScreen(hostId, window, pid, binding),
    screenPermissions: (hostId) => this.#screensOf(hostId).request('screens/permissions', {}),
    peekThread: (key) => this.#peek(key),
    getInboxItem: (id) => this.#dispatcher?.inbox.get(id) ?? Promise.reject(new Error('Inbox offline')),
    updatePush: (request) => this.#push.update(request),
    markInboxSeen: (id) => { void this.#dispatcher?.inbox.markSeen(id); },
    listConnections: async () => {
      const connection = this.#dispatcher?.connection;
      if (!connection || connection.closed) throw new Error('Dispatcher offline');
      if (!connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.webhooks)) return undefined;
      const report = await connection.request('connections/list', {});
      if (this.#dispatcher?.connection !== connection || connection.closed) throw new Error('Dispatcher changed');
      return { connections: report.connections, edge: report.edge };
    },
    getInboxNotice: (id) => this.#dispatcher?.inbox.notice(id) ?? Promise.reject(new Error('Inbox offline')),
    dismissNoticeItem: (id) => this.#dispatcher?.inbox.change(id) ?? Promise.reject(new Error('Inbox offline')),
    setNotificationPreference: (rule) => this.#dispatcher?.inbox.change(rule) ?? Promise.reject(new Error('Inbox offline')),
    inspectRequest: (key) => {
      if (key === this.#inspecting) return;
      this.#inspecting = key;
      this.#show(this.#visible, this.#selectedKey, false);
    },
    addBot: async ({ name, hostId, agentId, job }) => {
      try {
        const { bot } = await this.#dispatcherApi().request('bots/add', { name, host: hostId, agentId, ...(job?.trim() ? { job: job.trim() } : {}) });
        this.#botUpdated(bot);
        return botSummary(bot);
      } catch (error) {
        throw refused(undefined, error);
      }
    },
    updateBot: async (id, change: BotChange) => {
      try {
        const { bot } = await this.#dispatcherApi().request('bots/update', { bot: id, ...change });
        this.#botUpdated(bot);
      } catch (error) {
        throw refused("Couldn't change the Bot", error);
      }
    },
    removeBot: async (id) => {
      try {
        await this.#dispatcherApi().request('bots/remove', { bot: id });
      } catch (error) {
        throw refused("Couldn't remove the Bot", error);
      }
      this.#bots?.delete(id);
      this.#changed();
    },
    newBotThread: async (id) => {
      try {
        const { bot } = await this.#dispatcherApi().request('bots/newThread', { bot: id });
        this.#botUpdated(bot);
      } catch (error) {
        throw refused("Couldn't start a new thread", error);
      }
    },
    sendToBot: async (id, text, images) => {
      try {
        const { bot } = await this.#dispatcherApi().request('bots/send', { bot: id, prompt: promptBlocks(text, images) });
        this.#botUpdated(bot);
      } catch (error) {
        throw refused("Couldn't send it", error);
      }
    },
    botSchedules: async (id) => {
      try {
        const connection = this.#dispatcherApi();
        if (nativeId(id)) {
          const { schedules } = await connection.request('schedules/list', {});
          return schedules.filter((s) => typeof s.prompt === 'string' && s.thread === id).map(scheduleSummary);
        }
        // Before bots_home the Dispatcher listed every schedule, even those unrelated to a Bot.
        const scoped = connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.botsHome);
        const { schedules } = await connection.request('schedules/list', scoped ? { bot: id } : {});
        return schedules.filter(({ botId }) => botId === id).map(scheduleSummary);
      } catch (error) {
        throw refused("Couldn't list its schedules", error);
      }
    },
    addBotSchedule: async (bot, { name, prompt, zone, at, cron, missed }) => {
      try {
        const { schedule } = await this.#dispatcherApi().request('schedules/add', {
          ...(nativeId(bot) ? { thread: bot } : { bot }), name, prompt: promptBlocks(prompt), zone, missed, overlap: 'skip',
          ...(at === undefined ? { cron } : { at }),
        });
        return scheduleSummary(schedule);
      } catch (error) {
        throw refused("Couldn't create the schedule", error);
      }
    },
    scheduleRuns: async (schedule) => {
      try {
        const { occurrences } = await this.#dispatcherApi().request('occurrences/list', { schedule, limit: 10 });
        return occurrences.filter(({ scheduleId }) => scheduleId === schedule).map(scheduleRun);
      } catch (error) {
        throw refused("Couldn't load recent runs", error);
      }
    },
    changeSchedule: async (id, action: ScheduleAction) => {
      try {
        const connection = this.#dispatcherApi();
        switch (action) {
          case 'pause': await connection.request('schedules/pause', { schedule: id }); break;
          case 'resume': await connection.request('schedules/resume', { schedule: id }); break;
          case 'run': await connection.request('schedules/run', { schedule: id }); break;
          case 'remove': await connection.request('schedules/remove', { schedule: id }); break;
        }
      } catch (error) {
        throw refused(`Couldn't ${action} the schedule`, error);
      }
    },
    markBotRead: async (id, readAt) => {
      const current = this.#bots?.get(id);
      const effective = readAt ?? current?.lastMessageAt ?? Date.now();
      if (current) {
        const next = Math.max(current.lastReadAt ?? 0, effective);
        if (current.lastReadAt !== next) {
          this.#bots?.set(id, { ...current, lastReadAt: next });
        }
        if (current.thread) this.#read.markRead(threadKey(current.hostId, current.thread));
        this.#changed();
      }
      if (!this.#canMarkBotRead) return;
      const connection = this.#dispatcher?.connection;
      if (!connection || connection.closed) return;
      try {
        const { bot } = await connection.request('bots/markRead', {
          bot: id,
          ...(readAt !== undefined ? { readAt } : {}),
        });
        this.#botUpdated(bot);
      } catch {
        // Reconnecting or a transient drop: the optimistic watermark holds until the next watch.
      }
    },
  };

  /** The Dispatcher's API, for a request the person waits on, or why there's none. */
  #dispatcherApi(): DispatcherConnection {
    const connection = this.#dispatcher?.connection;
    if (!connection || connection.closed) throw new Error(`The Dispatcher${this.#dispatcher ? ` on ${dispatcherComputer(this.#dispatcher.record)}` : ''} can't be reached now.`);
    return connection;
  }

  /**
   * The Bots, from a Dispatcher that keeps them: watched, so they stay up to date (`bots/watch`),
   * or listed (`bots/list`) from one that can't, again as the list is refreshed. What the watch
   * tells before its answer is newer than the answer, and is made again on it.
   */
  async #watchBots(dispatcher: DispatcherEntry) {
    const connection = dispatcher.connection;
    if (!connection || connection.closed) return;
    const features = connection.hello.features ?? [];
    const { bots, botsHome, botsWatch, botsAvatar, botsRead } = HOST_PROTOCOL.dispatcher.features;
    this.#canAddBots = features.includes(botsHome);
    this.#canSetBotAvatars = features.includes(botsAvatar);
    this.#canMarkBotRead = features.includes(botsRead);
    if (!features.includes(bots) && !features.includes(botsWatch)) {
      this.#bots = undefined;
      this.#changed();
      return;
    }
    const watch = features.includes(botsWatch);
    if (watch) dispatcher.botsEarly = [];
    try {
      const { bots: listed } = watch ? await connection.request('bots/watch', {}) : await connection.request('bots/list', {});
      if (dispatcher.connection !== connection || this.#dispatcher !== dispatcher) return;
      this.#bots = new Map(listed.map((bot) => [bot.id, bot]));
      const early = dispatcher.botsEarly ?? [];
      dispatcher.botsEarly = undefined;
      for (const notification of early) this.#botNotified(notification);
      this.#changed();
    } catch {
      // The Bots stay as last listed; reconnecting watches them again.
      if (dispatcher.connection === connection) dispatcher.botsEarly = undefined;
    }
  }

  /** What the Dispatcher told this connection. */
  #dispatcherNotified(dispatcher: DispatcherEntry, connection: DispatcherConnection, notification: DispatcherNotification) {
    if (dispatcher.connection !== connection || this.#dispatcher !== dispatcher) return;
    if (notification.method === 'inbox/changed') return dispatcher.inbox.refresh();
    if (dispatcher.botsEarly) {
      dispatcher.botsEarly.push(notification);
      return;
    }
    this.#botNotified(notification);
  }

  #botNotified(notification: DispatcherNotification) {
    switch (notification.method) {
      case 'bots/updated':
        this.#botUpdated(notification.params.bot);
        return;
      case 'bots/removed':
        this.#bots?.delete(notification.params.bot);
        this.#changed();
        return;
      case 'projects/cloneProgress': {
        const { cloneId, phase, percent, message } = notification.params;
        this.#cloneListeners.get(cloneId)?.({
          ...(phase ? { phase } : {}),
          ...(percent !== undefined && percent !== null ? { percent } : {}),
          message,
        });
        return;
      }
      default:
        return;
    }
  }

  #botUpdated(bot: Bot) {
    this.#bots ??= new Map();
    this.#bots.set(bot.id, bot);
    this.#changed();
  }

  /**
   * Shows a thread to read only, beside the threads on screen, or none. One that wasn't open is
   * opened in its agent to be read, and closes again once nothing needs it.
   */
  #peek(key?: string) {
    if (this.#peeked === key) return;
    this.#peeked = key;
    if (key) {
      const [hostId, ...rest] = key.split('/');
      const listing = this.#hosts.get(hostId)?.threads.find(({ info }) => info.sessionId === rest.join('/'));
      if (!this.#shown.has(key) && listing?.state !== 'open') this.#closeWhenLeft.add(key);
    }
    this.#show(this.#visible, this.#selectedKey, false);
  }

  /** What's done in one thread, in the one `pick` gives when it's done. */
  #threadActions(pick: () => Followed | undefined): ThreadActions {
    return {
      readVisual: async visual => {
        const thread = pick();
        const { handle, revision, sha256, bytes } = visual;
        if (!thread || !thread.transcript.entries.some(entry =>
          entry.kind === 'visual' && entry.revisions.some(page => page.handle === handle &&
            page.revision === revision && page.sha256 === sha256 && page.bytes === bytes))) {
          throw new Error('This revision is not published in this thread.');
        }
        const key = JSON.stringify([handle, revision, sha256]);
        const host = this.#hosts.get(thread.hostId);
        const cached = thread.visuals?.get(key);
        if (cached && host && !host.stopped && ['reconnecting', 'unreachable', 'connecting'].includes(host.status)) {
          return { html: cached, offline: true };
        }
        const tag = thread.tag;
        const html = await this.#threadRead(pick, HOST_PROTOCOL.features.readVisual, async (connection, threadId) => {
          const page = await connection.request('visuals/read', { threadId, handle, revision });
          if (!page.html || page.html.length > 4 * 1024 * 1024) throw new Error('Invalid Visual size.');
          const data = new TextEncoder().encode(page.html);
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
          const hash = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
          if (data.length !== bytes || data.length > 4 * 1024 * 1024 || hash !== sha256) {
            throw new Error('The page differs from the published revision.');
          }
          return page.html;
        }).catch((error: unknown) => {
          // A positive refusal on this connection invalidates a cached copy.
          // Losing the connection itself leaves a previous verified page usable.
          if (thread.tag === tag && thread.attached && host?.status === 'connected') thread.visuals?.delete(key);
          throw error;
        });
        const saved = thread.visuals ??= new Map();
        saved.delete(key);
        saved.set(key, html);
        if (saved.size > 4) saved.delete(saved.keys().next().value!);
        return { html };
      },
      previewFile: (path, read) => this.#threadRead(pick, HOST_PROTOCOL.features.previewFile,
        (connection, threadId) => connection.request('files/preview', { threadId, path, ...(read && { read }) })),
      reviewChanges: (source, path) => this.#threadRead(pick, HOST_PROTOCOL.features.worktreeReview,
        (connection, threadId) => connection.request('worktrees/review', { threadId, source, ...(path !== undefined && { path }) })),
      canChooseQueue: true,
      send: (text, attachments, intent) => this.#send(text, attachments, pick(), intent),
      removeQueued: (id) => {
        const followed = pick();
        if (!followed) return;
        if (followed.held.some((prompt) => prompt.id === id)) {
          // It leaves when the Host's `unqueued` event says so.
          void this.#report(keyOf(followed), async () => {
            await this.#connection(followed).request('queue/remove', { threadId: followed.threadId, queuedId: id });
          });
          return;
        }
        followed.queued = followed.queued.filter((prompt) => prompt.id !== id);
        this.#changed();
      },
      resumeQueue: () => this.#reportIn(pick(), async (followed) => {
        await this.#connection(followed).request('queue/resume', { threadId: followed.threadId });
      }),
      cancelTurn: () => this.#reportIn(pick(), async (followed) => {
        await this.#connection(followed).request('turn/cancel', { threadId: followed.threadId });
      }),
      reopenThread: () => this.#reportIn(pick(), (followed) => this.#reopen(followed)),
      updateAgent: () => this.#reportIn(pick(), (followed) => this.#updateAgent(followed)),
      respondToPermission: (requestId, optionId) => this.#answer(
        requestId,
        { permission: { outcome: { outcome: 'selected', optionId } } },
        { type: 'permission/resolved', requestId, optionId },
        pick(),
      ),
      respondToElicitation: (requestId, response) => this.#answer(
        requestId,
        { elicitation: response },
        { type: 'elicitation/resolved', requestId, response },
        pick(),
      ),
      setMode: (modeId) => this.#reportIn(pick(), async (followed) => {
        await this.#connection(followed).request('thread/setMode', { threadId: followed.threadId, modeId });
      }),
      dismissError: () => {
        const followed = pick();
        if (followed) this.#clearError(keyOf(followed));
      },
      dismissNotice: (id) => {
        const followed = pick();
        if (!followed) return;
        const key = keyOf(followed);
        const left = (this.#threadNotices.get(key) ?? []).filter((notice) => notice.id !== id);
        if (left.length > 0) this.#threadNotices.set(key, left);
        else this.#threadNotices.delete(key);
        this.#changed();
      },
      setConfigOption: (configId, value) => this.#reportIn(pick(), async (followed) => {
        // The change reaches every client, this one too, through the journal.
        await this.#connection(followed).request('thread/setConfigOption', typeof value === 'boolean'
          ? { threadId: followed.threadId, configId, type: 'boolean', value }
          : { threadId: followed.threadId, configId, value });
      }),
    };
  }

  /**
   * Runs an action in the thread `key`, whose failure the person reads in that thread's Block
   * (`threadErrors`), not from a caller. Doing it again takes the last failure away first.
   */
  async #report(key: string, action: () => Promise<void>) {
    this.#clearError(key);
    try {
      await action();
    } catch (error) {
      this.#fail(key, sentence(describe(error)));
    }
  }

  /**
   * Runs the closing or deleting of a thread. Its Block leaves the layout as it's asked, so a
   * failure has no Block to show in, and is the app's to say.
   */
  async #reportGone(action: () => Promise<void>) {
    this.#error = undefined;
    try {
      await action();
    } catch (error) {
      this.#error = sentence(describe(error));
      this.#changed();
    }
  }

  /** `#report`, in the thread an action picked; nothing when it picked none. */
  async #reportIn(followed: Followed | undefined, action: (followed: Followed) => Promise<void>) {
    if (followed) await this.#report(keyOf(followed), () => action(followed));
  }

  /** Says what failed in the thread `key`, in its Block. */
  #fail(key: string, message: string) {
    this.#threadErrors.set(key, message);
    this.#changed();
  }

  #clearError(key: string) {
    if (this.#threadErrors.delete(key)) this.#changed();
  }

  #capabilities(): ClientCapabilities {
    return { clientTools: Object.keys(this.#options.clientTools ?? {}) };
  }

  #entry(hostId: string, name: string): HostEntry {
    return { hostId, name, status: 'connecting', connected: false, threads: [], agents: [], stopped: false };
  }

  #changed() {
    this.#snapshot = undefined;
    if (this.#notifying) return;
    this.#notifying = true;
    (this.#options.schedule ?? nextFrame)(() => {
      this.#notifying = false;
      for (const listener of this.#listeners) listener();
    });
  }

  #backoff(attempt: number) {
    const backoff = this.#options.backoff ?? [1_000, 2_000, 5_000, 10_000, 30_000];
    return backoff[Math.min(attempt, backoff.length - 1)];
  }

  /** `record` is the pairing from now on, with the Hosts it last listed. */
  #adopt(record: DispatcherRecord): DispatcherEntry {
    const dispatcher: DispatcherEntry = {
      inbox: new Inbox(() => this.#changed()),
      record,
      key: this.#options.keyFor(record.keyId),
      status: 'connecting',
      connected: false,
      attempt: 0,
      relists: 0,
      stopped: false,
    };
    this.#dispatcher = dispatcher;
    this.#hosts = new Map((record.hosts ?? []).map(({ id, name }) => [id, this.#entry(id, name)]));
    return dispatcher;
  }

  /**
   * Proves the device to the Dispatcher again, then lists the Hosts and connects to each it's
   * connected to. A try still under way, as on a network that has since changed, is abandoned.
   */
  async #connectDispatcher() {
    const dispatcher = this.#dispatcher;
    if (this.#stopped || !dispatcher || dispatcher.stopped) return;
    clearTimeout(dispatcher.retry);
    dispatcher.retry = undefined;
    const previous = dispatcher.connection;
    this.#push.disconnect();
    dispatcher.inbox.disconnect();
    dispatcher.connection = undefined;
    previous?.close();
    dispatcher.connecting?.abort();
    const connecting = new AbortController();
    dispatcher.connecting = connecting;
    const timeout = this.#options.connectTimeout ?? 15_000;
    const timer = setTimeout(() => connecting.abort(new Error(`The Dispatcher didn't answer within ${timeout / 1_000} seconds.`)), timeout);
    dispatcher.status = dispatcher.connected || dispatcher.attempt > 0 ? 'reconnecting' : 'connecting';
    this.#changed();
    const { record, key } = dispatcher;
    const current = () => this.#dispatcher === dispatcher && dispatcher.connecting === connecting && !this.#stopped;
    let connection: DispatcherConnection | undefined;
    try {
      connection = await this.#routes.dispatcher({
        pairing: { url: record.url, dispatcherId: record.dispatcherId, deviceId: record.deviceId, key },
        client: this.#options.client,
        onClosed: (close) => { if (connection) this.#dispatcherClosed(dispatcher, connection, close); },
        onNotification: (notification) => { if (connection) this.#dispatcherNotified(dispatcher, connection, notification); },
        signal: connecting.signal,
      });
    } catch (error) {
      if (!current()) return;
      dispatcher.connecting = undefined;
      this.#dispatcherFailed(dispatcher, error);
      return;
    } finally {
      clearTimeout(timer);
    }
    if (!current()) {
      connection.close();
      return;
    }
    dispatcher.connecting = undefined;
    await this.#dispatcherConnected(dispatcher, connection);
  }

  async #dispatcherConnected(dispatcher: DispatcherEntry, connection: DispatcherConnection) {
    dispatcher.connection = connection;
    const features = connection.hello.features ?? [];
    const managed = features.includes('nativeDirectoryV1');
    const triggers = features.includes('nativeTriggersV1');
    if (!features.includes('nativeThreadsV2')) dispatcher.native = undefined;
    else if (dispatcher.native?.managed !== managed || dispatcher.native.triggers !== triggers) {
      const api = () => {
        if (this.#dispatcher !== dispatcher || dispatcher.stopped) throw new Error('Pairing changed.');
        return this.#dispatcherApi();
      };
      dispatcher.native = new NativeThreads(managed, (id) => async (events, signal) => {
        const current = api();
        let hostId = id;
        if (id !== nativeDirectory) {
          const owner = await current.request('threads/resolve', { threadId: id });
          if (owner.threadId !== id || owner.runtimeVersion !== 2 || !owner.hostId) {
            throw new Error('The owner does not support native Thread v2.');
          }
          hostId = owner.hostId;
        }
        if (current !== api() || signal?.aborted) throw new Error('Connection changed.');
        const { record, key } = dispatcher;
        const pairing = { url: record.url, dispatcherId: record.dispatcherId, deviceId: record.deviceId, key };
        return this.#routes.host({ pairing, hostId, client: this.#options.client })(events, signal);
      }, async () => {
        const { threads } = await api().request('threads/placements', {});
        return threads.filter(({ authority }) => authority.runtimeVersion === 2).map(({ authority }) => authority.threadId);
      }, triggers);
    }
    dispatcher.connected = true;
    dispatcher.status = 'connected';
    dispatcher.error = undefined;
    dispatcher.attempt = 0;
    dispatcher.relists = 0;
    this.#push.connect(connection);
    dispatcher.inbox.connect(connection);
    // A Mac's direct Host link may have survived a Dispatcher reconnect.
    for (const key of this.#shown) {
      const followed = this.#followed.get(key);
      if (followed?.remoteView && !followed.attached) this.#attach(followed);
    }
    this.#changed();
    void this.#listProjects(dispatcher);
    void this.#watchBots(dispatcher);
    await this.#listHosts();
  }

  /** The person's Projects, from a Dispatcher that keeps them (WVE-189): they group the Sessions. */
  async #listProjects(dispatcher: DispatcherEntry) {
    const connection = dispatcher.connection;
    if (!connection || connection.closed || !connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.projects)) return;
    try {
      const { projects } = await connection.request('projects/list', {});
      if (this.#dispatcher !== dispatcher) return;
      this.#projects = projects.map(projectSummary);
      this.#changed();
    } catch {
      // The Sessions show under their Hosts, as without Projects.
    }
  }

  /** A Project the Dispatcher just made or changed, in the list at once: it tells no one of it (no `projects/watch`). */
  #projectUpdated(project: Project): ProjectSummary {
    const summary = projectSummary(project);
    this.#projects = [...this.#projects.filter(({ id }) => id !== summary.id), summary].sort((left, right) => left.name.localeCompare(right.name));
    this.#changed();
    return summary;
  }

  /** Whether the Dispatcher keeps Projects and can be asked to change them now. */
  #canManageProjects() {
    const connection = this.#dispatcher?.connection;
    return Boolean(connection && !connection.closed && connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.projects));
  }

  /** Whether the Dispatcher supports cloning git Projects onto Hosts (`projects_clone`). */
  #canCloneProjects() {
    const connection = this.#dispatcher?.connection;
    return Boolean(connection && !connection.closed && connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.projectsClone));
  }

  #dispatcherFailed(dispatcher: DispatcherEntry, error: unknown) {
    const kind = error instanceof ConnectError ? error.kind : 'connection';
    switch (kind) {
      case 'unpaired':
        this.#haltDispatcher(dispatcher, 'refused', describe(error));
        return;
      case 'incompatible':
        this.#haltDispatcher(dispatcher, 'incompatible', describe(error));
        return;
      default:
        dispatcher.error = describe(error);
        this.#retryDispatcher(dispatcher);
    }
  }

  #dispatcherClosed(dispatcher: DispatcherEntry, connection: DispatcherConnection, close: { code?: number; reason?: string }) {
    if (dispatcher.connection !== connection) return;
    this.#push.disconnect();
    dispatcher.inbox.disconnect();
    dispatcher.connection = undefined;
    switch (close.code) {
      case HOST_PROTOCOL.websocket.closeRevoked:
        void this.#revoked();
        return;
      case HOST_PROTOCOL.websocket.closeUnauthenticated:
        this.#haltDispatcher(dispatcher, 'refused', `The Dispatcher closed the connection: ${close.reason || "this device isn't authenticated"}. Pair it again.`);
        return;
      default:
        // A dropped network or a Dispatcher restart: try again, backing off.
        dispatcher.error = close.reason || 'Its connection dropped.';
        this.#retryDispatcher(dispatcher);
    }
  }

  #retryDispatcher(dispatcher: DispatcherEntry) {
    clearTimeout(dispatcher.relist);
    dispatcher.relist = undefined;
    const delay = this.#backoff(dispatcher.attempt);
    dispatcher.attempt += 1;
    dispatcher.status = 'reconnecting';
    dispatcher.retry = setTimeout(() => void this.#connectDispatcher(), delay);
    this.#changed();
  }

  /** Lets go of the Dispatcher's connection and stops its timers. */
  #letGo(dispatcher: DispatcherEntry) {
    this.#push.disconnect();
    dispatcher.inbox.disconnect();
    clearTimeout(dispatcher.retry);
    clearTimeout(dispatcher.relist);
    dispatcher.retry = undefined;
    dispatcher.relist = undefined;
    dispatcher.connecting?.abort();
    dispatcher.connecting = undefined;
    const connection = dispatcher.connection;
    dispatcher.connection = undefined;
    connection?.close();
  }

  /**
   * Stops trying until the person asks, saying why. No Host is reached without the Dispatcher, so
   * their connections close too, and they stay listed as it last listed them.
   */
  #haltDispatcher(dispatcher: DispatcherEntry, status: DispatcherStatus, error: string) {
    this.#letGo(dispatcher);
    dispatcher.status = status;
    dispatcher.stopped = true;
    dispatcher.error = error;
    // This computer's own Host is reached without it.
    for (const entry of this.#hosts.values()) if (!entry.local) this.#closeHost(entry);
    this.#changed();
  }

  /**
   * The Dispatcher revoked this device (4000), on any of its connections, so its pairing is gone:
   * the app deletes its key and record, forgets the Hosts it listed, and says to pair again.
   */
  async #revoked() {
    const dispatcher = this.#dispatcher;
    if (!dispatcher || dispatcher.status === 'revoked') return;
    this.#haltDispatcher(dispatcher, 'revoked', 'The Dispatcher revoked this device, which has forgotten the pairing. Pair it again to reach your Hosts.');
    for (const entry of this.#hosts.values()) this.#closeHost(entry);
    this.#hosts = new Map();
    this.#forgetShown();
    this.#changed();
    await dispatcher.key.forget().catch(() => {});
    if (this.#dispatcher === dispatcher) await this.#options.storage.save(undefined);
  }

  /**
   * The Hosts the Dispatcher lists now, how each stands, and a connection to each it's connected
   * to. While one is away, it lists them again, backing off, so a Host that comes back is
   * connected once the Dispatcher is: it says nothing of its own when one does.
   */
  async #listHosts() {
    const dispatcher = this.#dispatcher;
    const connection = dispatcher?.connection;
    if (!dispatcher || !connection || connection.closed) return;
    clearTimeout(dispatcher.relist);
    dispatcher.relist = undefined;
    let hosts: DispatcherHost[];
    try {
      ({ hosts } = await connection.request('hosts/list', {}));
    } catch (error) {
      // A connection that ended shows in the Dispatcher's status.
      if (failedWith(error, CONNECTION_CLOSED)) return;
      this.#error = describe(error);
      this.#changed();
      return;
    }
    await this.#hostsListed(dispatcher, hosts);
  }

  /** The Hosts the Dispatcher listed: kept in its order, and connected to once it is. */
  async #hostsListed(dispatcher: DispatcherEntry, hosts: DispatcherHost[]) {
    if (this.#dispatcher !== dispatcher || dispatcher.stopped) return;
    clearTimeout(dispatcher.relist);
    dispatcher.relist = undefined;
    const before = this.#hosts;
    // A Host it no longer has is gone, with its threads; this computer's own stays.
    for (const [hostId, entry] of before) {
      if (entry.local || entry.durable || hosts.some((host) => host.hostId === hostId)) continue;
      this.#closeHost(entry);
      this.#unfollow(hostId);
    }
    this.#hosts = new Map(hosts.map((host) => {
      const entry = before.get(host.hostId) ?? this.#entry(host.hostId, host.name);
      entry.name = host.name;
      entry.listed = host;
      return [host.hostId, entry];
    }));
    for (const [id, entry] of before) if (entry.durable) this.#hosts.set(id, entry);
    const local = this.#local ? before.get(this.#local) : undefined;
    if (local && !this.#hosts.has(local.hostId)) this.#hosts.set(local.hostId, local);
    const connecting: Promise<void>[] = [];
    for (const entry of this.#hosts.values()) {
      if (entry.connection || entry.connecting || entry.stopped) continue;
      if (entry.durable) {
        if (!entry.retry) connecting.push(this.#connect(entry));
      } else if (entry.local) {
        // Its socket, whatever the Dispatcher says; a retry under way tries again itself.
        if (!entry.retry) connecting.push(this.#connect(entry));
      } else if (entry.listed?.connected) {
        connecting.push(this.#connect(entry));
      } else if (entry.listed) {
        entry.status = 'unreachable';
        entry.error = hostAway(entry.listed);
      }
    }
    this.#changed();
    await this.#keepHosts(dispatcher);
    await Promise.all(connecting);
    if (this.#dispatcher !== dispatcher) return;
    if ([...this.#hosts.values()].some((entry) => !entry.local && !entry.durable && !entry.connection && !entry.connecting && !entry.stopped)) this.#relist(dispatcher);
    else dispatcher.relists = 0;
  }

  /** Lists the Hosts again later, backing off, while one is away. */
  #relist(dispatcher: DispatcherEntry) {
    if (dispatcher.relist || !dispatcher.connection || dispatcher.stopped || this.#stopped) return;
    const delay = this.#backoff(dispatcher.relists);
    dispatcher.relists += 1;
    dispatcher.relist = setTimeout(() => {
      dispatcher.relist = undefined;
      void this.#listHosts();
    }, delay);
  }

  /** Keeps the Hosts it listed with the pairing, for when it can't be reached. */
  async #keepHosts(dispatcher: DispatcherEntry) {
    const hosts = [...this.#hosts.values()].filter((entry) => !entry.durable).map(({ hostId, name }) => ({ id: hostId, name }));
    if (JSON.stringify(hosts) === JSON.stringify(dispatcher.record.hosts ?? [])) return;
    dispatcher.record = { ...dispatcher.record, hosts };
    await this.#options.storage.save(dispatcher.record).catch(() => {});
  }

  /**
   * Has the Dispatcher carry a connection to the Host, says hello there, and once connected
   * attaches after the last position of the thread on screen. A try still under way, as on a
   * network that has since changed, is abandoned.
   */
  async #connect(entry: HostEntry) {
    const dispatcher = this.#dispatcher;
    const local = entry.local ? this.#routes.local : undefined;
    // This computer's own Host is reached without the Dispatcher; every other only through it.
    if (this.#stopped || !dispatcher || (!local && dispatcher.stopped)) return;
    clearTimeout(entry.retry);
    entry.retry = undefined;
    this.#drop(entry);
    entry.connecting?.abort();
    const connecting = new AbortController();
    entry.connecting = connecting;
    const timeout = this.#options.connectTimeout ?? 15_000;
    const how = local ? 'on its socket' : 'through the Dispatcher';
    const timer = setTimeout(() => connecting.abort(new Error(`${entry.name} didn't answer ${how} within ${timeout / 1_000} seconds.`)), timeout);
    // Any try after the first is reconnecting.
    entry.status = entry.connected || entry.status !== 'connecting' ? 'reconnecting' : 'connecting';
    this.#changed();
    const { record, key } = dispatcher;
    const pairing = { url: record.url, dispatcherId: record.dispatcherId, deviceId: record.deviceId, key };
    const current = () => this.#hosts.get(entry.hostId) === entry && entry.connecting === connecting && this.#dispatcher === dispatcher && !this.#stopped;
    let connection: HostConnection | undefined;
    try {
      connection = await HostConnection.connect({
        connector: local?.connector ?? this.#routes.host({ pairing, hostId: entry.hostId, client: this.#options.client }),
        client: this.#options.client,
        capabilities: this.#capabilities(),
        credentials: hostCredentials(Boolean(local)),
        // What it sends during hello, its close included, is answered by `connect` failing.
        onEvent: (event) => { if (connection) this.#event(entry, connection, event); },
        signal: connecting.signal,
      });
    } catch (error) {
      if (!current()) return;
      entry.connecting = undefined;
      this.#connectFailed(entry, error);
      return;
    } finally {
      clearTimeout(timer);
    }
    if (!current()) {
      connection.close();
      return;
    }
    entry.connecting = undefined;
    await this.#connected(entry, connection);
  }

  async #connected(entry: HostEntry, connection: HostConnection) {
    entry.connection = connection;
    entry.connected = true;
    entry.attempt = 0;
    entry.status = 'connected';
    entry.error = undefined;
    this.#changed();
    if (!entry.durable) await this.#loadAgents(entry);
    await this.#list(entry);
    if (entry.connection !== connection) return;
    if (!entry.durable) void this.#sessions.watch(entry.hostId, connection);
    if (this.#session?.hostId === entry.hostId) void this.#watchTerminals(this.#session);
    // Catch up on the threads on screen, after the last event this client handled.
    for (const key of this.#shown) {
      const followed = this.#followed.get(key);
      if (followed?.hostId === entry.hostId) this.#attach(followed);
    }
  }

  #connectFailed(entry: HostEntry, error: unknown) {
    const kind = error instanceof ConnectError ? error.kind : 'connection';
    switch (kind) {
      case 'connection':
        entry.status = 'reconnecting';
        entry.error = describe(error);
        this.#away(entry);
        return;
      case 'unavailable':
        entry.status = 'unreachable';
        entry.error = describe(error);
        this.#away(entry);
        return;
      case 'unpaired':
        if (this.#dispatcher) this.#haltDispatcher(this.#dispatcher, 'refused', describe(error));
        return;
      case 'refused':
        // 4002 follows the error: trying again would only be refused again.
        this.#halt(entry, 'disconnected', `The Host refused this device (${describe(error)}).`);
        return;
      case 'incompatible':
        this.#halt(entry, 'incompatible', describe(error));
        return;
    }
  }

  /**
   * A Host's connection failed or dropped: the Dispatcher lists the Hosts again before long, and
   * says whether it still reaches it. This computer's own Host is tried again on its socket,
   * backing off.
   */
  #away(entry: HostEntry) {
    this.#changed();
    if (this.#hosts.get(entry.hostId) !== entry) return;
    if (entry.local || entry.durable) {
      if (entry.retry || this.#stopped) return;
      const delay = this.#backoff(entry.attempt ?? 0);
      entry.attempt = (entry.attempt ?? 0) + 1;
      entry.retry = setTimeout(() => {
        entry.retry = undefined;
        void this.#connect(entry);
      }, delay);
      return;
    }
    if (this.#dispatcher) this.#relist(this.#dispatcher);
  }

  /** Stops trying until the person asks, saying why. */
  #halt(entry: HostEntry, status: HostStatus, error: string) {
    for (const followed of this.#followed.values()) {
      if (followed.hostId === entry.hostId) followed.visuals = undefined;
    }
    entry.status = status;
    entry.stopped = true;
    entry.error = error;
    this.#changed();
  }

  /** Lets go of a Host's connection without waiting for it to end, as when it may be on a network that's gone. */
  #drop(entry: HostEntry) {
    const connection = entry.connection;
    if (!connection) return;
    this.#lost(entry);
    connection.close();
  }

  /** Lets go of a Host's connection and any try under way. */
  #closeHost(entry: HostEntry) {
    clearTimeout(entry.retry);
    entry.retry = undefined;
    entry.connecting?.abort();
    entry.connecting = undefined;
    this.#drop(entry);
  }

  /** The Host's connection ended: steers on their way failed with it, and their senders say so. */
  #lost(entry: HostEntry) {
    entry.connection = undefined;
    // Replacing an unresponsive connection suppresses its late openFailed events.
    // A launch still waiting on that connection must release the New Session dialog.
    for (const [tag, creating] of this.#creating) {
      if (creating.hostId !== entry.hostId) continue;
      this.#creating.delete(tag);
      creating.reject(new Error(`Lost the connection to ${entry.name} while starting the thread. Check the Session before retrying.`));
    }
    for (const followed of this.#followed.values()) {
      if (followed.hostId !== entry.hostId) continue;
      followed.steering = [];
      followed.attached = false;
      followed.tag = undefined;
    }
    this.#changed();
  }

  /** Forgets what the app followed in a Host's threads, and leaves the one on screen. */
  #unfollow(hostId: string) {
    for (const [key, followed] of this.#followed) {
      if (followed.hostId === hostId) this.#followed.delete(key);
    }
    if (this.#selectedKey?.startsWith(`${hostId}/`)) this.#selectedKey = undefined;
    this.#shown = new Set([...this.#shown].filter((key) => !key.startsWith(`${hostId}/`)));
    this.#visible = this.#visible.filter((key) => this.#shown.has(key));
    if (this.#inspecting?.startsWith(`${hostId}/`)) this.#inspecting = undefined;
    this.#sessions.forget(hostId);
    if (this.#session?.hostId === hostId) this.#session = undefined;
  }

  /** The Host's agents, and the version each one's new threads launch. */
  async #loadAgents(entry: HostEntry) {
    const connection = entry.connection;
    if (!connection) return;
    try {
      entry.agents = (await connection.request('agents/list', {})).agents;
    } catch {
      entry.agents = [];
    }
    this.#changed();
  }

  /**
   * The Host's threads: watched, so they stay up to date (`threads/watch`), or listed once
   * (`threads/list`) from a Host that can't.
   */
  async #list(entry: HostEntry) {
    const connection = entry.connection;
    if (!connection) return;
    try {
      entry.threads = connection.supports(HOST_PROTOCOL.features.watch)
        ? (await connection.request('threads/watch', {})).threads
        : (await connection.request('threads/list', {})).threads;
      for (const listing of entry.threads) {
        this.#read.observe(threadKey(entry.hostId, listing.info.sessionId), listing.activity ?? undefined);
      }
      entry.listedThreads = true;
      this.#changed();
    } catch (error) {
      // A connection that ended shows in the Host's status.
      if (failedWith(error, CONNECTION_CLOSED)) return;
      this.#error = describe(error);
      this.#changed();
    }
  }

  /** A watched thread appeared or changed. */
  #listed(entry: HostEntry, listing: ThreadListing) {
    const index = entry.threads.findIndex(({ info }) => info.sessionId === listing.info.sessionId);
    if (index === -1) {
      entry.threads = [...entry.threads, listing];
    } else {
      // The Host keeps no title for a thread it no longer holds; the one it had still names it.
      const title = listing.info.title ?? entry.threads[index].info.title;
      entry.threads = entry.threads.map((current, at) => at === index ? { ...listing, info: { ...listing.info, ...(title ? { title } : {}) } } : current);
    }
    this.#read.observe(threadKey(entry.hostId, listing.info.sessionId), listing.activity ?? undefined);
    this.#changed();
  }

  #event(entry: HostEntry, connection: HostConnection, event: HostEvent) {
    if (entry.connection !== connection && event.type !== 'disconnected') return;
    switch (event.type) {
      case 'opened':
      case 'openFailed':
        this.#openAnswered(entry, event);
        return;
      case 'disconnected': {
        if (entry.connection !== connection) return;
        const attachCut = entry.attachCut;
        entry.attachCut = false;
        this.#lost(entry);
        switch (event.code) {
          case HOST_PROTOCOL.websocket.closeRevoked:
            // The Dispatcher revoked this device, which closes everything it carried.
            void this.#revoked();
            return;
          case HOST_PROTOCOL.websocket.closeUnauthenticated:
            this.#halt(entry, 'disconnected', `The Host closed the connection: ${event.reason || "this device isn't authenticated"}.`);
            return;
          case HOST_PROTOCOL.websocket.closeBehind:
            // Fell behind: catch up after the position, at once, unless an attach fell behind
            // before its answer came, whose position didn't move: then trying again at once
            // would ask for the same replay, so back off.
            entry.status = 'reconnecting';
            if (attachCut) this.#away(entry);
            else void this.#connect(entry);
            return;
          default:
            // A dropped network, a Host restart, or the Dispatcher's: the Dispatcher says
            // whether it still reaches the Host, backing off.
            entry.status = 'reconnecting';
            this.#away(entry);
            return;
        }
      }
      case 'notification':
        switch (event.method) {
          case 'thread/event':
            this.#journalEvent(entry, event.params);
            return;
          case 'thread/changed': {
            const { threadId, activity, clients, title, blank, mcpServers } = event.params;
            const followed = this.#followed.get(threadKey(entry.hostId, threadId));
            if (followed?.state) {
              followed.state = {
                ...followed.state,
                ...(activity ? { activity } : {}),
                ...(clients !== undefined && clients !== null ? { clients } : {}),
                ...(title ? { title } : {}),
                ...(blank !== undefined && blank !== null ? { blank } : {}),
                ...(mcpServers ? { mcpServers } : {}),
              };
            }
            const listing = entry.threads.find(({ info }) => info.sessionId === threadId);
            if (listing) {
              if (activity) listing.activity = activity;
              if (clients !== undefined && clients !== null) listing.clients = clients;
              if (title) listing.info = { ...listing.info, title };
              if (activity === 'running' || activity === 'idle') listing.lastActivityAt = Date.now();
            } else if (followed?.state && !followed.state.blank && !connection.supports(HOST_PROTOCOL.features.watch)) {
              // A new thread's first prompt lists it; a watched list hears of it anyway.
              void this.#list(entry);
            }
            this.#read.observe(threadKey(entry.hostId, threadId), activity ?? listing?.activity ?? undefined);
            this.#changed();
            return;
          }
          case 'threads/updated':
            this.#listed(entry, event.params.thread);
            return;
          case 'threads/removed': {
            const { threadId } = event.params;
            entry.threads = entry.threads.filter(({ info }) => info.sessionId !== threadId);
            this.#changed();
            return;
          }
          case 'pending/added': {
            const followed = this.#followed.get(threadKey(entry.hostId, event.params.threadId));
            if (followed) this.#pendingAdded(followed, connection, event.params.pending);
            return;
          }
          case 'pending/resolved': {
            const followed = this.#followed.get(threadKey(entry.hostId, event.params.threadId));
            if (followed) this.#pendingResolved(followed, connection, event.params);
            return;
          }
          // Not journaled: it's this client's to keep while the thread is on screen. The last
          // few are kept, so an agent that says a lot doesn't fill the Block.
          case 'thread/notice': {
            const key = threadKey(entry.hostId, event.params.threadId);
            if (!this.#followed.has(key)) return;
            const { severity, title, description } = event.params.notice;
            const notice: ThreadNotice = {
              id: this.#nextNotice++,
              severity: severity === 'warning' || severity === 'error' ? severity : 'info',
              title,
              ...(description ? { detail: description } : {}),
            };
            this.#threadNotices.set(key, [...(this.#threadNotices.get(key) ?? []), notice].slice(-3));
            this.#changed();
            return;
          }
          case 'thread/elicitationCompleted': {
            const followed = this.#followed.get(threadKey(entry.hostId, event.params.threadId));
            if (followed) this.#apply(followed, [{ type: 'elicitation/completed', notification: event.params.notification }]);
            return;
          }
          case 'terminals/updated':
            this.#terminalUpdated(entry.hostId, event.params.terminal);
            return;
          case 'terminals/removed': {
            const { id, scope } = event.params;
            const shown = this.#session;
            if (shown?.hostId === entry.hostId) {
              shown.watching?.changes.set(id, { scope });
            }
            if (shown?.hostId === entry.hostId && shown.terminals?.scope === scope) {
              shown.terminals = { scope, list: shown.terminals.list.filter((terminal) => terminal.id !== id) };
              this.#changed();
            }
            return;
          }
          case 'sessions/updated':
            this.#sessions.updated(entry.hostId, event.params.session);
            return;
          case 'sessions/ended':
            this.#sessions.ended(entry.hostId, event.params.directory);
            return;
          case 'agents/updateAvailable': {
            const { threadId, agentId, name, running, latest } = event.params;
            const followed = this.#followed.get(threadKey(entry.hostId, threadId));
            if (!followed) return;
            followed.update = { agentId, name, running, latest };
            this.#changed();
            // The Host tells open threads again once the agent is updated on it: what its new
            // threads launch may have changed.
            void this.#loadAgents(entry);
            return;
          }
          default:
            return;
        }
    }
  }

  #journalEvent(entry: HostEntry, notification: ThreadEventNotification) {
    const followed = this.#followed.get(threadKey(entry.hostId, notification.threadId));
    if (!followed || !followed.follower.accept(notification)) return;
    const history = followed.follower.isHistory(notification);
    const { event } = notification;
    if ((event.kind === 'turnStarted' || event.kind === 'turnSteered') && 'client' in event.origin) {
      followed.clients.set(event.origin.client.id, originLabel(event.origin));
    }
    this.#apply(followed, transcriptEvents(notification, { history, own: (origin) => this.#own(entry, origin) }), notification.at);
    if (followed.loading && !followed.follower.replaying) followed.loading = false;
    // What waits shows once the history before it has.
    if (!followed.pendingShown && !followed.follower.replaying) this.#showPending(followed);
    if (history) return;
    // The Host's queue, which a thread's state gave up to the journal's head.
    if (event.kind === 'queued') {
      followed.held.push(this.#heldPrompt(entry, { id: event.queuedId, prompt: event.prompt, origin: event.origin, queuedAt: notification.at }));
      this.#changed();
    } else if (event.kind === 'unqueued' || (event.kind === 'turnStarted' && event.queuedId)) {
      const id = event.queuedId;
      followed.held = followed.held.filter((prompt) => prompt.id !== id);
      if (followed.held.length === 0) followed.queuePaused = false;
      this.#changed();
    } else if (event.kind === 'queuePaused' || event.kind === 'queueResumed') {
      followed.queuePaused = event.kind === 'queuePaused';
      this.#changed();
    }
    if (event.kind === 'agentReopened') {
      // The new process says what prompts may carry now, and whether it steers.
      if (followed.state) followed.state = { ...followed.state, agent: event.agent };
      const version = event.agent.release?.version;
      if (followed.update && version) {
        followed.update = version === followed.update.latest ? undefined : { ...followed.update, running: version };
      }
    } else if (event.kind === 'turnEnded' && event.threadId === notification.threadId) {
      void this.#sendQueued(followed);
    }
  }

  /** A prompt in the Host's queue, as the composer shows it. */
  #heldPrompt(entry: HostEntry | undefined, queued: HostQueuedPrompt): QueuedPrompt {
    const own = entry ? this.#own(entry, queued.origin) : false;
    return {
      id: queued.id,
      ...queuedContent(queued.prompt),
      ...(own ? {} : { origin: originLabel(queued.origin) }),
    };
  }

  /** Whether a prompt came from this device: this connection, or an earlier one of it. */
  #own(entry: HostEntry, origin: TurnOrigin) {
    if (!('client' in origin)) return false;
    const connection = entry.connection;
    if (origin.client.id === connection?.clientId) return true;
    const device = connection?.hello.device?.name;
    return Boolean(device) && origin.client.device === device;
  }

  #selected(): Followed | undefined {
    return this.#selectedKey ? this.#followed.get(this.#selectedKey) : undefined;
  }

  /** Reject a delayed reply when the view left, reattached or changed authority. */
  async #threadRead<T>(pick: () => Followed | undefined, feature: string,
    request: (connection: HostConnection, threadId: string) => Promise<T>): Promise<T> {
    const followed = pick();
    if (!followed) throw new Error('This thread is no longer open.');
    const connection = this.#connection(followed);
    if (!connection.supports(feature)) throw new Error('Update this Host to open this view.');
    const { threadId, tag } = followed;
    const response = await request(connection, threadId).catch((error: unknown) => { throw new Error(describe(error)); });
    if (pick() !== followed || tag !== followed.tag || threadId !== followed.threadId || this.#connection(followed) !== connection) {
      throw new Error('This thread reconnected. Open the view again.');
    }
    return response;
  }

  /** The connection to a followed thread's Host, or why there isn't one. */
  #connection(followed: Followed): HostConnection {
    const entry = this.#hosts.get(followed.hostId);
    const connection = entry?.connection;
    if (!connection || connection.closed) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    if (!followed.attached) throw new Error('Wait for this thread to connect, then try again.');
    return connection;
  }

  /** Shows one thread alone, in front, attaching to it again if it was. */
  #select(key?: string) {
    this.#show(key ? [key] : [], key, true);
  }

  /**
   * The threads on screen from now on, and the one in front. Those no longer on screen are left,
   * and the new ones attached. `exactly`: these and no other, the one in front attached again;
   * otherwise a thread this device just started stays until a layout has shown it once.
   */
  #show(keys: string[], front: string | undefined, exactly: boolean, remoteViews?: string[]) {
    this.#visible = keys;
    const wanted = new Set(keys);
    if (this.#inspecting) wanted.add(this.#inspecting);
    if (front) wanted.add(front);
    if (this.#peeked) wanted.add(this.#peeked);
    for (const key of this.#fresh) {
      if (exactly || wanted.has(key)) this.#fresh.delete(key);
      else wanted.add(key);
    }
    const before = this.#shown;
    const changedViews = new Set(keys.filter((key) => (remoteViews || exactly)
      && Boolean(this.#followed.get(key)?.remoteView) !== Boolean(remoteViews?.includes(key))));
    const same = !changedViews.size && wanted.size === before.size && [...wanted].every((key) => before.has(key));
    if (same && front === this.#selectedKey && !exactly) return;
    this.#shown = wanted;
    for (const key of before) {
      const followed = wanted.has(key) ? undefined : this.#followed.get(key);
      if (followed) this.#leave(followed);
    }
    this.#selectedKey = front;
    this.#read.focus(front);
    this.#error = undefined;
    // A thread's failure is read in its Block: it goes with the Block.
    for (const key of this.#threadErrors.keys()) {
      if (!wanted.has(key)) this.#threadErrors.delete(key);
    }
    for (const key of this.#threadNotices.keys()) {
      if (!wanted.has(key)) this.#threadNotices.delete(key);
    }
    for (const key of wanted) {
      const again = changedViews.has(key) || (exactly && key === front);
      if (before.has(key) && !again) continue;
      this.#threadErrors.delete(key);
      const [hostId, ...rest] = key.split('/');
      let followed = this.#followed.get(key);
      if (!followed) {
        followed = this.#follow(hostId, rest.join('/'));
        this.#followed.set(key, followed);
      }
      if (remoteViews || exactly) followed.remoteView = remoteViews?.includes(key) ?? false;
      this.#attach(followed);
    }
    this.#changed();
  }

  #follow(hostId: string, threadId: string): Followed {
    return {
      hostId,
      threadId,
      follower: new JournalFollower(),
      transcript: createTranscript(threadId),
      held: [],
      queuePaused: false,
      queued: [],
      steering: [],
      updating: false,
      reopening: false,
      pending: [],
      attached: false,
      pendingShown: false,
      loading: false,
      clients: new Map(),
    };
  }

  /**
   * Stops receiving a thread. One nobody has prompted closes unless a Session's layout holds a
   * Block for it (so switching tabs or Sessions keeps the tab alive).
   */
  #leave(followed: Followed) {
    followed.attached = false;
    followed.tag = undefined;
    const connection = this.#hosts.get(followed.hostId)?.connection;
    const key = threadKey(followed.hostId, followed.threadId);
    const blank = followed.state?.blank ?? false;
    const held = blank && this.#sessions.hasThread(followed.hostId, followed.threadId);
    // One opened only to be read closes again, unless another client needs it.
    const peeked = this.#closeWhenLeft.delete(key);
    const close = !followed.remoteView && ((blank && !held) || peeked);
    void connection?.request('thread/detach', { threadId: followed.threadId, close: close ? 'ifUnused' : 'never' }).catch(() => {});
    if (close) this.#followed.delete(key);
    const entry = this.#hosts.get(followed.hostId);
    if (entry?.durable) this.#releaseRoute(entry);
  }

  #releaseRoute(entry: HostEntry) {
    if (this.#hosts.get(entry.hostId) !== entry) return;
    this.#hosts.delete(entry.hostId);
    this.#closeHost(entry);
  }

  #attach(followed: Followed) {
    if (followed.remoteView) void this.#resolveView(followed);
    else this.#openFollowed(followed);
  }

  async #resolveView(followed: Followed) {
    const { hostId, threadId } = followed;
    const key = keyOf(followed);
    if (hostId === durableRoute(threadId) && !this.#hosts.has(hostId)) {
      const api = this.#dispatcher?.connection;
      if (!api || api.closed) return;
      if (!api.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.durablePlacement)) {
        this.#fail(key, 'Durable Threads are unavailable on this Dispatcher.');
        return;
      }
      const route = this.#entry(hostId, 'Durable Thread');
      route.durable = true;
      this.#hosts.set(hostId, route);
      await this.#connect(route);
      return; // #connected resumes the still-visible view.
    }
    const connection = this.#hosts.get(hostId)?.connection;
    if (!connection) return;
    followed.attached = false;
    const tag = followed.tag = this.#nextTag++;
    const current = () => this.#shown.has(key) && this.#followed.get(key) === followed
      && followed.tag === tag && this.#hosts.get(hostId)?.connection === connection;
    try {
      const dispatcher = this.#dispatcherApi();
      if (!dispatcher.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.threadRuntimeV1)
        || !connection.supports(HOST_PROTOCOL.features.threadRuntimeV1)) {
        throw new Error('Update the Dispatcher and the owning Host to open this view.');
      }
      const owner = await dispatcher.request('threads/resolve', { hostId, threadId });
      if (!current() || this.#dispatcher?.connection !== dispatcher) return;
      if (owner.hostId !== hostId || owner.threadId !== threadId || owner.runtimeVersion !== 1) {
        throw new Error('The owning Host could not be verified.');
      }
      this.#threadErrors.delete(key);
      this.#openFollowed(followed);
    } catch (error) {
      if (!current()) return;
      followed.tag = undefined;
      this.#fail(key, describe(error));
    }
  }

  #openFollowed(followed: Followed) {
    const entry = this.#hosts.get(followed.hostId);
    const connection = entry?.connection;
    if (!entry || !connection) return;
    const listing = entry.threads.find(({ info }) => info.sessionId === followed.threadId);
    // A stale notification must never load a closed thread in its agent. The Host
    // enforces this on the attach itself, including after a link replacement.
    const inspecting = this.#inspecting === keyOf(followed);
    if (inspecting && !connection.supports('thread/observe')) {
      this.#fail(keyOf(followed), 'This Host cannot check the request safely.');
      return;
    }
    followed.tag = this.#nextTag++;
    connection.open({
      attach: {
        threadId: followed.threadId,
        ...(inspecting ? { observe: true } : {}),
        ...(followed.follower.position ? { after: followed.follower.position } : {}),
        // A thread the Host has no record of is named by its agent and directory.
        ...(listing && !followed.remoteView ? { agentId: listing.agentId, cwd: listing.info.cwd } : {}),
      },
    }, followed.tag);
  }

  #openAnswered(entry: HostEntry, event: Extract<HostEvent, { type: 'opened' | 'openFailed' }>) {
    const creating = this.#creating.get(event.tag);
    if (creating) {
      this.#creating.delete(event.tag);
      if (event.type === 'openFailed') {
        creating.reject(this.#explain(event.error, entry, creating.agentId));
        return;
      }
      creating.resolve(this.#created(entry, event.thread));
      return;
    }
    const followed = [...this.#followed.values()].find(({ hostId, tag }) => hostId === entry.hostId && tag === event.tag);
    if (!followed) return;
    followed.tag = undefined;
    if (event.type === 'openFailed') {
      followed.attached = false;
      if (failedWith(event.error, CONNECTION_CLOSED)) {
        // Reconnecting attaches again when this connection ends.
        entry.attachCut = true;
        return;
      }
      if (this.#inspecting === keyOf(followed)) {
        this.#fail(keyOf(followed), failedWith(event.error, HOST_PROTOCOL.errors.threadNotOpen)
          ? 'This request is no longer pending.' : describe(event.error));
        return;
      }
      // A blank thread that expired while away (idle grace or Host restart) has no record on the
      // Host: prune its stale Block from any Session layout instead of stranding an error pane.
      const unknown = failedWith(event.error, HOST_PROTOCOL.errors.unknownThread);
      const listed = entry.threads.some(({ info }) => info.sessionId === followed.threadId);
      if (!followed.remoteView && unknown && !listed && (!followed.state || followed.state.blank) && this.#sessions.hasThread(entry.hostId, followed.threadId)) {
        this.#followed.delete(keyOf(followed));
        this.#sessions.pruneThread(entry.hostId, followed.threadId);
        this.#changed();
        return;
      }
      if (!followed.state) this.#followed.delete(keyOf(followed));
      const agentId = entry.threads.find(({ info }) => info.sessionId === followed.threadId)?.agentId;
      this.#fail(keyOf(followed), `Couldn't open the thread: ${describe(this.#explain(event.error, entry, agentId))}`);
      return;
    }
    this.#opened(followed, event.thread);
  }

  #opened(followed: Followed, thread: OpenedThread) {
    followed.attached = true;
    const { reset } = followed.follower.opened(thread);
    if (reset) followed.visuals = undefined;
    const { state } = thread;
    const base = reset ? createTranscript(state.threadId) : followed.transcript;
    // A thread on screen that catches up after a reconnect keeps showing; one that opens, or
    // whose opening replay a reconnect cut short, waits for its history.
    followed.loading = followed.follower.replaying && (followed.loading || base.entries.length === 0);
    const events: AcpTranscriptEvent[] = [{ type: 'thread/loaded', modes: state.modes, configOptions: state.configOptions }];
    // Replayed history changes no turn state: what runs now is the thread's.
    const running = (state.turns ?? []).some(({ threadId }) => threadId === state.threadId);
    const loaded = events.reduce(reduceAcpEvent, base);
    followed.transcript = {
      ...loaded,
      title: state.title ?? base.title,
      turn: running ? { status: 'running' } : loaded.turn.status === 'running' ? { status: 'idle' } : loaded.turn,
    };
    followed.state = state;
    followed.update = state.update
      ? { agentId: state.update.agentId, name: state.update.name, running: state.update.running, latest: state.update.latest }
      : undefined;
    followed.pending = state.pending ?? [];
    const entry = this.#hosts.get(followed.hostId);
    followed.held = (state.queue ?? []).map((queued) => this.#heldPrompt(entry, queued));
    followed.queuePaused = Boolean(state.queuePaused) && followed.held.length > 0;
    // Requests shown before that no longer wait stopped while this device wasn't attached.
    if (!reset) followed.transcript = reduceAcpEvent(followed.transcript, { type: 'requests/settled', waiting: followed.pending.map(({ id }) => id) });
    followed.pendingShown = false;
    if (!followed.follower.replaying) this.#showPending(followed);
    for (const pending of followed.pending) {
      if (pending.kind === 'clientTool') this.#runIfMine(followed, pending);
    }
    this.#changed();
    if (!running && this.#inspecting !== keyOf(followed)) void this.#sendQueued(followed);
  }

  /** Shows a Session: its directory's terminals are listed and kept up to date while it's on screen. */
  #selectSession(key?: string) {
    const previous = this.#session;
    const next = key ? sessionOfKey(key) : undefined;
    if (previous && next && previous.hostId === next.hostId && previous.directory === next.directory) return;
    if (previous?.terminals) {
      void this.#hosts.get(previous.hostId)?.connection?.request('terminals/unwatch', { scope: previous.terminals.scope }).catch(() => {});
    }
    this.#session = next ? { ...next } : undefined;
    if (this.#session) void this.#watchTerminals(this.#session);
    this.#changed();
  }

  /**
   * Ends a Session for good: its Host closes its threads, ends its terminals and forgets it, and
   * tells every device (`sessions/ended`).
   */
  async #endSession(key: string) {
    const { hostId, directory } = sessionOfKey(key);
    const connection = this.#requestable(hostId);
    try {
      await connection.request('sessions/end', { directory });
    } catch (error) {
      if (failedWith(error, HOST_PROTOCOL.errors.sessionBusy)) throw new Error(busyWorktree(error));
      throw failed("Couldn't end the Session", error);
    }
    // Before the Host's own word of it arrives: it's gone here too.
    this.#sessions.ended(hostId, directory);
    if (this.#session?.hostId === hostId && this.#session.directory === directory) this.#selectSession(undefined);
  }

  #updateLayout(key: string, change: LayoutChange) {
    const { hostId, directory } = sessionOfKey(key);
    this.#sessions.update(hostId, directory, change);
  }

  #addToSession(key: string, added: { threads: string[]; terminals: string[] }) {
    const { hostId, directory } = sessionOfKey(key);
    this.#sessions.add(hostId, directory, added);
  }

  /** Lists the Session on screen's terminals, and keeps the list up to date while it's there. */
  #watchTerminals(shown: ShownSession, checking?: SessionLayout): Promise<boolean> {
    const connection = this.#hosts.get(shown.hostId)?.connection;
    if (!connection || connection.closed || !connection.supports(HOST_PROTOCOL.features.terminals)) return Promise.resolve(false);
    if (shown.watching?.connection === connection) return shown.watching.ready;
    const changes = new Map<string, TerminalChange>();
    const release = new Set<string>();
    const ready = connection.request('terminals/watch', { directory: shown.directory }).then(({ scope, terminals }) => {
      if (this.#session !== shown || this.#hosts.get(shown.hostId)?.connection !== connection) {
        release.add(scope);
        return false;
      }
      // Reapply notifications from any device that arrived before this
      // continuation ran, including exits. Never mix two worktrees.
      const list = new Map(terminals.filter((term) => term.scope === scope).map((term) => [term.id, term]));
      for (const [id, change] of changes) {
        if (change.scope !== scope) continue;
        if (!change.terminal) list.delete(id);
        else if (!change.startedHere || !list.has(id)) list.set(id, change.terminal);
      }
      shown.terminals = { scope, list: [...list.values()] };
      this.#changed();
      return true;
    }).catch(() => false).finally(() => {
      if (shown.watching?.changes === changes) shown.watching = undefined;
      // Two directories can resolve to the same worktree. Unwatching an earlier
      // request must not cancel the current watch before we even know its scope.
      const current = this.#session;
      for (const scope of release) {
        if (this.#hosts.get(shown.hostId)?.connection !== connection) break;
        if (current?.watching?.connection === connection) current.watching.release.add(scope);
        else if (current?.hostId !== shown.hostId || current.terminals?.scope !== scope) {
          void connection.request('terminals/unwatch', { scope }).catch(() => {});
        }
      }
    });
    shown.watching = { connection, changes, release, ready, checking };
    return ready;
  }

  /** A layout from another device can be newer than our terminal watch. A
   * miss alone must never remove its Block or end the entire Session. */
  async #confirmTerminalExits(key: string, ids: string[]): Promise<string[]> {
    const shown = this.#session;
    if (!shown?.terminals || sessionKey(shown.hostId, shown.directory) !== key) return [];
    const { scope } = shown.terminals;
    const { layout } = this.#sessions.open(shown.hostId, shown.directory);
    const connection = this.#hosts.get(shown.hostId)?.connection;
    if (!connection) return [];
    const current = () => this.#session === shown && shown.terminals?.scope === scope && !connection.closed
      && this.#sessions.open(shown.hostId, shown.directory).layout === layout
      && this.#hosts.get(shown.hostId)?.connection === connection;
    // A shared check must have started after receiving this layout. An
    // outstanding snapshot for the previous split can predate its terminals.
    if (shown.watching?.connection === connection && shown.watching.checking !== layout) {
      await shown.watching.ready;
      if (!current()) return [];
    }
    if (!await this.#watchTerminals(shown, layout) || !current()) return [];
    const live = new Set(shown.terminals.list.map(({ id }) => id));
    return ids.filter((id) => !live.has(id));
  }

  #terminalUpdated(hostId: string, terminal: HostTerminal, startedHere = false) {
    const shown = this.#session;
    if (!shown || shown.hostId !== hostId) return;
    if (shown.watching && (!startedHere || !shown.watching.changes.has(terminal.id))) {
      shown.watching.changes.set(terminal.id, { scope: terminal.scope, terminal, startedHere });
    }
    if (!shown.terminals || shown.terminals.scope !== terminal.scope) return;
    const { list } = shown.terminals;
    const index = list.findIndex(({ id }) => id === terminal.id);
    shown.terminals = {
      scope: terminal.scope,
      list: index === -1 ? [...list, terminal] : list.map((current, at) => at === index ? terminal : current),
    };
    this.#changed();
  }

  /** The Session on screen and its Host's connection, for a request about its terminals, or why there's none. */
  #sessionHost(): { shown: ShownSession; connection: HostConnection } {
    const shown = this.#session;
    if (!shown) throw new Error('No Session is open.');
    const entry = this.#hosts.get(shown.hostId);
    const connection = entry?.connection;
    if (!connection || connection.closed) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    return { shown, connection };
  }

  async #newTerminal(): Promise<string> {
    const { shown, connection } = this.#sessionHost();
    const front = this.#selected();
    try {
      const { terminal } = await connection.request('terminals/new', {
        directory: shown.directory,
        ...(front?.hostId === shown.hostId ? { openedFrom: front.threadId } : {}),
      });
      if (this.#session === shown && this.#hosts.get(shown.hostId)?.connection === connection) {
        this.#terminalUpdated(shown.hostId, terminal, true);
      }
      return terminal.id;
    } catch (error) {
      throw failed("Couldn't start a terminal", error);
    }
  }

  /** A terminal in a directory that needn't be the Session on screen's: its Session's first Block, which shows it. */
  async #startTerminal({ hostId, directory }: { hostId: string; directory: string }): Promise<StartedTerminal> {
    const connection = this.#requestable(hostId);
    if (!connection.supports(HOST_PROTOCOL.features.terminals)) throw new Error(`${this.#hosts.get(hostId)?.name ?? 'The Host'} has no terminals.`);
    try {
      // Its Session lists it once it's on screen: the one there now may be another's.
      const { terminal } = await connection.request('terminals/new', { directory });
      return { id: terminal.id, sessionKey: sessionKey(hostId, terminal.scope) };
    } catch (error) {
      throw failed("Couldn't start a terminal", error);
    }
  }

  async #attachTerminal(id: string): Promise<TerminalTicket> {
    const { shown, connection } = this.#sessionHost();
    const { ticket } = await connection.request('terminals/attach', { id });
    // On the Mac the core opens the stream, as the device the ticket is for, or on this Mac's
    // Host's own socket, and offers the page a WebSocket to it.
    const offered = await this.#routes.terminalStream?.({ hostId: shown.hostId, local: this.#hosts.get(shown.hostId)?.local === true });
    if (offered) return { url: offered, ticket };
    const record = this.#dispatcher?.record;
    if (!record) throw new Error('This device isn\'t paired with the Dispatcher.');
    // The Dispatcher carries the stream too, as this device: its ticket is this device's.
    return {
      url: record.url,
      ticket,
      carry: { dispatcherId: record.dispatcherId, deviceId: record.deviceId, keyId: record.keyId, host: shown.hostId },
    };
  }

  /** A Host's connection for its screens (WVE-236), refused as a `ScreenError` where it has none. */
  #screensOf(hostId: string): HostConnection {
    let connection: HostConnection;
    try {
      connection = this.#requestable(hostId);
    } catch (error) {
      throw new ScreenError('other', describe(error));
    }
    if (!connection.supports(HOST_PROTOCOL.features.screens)) {
      throw new ScreenError('unavailable', `${this.#hosts.get(hostId)?.name ?? 'The Host'} doesn't show its computer's windows: it's older than this app, or not on a Mac with weave-screen installed.`);
    }
    return connection;
  }

  // Check the entire route before offering a new Block, asking for window titles or issuing a
  // ticket. Permission checks are plain requests and still work through an older Dispatcher.
  #screenRoute(hostId: string) {
    const stream = this.#routes.screenStream;
    if (!stream) return { issue: 'Use the Weave app on Mac, iPad or iPhone to view Mac windows and desktops.' };
    const local = this.#hosts.get(hostId)?.local === true;
    if (!local) {
      const dispatcher = this.#dispatcher;
      if (!dispatcher?.connection || dispatcher.connection.closed) {
        return { issue: 'Reconnect to the Dispatcher to view Mac windows and desktops.' };
      }
      if (!dispatcher.connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.carryScreens)) {
        return { issue: `Update the Dispatcher on ${dispatcherComputer(dispatcher.record)} to view Mac windows and desktops.` };
      }
    }
    return { local, stream };
  }

  async #listScreens(hostId: string): Promise<ScreenWindow[]> {
    const connection = this.#screensOf(hostId);
    const route = this.#screenRoute(hostId);
    if (!route.stream) throw new ScreenError('unavailable', route.issue);
    try {
      return (await connection.request('screens/list', {})).windows;
    } catch (error) {
      throw screenError("Couldn't list the windows", error);
    }
  }

  /** Only an explicit picker choice initiates this operation. A layout
   * arriving from disk, a watcher or a reconnect never moves a Mac window. */
  async #keepWindow(key: string, block: SessionBlock, change: LayoutChange): Promise<void> {
    const { hostId, directory } = sessionOfKey(key);
    const connection = this.#screensOf(hostId);
    const source = screenOf(block);
    if (!connection.supports(HOST_PROTOCOL.features.screensAppWindows) || !source?.binding || !source.pid) {
      throw new ScreenError('unavailable', 'Update weave and weave-screen on the Mac to keep app windows.');
    }
    const saved = await new Promise<HostSession | undefined>((resolve) => this.#sessions.update(hostId, directory, change, resolve));
    const current = saved && findBlock(this.#sessions.open(hostId, saved.directory).layout, block.id)?.block;
    if (!saved || !current || this.#hosts.get(hostId)?.connection !== connection || connection.closed
        || screenSource(hostId, current) !== screenSource(hostId, block)) {
      throw new ScreenError('unavailable', 'The App Block changed or could not be saved. Choose the window again.');
    }
    try {
      await connection.request('screens/keepWindow', {
        directory: saved.directory, window: source.window, pid: source.pid, binding: source.binding,
      });
    } catch (error) {
      throw screenError("Couldn't keep this window", error);
    }
  }

  async #attachScreen(hostId: string, window: number, pid?: number, binding?: string): Promise<ScreenTicket> {
    const connection = this.#screensOf(hostId);
    if (binding && !connection.supports(HOST_PROTOCOL.features.screensAppWindows)) {
      throw new ScreenError('unavailable', 'This Mac needs an updated Host to open App Blocks.');
    }
    if (window === 0 && !connection.supports(HOST_PROTOCOL.features.screensDesktop)) {
      throw new ScreenError('unavailable', 'Update weave and weave-screen on the Mac to open a Virtual Desktop.');
    }
    if (window !== 0 && (!pid || pid < 0)) {
      throw new ScreenError('unknownWindow', 'Select the window again to verify its owner.');
    }
    const route = this.#screenRoute(hostId);
    if (!route.stream) throw new ScreenError('unavailable', route.issue);
    const { local, stream } = route;
    const attach = () => connection.request('screens/attach', { window, ...(window !== 0 && pid ? { pid } : {}), ...(binding ? { binding } : {}) });
    let ticket: string;
    try {
      ({ ticket } = await attach());
    } catch (error) {
      if (!binding || !failedWith(error, HOST_PROTOCOL.errors.screenPermission)) {
        throw screenError("Couldn't show the window", error);
      }
      // A failed preflight can end an assignment even when macOS reports
      // both grants again. Check without prompting, then ask once for the
      // same binding. Only a new selection may ever keep a window again.
      const access = await connection.request('screens/permissions', {}).catch(() => undefined);
      if (!access) throw new ScreenError('unavailable', 'Couldn’t check access on the Mac. Try again.');
      if (!access.screenRecording || !access.accessibility) {
        const setting = !access.screenRecording ? 'Screen & System Audio Recording' : 'Accessibility';
        throw new ScreenError('permission', `On the Mac, allow Weave in System Settings → Privacy & Security → ${setting}.`);
      }
      try {
        ({ ticket } = await attach());
      } catch (retry) {
        if (failedWith(retry, HOST_PROTOCOL.errors.screenPermission)) {
          throw new ScreenError('unavailable', 'The Mac couldn’t verify access to this window. Make sure it’s unlocked and try again.');
        }
        throw screenError("Couldn't show the window", retry);
      }
    }
    // This Mac's own Host hands its windows' surfaces to the core's layers (WVE-236, the local path).
    const layers = local && connection.supports(HOST_PROTOCOL.features.screensSurfaces) ? this.#routes.screenLayers : undefined;
    try {
      return { url: await stream.call(this.#routes, { hostId, local }), ticket, ...(layers ? { layers } : {}) };
    } catch (error) {
      throw new ScreenError('other', describe(error));
    }
  }

  /** Shows what waits in a thread, once its replay is done. */
  #showPending(followed: Followed) {
    followed.pendingShown = true;
    const connection = this.#hosts.get(followed.hostId)?.connection;
    this.#apply(followed, followed.pending.flatMap((pending) => this.#pendingEvents(followed, pending, connection)));
  }

  /** A pending request as the transcript shows it; a client tool call this device runs shows only as the agent's tool call. */
  #pendingEvents(followed: Followed, pending: PendingRequest, connection?: HostConnection): AcpTranscriptEvent[] {
    const threadId = pending.threadId ?? undefined;
    switch (pending.kind) {
      case 'permission':
        return [{ type: 'permission/requested', requestId: pending.id, request: pending.request, threadId }];
      case 'elicitation':
        return [{ type: 'elicitation/requested', requestId: pending.id, request: pending.request, threadId }];
      case 'clientTool':
        if (pending.target === connection?.clientId) return [];
        return [{ type: 'clientTool/requested', requestId: pending.id, tool: pending.tool, runner: followed.clients.get(pending.target) ?? 'another client', threadId }];
      default:
        return [];
    }
  }

  #pendingAdded(followed: Followed, connection: HostConnection, pending: PendingRequest) {
    followed.pending = [...followed.pending.filter(({ id }) => id !== pending.id), pending];
    if (pending.kind === 'clientTool') this.#runIfMine(followed, pending, connection);
    if (followed.pendingShown) this.#apply(followed, this.#pendingEvents(followed, pending, connection));
    this.#changed();
  }

  #pendingResolved(followed: Followed, connection: HostConnection, resolved: PendingResolvedNotification) {
    followed.pending = followed.pending.filter(({ id }) => id !== resolved.pendingId);
    const status = resolved.outcome === 'answered'
      ? resolved.by === connection.clientId ? 'answered' : 'elsewhere'
      : resolved.outcome;
    this.#apply(followed, [{ type: 'request/resolved', requestId: resolved.pendingId, status }]);
    this.#changed();
  }

  /**
   * Answers a pending request of the thread on screen, showing the answer at once. Another
   * client's answer, the turn ending or the agent withdrawing it may have come first: the Host
   * says so with `pending/resolved`, which the card shows, and the answer isn't tried again.
   */
  async #answer(requestId: string, answer: Pick<AnswerPendingRequest, 'permission' | 'elicitation'>, shown: AcpTranscriptEvent, followed: Followed | undefined) {
    const pending = followed?.pending.find(({ id }) => id === requestId);
    // One no longer waiting says why already.
    if (!followed || !pending) return;
    this.#clearError(keyOf(followed));
    this.#apply(followed, [shown]);
    try {
      await this.#connection(followed).request('pending/answer', { threadId: followed.threadId, pendingId: requestId, ...answer });
    } catch (error) {
      const waiting = followed.pending.some(({ id }) => id === requestId);
      if (failedWith(error, HOST_PROTOCOL.errors.alreadyResolved)) {
        // Resolved without this device hearing how: it no longer waits, whoever answered.
        if (waiting) {
          followed.pending = followed.pending.filter(({ id }) => id !== requestId);
          this.#apply(followed, [{ type: 'request/resolved', requestId, status: 'ended' }]);
        }
        return;
      }
      // An answer lost with the connection shows again on attaching, if the request still waits.
      if (failedWith(error, CONNECTION_CLOSED)) return;
      if (waiting) this.#apply(followed, this.#pendingEvents(followed, pending));
      this.#fail(keyOf(followed), failedWith(error, HOST_PROTOCOL.errors.notTarget)
        ? 'That request is for another client.'
        : `Couldn't answer: ${describe(error)}`);
    }
  }

  /** Runs a client tool call aimed at this connection, and answers it with what it gave. */
  #runIfMine(followed: Followed, pending: PendingKind<'clientTool'>, connection = this.#hosts.get(followed.hostId)?.connection) {
    if (!connection || pending.target !== connection.clientId || this.#running.has(pending.id)) return;
    this.#running.add(pending.id);
    void (async () => {
      const tool = this.#options.clientTools?.[pending.tool];
      const result = tool
        ? await tool(pending.arguments).catch((error: unknown) => toolError(describe(error)))
        : toolError(`This client doesn't run ${pending.tool}.`);
      try {
        await connection.request('pending/answer', { threadId: followed.threadId, pendingId: pending.id, clientTool: result });
      } catch (error) {
        // Cancelled meanwhile, or the connection ended, which cancels it too.
        if (!failedWith(error, HOST_PROTOCOL.errors.alreadyResolved) && !failedWith(error, CONNECTION_CLOSED)) {
          this.#fail(keyOf(followed), `Couldn't answer the agent's ${pending.tool} call: ${describe(error)}`);
        }
      } finally {
        this.#running.delete(pending.id);
      }
    })();
  }

  /** Applies events to a followed thread's transcript; a journal event's `at` dates the entries it touches. */
  #apply(followed: Followed, events: AcpTranscriptEvent[], at?: number) {
    if (events.length === 0) return;
    followed.transcript = events.reduce(
      (transcript, event) => at === undefined ? reduceAcpEvent(transcript, event) : reduceJournalEvent(transcript, event, at),
      followed.transcript,
    );
    this.#changed();
  }

  async #listDirectory({ hostId, path, hidden }: { hostId: string; path?: string; hidden?: boolean }): Promise<DirectoryListing> {
    const entry = this.#hosts.get(hostId);
    const connection = entry?.connection;
    if (!entry || !connection || connection.closed) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    try {
      const listed = await connection.request('files/list', { ...(path ? { path } : {}), ...(hidden ? { hidden } : {}) });
      return {
        path: listed.path,
        ...(listed.parent ? { parent: listed.parent } : {}),
        home: listed.home,
        directories: listed.entries.filter(({ kind }) => kind === 'directory').map(({ name }) => name),
        files: listed.entries.filter(({ kind }) => kind === 'file').map(({ name }) => name),
        truncated: listed.truncated ?? false,
      };
    } catch (error) {
      // The Host says why in the error's data: "/x doesn't exist".
      if (error instanceof HostError && typeof error.data === 'string') throw new Error(error.data);
      throw error;
    }
  }

  /** A Host's connection for a request the person waits on, or why there's none. */
  #requestable(hostId: string): HostConnection {
    const entry = this.#hosts.get(hostId);
    const connection = entry?.connection;
    if (!entry || !connection || connection.closed) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    return connection;
  }

  async #listWorktrees({ hostId, path }: { hostId: string; path: string }): Promise<RepositoryListing | undefined> {
    const connection = this.#requestable(hostId);
    try {
      const listed = await connection.request('worktrees/list', { repo: path });
      return {
        repo: listed.repo,
        ...(listed.remote ? { remote: listed.remote } : {}),
        ...(listed.defaultBranch ? { defaultBranch: listed.defaultBranch } : {}),
        worktrees: listed.worktrees.map((worktree) => ({
          path: worktree.path,
          ...(worktree.branch ? { branch: worktree.branch } : {}),
          ...(worktree.head ? { head: worktree.head } : {}),
          primary: worktree.primary ?? false,
          changes: worktree.changes ?? false,
          threads: worktree.threads ?? [],
        })),
      };
    } catch (error) {
      if (failedWith(error, HOST_PROTOCOL.errors.notARepository)) return undefined;
      throw failed("Couldn't list the repository's worktrees", error);
    }
  }

  async #listWorktreeBases({ hostId, ...request }: ListBases) {
    const connection = this.#requestable(hostId);
    if (!connection.supports(HOST_PROTOCOL.features.worktreeBases)) throw new Error('Update the Host to search Git branches.');
    try {
      const { branches, nextCursor, hasOrigin } = await connection.request('worktrees/bases', request);
      return {
        hasOrigin,
        branches: branches.map(({ name, remote, head, fetch }) => ({
          name, head, ...(remote ? { remote } : {}), ...(fetch ? { fetch } : {}),
        })),
        ...(nextCursor != null ? { nextCursor } : {}),
      };
    } catch (error) {
      throw failed("Couldn't list Git branches", error);
    }
  }

  async #createWorktree({ hostId, repo, branch, base, fetchFrom, requireLocal }: NewCheckout): Promise<string> {
    const connection = this.#requestable(hostId);
    if ((fetchFrom || requireLocal) && !connection.supports(HOST_PROTOCOL.features.worktreeBases)) {
      throw new Error('Update the Host to use this branch, or choose a local checkout.');
    }
    try {
      const created = await connection.request('worktrees/create', {
        repo, branch, ...(base ? { base } : {}), ...(fetchFrom ? { fetchFrom } : {}), ...(requireLocal ? { requireLocal } : {}),
      });
      if (created.branch !== branch || (requireLocal && created.createdBranch)) {
        throw new Error('The checkout changed. Check the worktree and choose it again.');
      }
      return created.path;
    } catch (error) {
      throw failed("Couldn't make the worktree", error);
    }
  }

  async #removeWorktree({ hostId, path, force }: { hostId: string; path: string; force?: boolean }): Promise<WorktreeRemoval> {
    const connection = this.#requestable(hostId);
    try {
      const removed = await connection.request('worktrees/remove', { path, ...(force ? { force } : {}) });
      return { outcome: 'removed', ...(removed.branch ? { branch: removed.branch } : {}), branchDeleted: removed.branchDeleted ?? false };
    } catch (error) {
      if (failedWith(error, HOST_PROTOCOL.errors.uncommittedChanges)) return { outcome: 'hasChanges' };
      if (failedWith(error, HOST_PROTOCOL.errors.worktreeBusy)) throw new Error(busyWorktree(error));
      throw failed("Couldn't remove the worktree", error);
    }
  }

  /** Starts a thread and opens it; it rejects saying why the Host couldn't. */
  #create(input: { hostId: string; cwd: string; agentId: string }): Promise<CreatedThread> {
    const entry = this.#hosts.get(input.hostId);
    const connection = entry?.connection;
    if (!entry || !connection || connection.closed) {
      return Promise.reject(new Error(`${entry?.name ?? 'The Host'} isn't connected.`));
    }
    const tag = this.#nextTag++;
    return new Promise((resolve, reject) => {
      this.#creating.set(tag, { hostId: input.hostId, agentId: input.agentId, resolve, reject });
      connection.open({ create: { agentId: input.agentId, cwd: input.cwd } }, tag);
    });
  }

  #created(entry: HostEntry, thread: OpenedThread): CreatedThread {
    const key = threadKey(entry.hostId, thread.state.threadId);
    const followed = this.#follow(entry.hostId, thread.state.threadId);
    this.#followed.set(key, followed);
    // On screen from now, beside the others: the layout it's placed in says which stay.
    this.#shown.add(key);
    this.#fresh.add(key);
    this.#selectedKey = key;
    this.#read.focus(key);
    this.#opened(followed, thread);
    const { cwd, git } = thread.state;
    return { key, sessionKey: sessionKey(entry.hostId, git?.worktree ?? cwd) };
  }

  async #send(text: string, attachments: PromptAttachment[] = [], followed: Followed | undefined, intent?: 'queue') {
    if (!followed) return;
    this.#clearError(keyOf(followed));
    const prompt: QueuedPrompt = { id: `prompt-${this.#nextLocal++}`, text, ...(attachments.length > 0 ? { attachments } : {}) };
    try {
      const connection = this.#connection(followed);
      if (followed.transcript.turn.status === 'running') {
        if (intent === 'queue' || !this.#canSteer(followed, connection)) {
          await this.#enqueue(followed, connection, prompt);
          return;
        }
        if (await this.#steer(followed, connection, prompt)) return;
      }
      await this.#start(followed, connection, prompt);
    } catch (error) {
      const explained = this.#explain(error, this.#hosts.get(followed.hostId), followed.state?.agent.id);
      this.#fail(keyOf(followed), sentence(describe(explained)));
      throw explained;
    }
  }

  /** Sends a steer; false when no turn was running, so it should start one instead. */
  async #steer(followed: Followed, connection: HostConnection, prompt: QueuedPrompt): Promise<boolean> {
    followed.steering.push({ ...prompt, steering: true });
    this.#changed();
    try {
      const answer = await connection.request('turn/steer', { threadId: followed.threadId, prompt: threadPrompt(followed, prompt) });
      // A steer the agent took shows where it joined the turn, from the journal.
      return answer.outcome === 'steered';
    } finally {
      followed.steering = followed.steering.filter(({ id }) => id !== prompt.id);
      this.#changed();
    }
  }

  /** Starts a turn with the prompt, shown at once; one already running (another client's) queues it. */
  async #start(followed: Followed, connection: HostConnection, prompt: QueuedPrompt) {
    const localId = `${followed.threadId}:local:${prompt.id}`;
    const blocks = threadPrompt(followed, prompt);
    const before = followed.transcript.turn;
    followed.transcript = reduceAcpEvent(queueOptimisticPrompt(followed.transcript, localId, blocks), { type: 'turn/started' });
    this.#changed();
    try {
      await connection.request('turn/start', { threadId: followed.threadId, prompt: blocks });
    } catch (error) {
      const entries = followed.transcript.entries.filter(({ id }) => id !== localId);
      if (error instanceof HostError && error.code === HOST_PROTOCOL.errors.turnRunning) {
        followed.transcript = { ...followed.transcript, entries, turn: { status: 'running' } };
        this.#changed();
        await this.#enqueue(followed, connection, prompt, true);
        return;
      }
      followed.transcript = { ...followed.transcript, entries, turn: before };
      this.#changed();
      throw error;
    }
  }

  /**
   * Queues a message for after the running turn: in the Host's queue, where every client sees it
   * and the Host starts it, or here for a Host without one, `first` putting it at the front.
   */
  async #enqueue(followed: Followed, connection: HostConnection, prompt: QueuedPrompt, first = false) {
    const blocks = threadPrompt(followed, prompt);
    if (connection.supports(HOST_PROTOCOL.features.queue)) {
      // It shows when the Host's `queued` event says so.
      await connection.request('queue/add', { threadId: followed.threadId, prompt: blocks });
      return;
    }
    if (first) followed.queued.unshift(prompt);
    else followed.queued.push(prompt);
    this.#changed();
  }

  /** Sends the next message queued here, once no turn runs. */
  async #sendQueued(followed: Followed) {
    if (!followed.attached || followed.transcript.turn.status === 'running') return;
    const next = followed.queued.shift();
    if (!next) return;
    this.#changed();
    try {
      await this.#start(followed, this.#connection(followed), next);
    } catch (error) {
      followed.queued.unshift(next);
      this.#fail(keyOf(followed), `Couldn't send the queued message: ${describe(this.#explain(error, this.#hosts.get(followed.hostId), followed.state?.agent.id))}`);
    }
  }

  /** A newer version is out; it's `available` once the Host's new threads launch another version than the thread runs. */
  #updateNotice(update: NonNullable<Followed['update']>, entry?: HostEntry): AgentUpdateNotice {
    const launches = entry?.agents.find(({ id }) => id === update.agentId)?.version;
    return launches && launches !== update.running ? { ...update, available: launches } : update;
  }

  /** Whether Send steers: the Host takes steers and the thread's agent advertises them. */
  #canSteer(followed: Followed, connection = this.#hosts.get(followed.hostId)?.connection): boolean {
    if (!connection?.supports(HOST_PROTOCOL.features.steer)) return false;
    return meta(followed.state?.agent.initialize, '_meta', 'steering', 'supported') === true;
  }

  async #reopen(followed: Followed | undefined) {
    if (!followed) return;
    const connection = this.#connection(followed);
    followed.reopening = true;
    this.#changed();
    try {
      await connection.request('thread/reopen', { threadId: followed.threadId });
    } finally {
      followed.reopening = false;
      this.#changed();
    }
  }

  /**
   * The Host takes the thread's agent to its newest version, then the thread moves there, unless
   * it runs that version already. The thread moves even if the person has gone to another.
   */
  async #updateAgent(followed: Followed | undefined) {
    const agentId = followed?.update?.agentId;
    if (!followed || !agentId) return;
    const entry = this.#hosts.get(followed.hostId);
    const connection = this.#connection(followed);
    followed.updating = true;
    this.#changed();
    let version: string;
    try {
      ({ version } = await connection.request('agents/update', { agentId }));
    } catch (error) {
      throw this.#explain(error, entry, agentId);
    } finally {
      followed.updating = false;
    }
    // Other open threads can move too, even if the Host doesn't repeat the update notice.
    if (entry) void this.#loadAgents(entry);
    if (version === followed.update?.running) {
      followed.update = undefined;
      this.#changed();
      return;
    }
    await this.#reopen(followed);
  }

  async #rename(key: string, title: string) {
    const [hostId, ...rest] = key.split('/');
    const entry = this.#hosts.get(hostId);
    const connection = entry?.connection;
    if (!entry || !connection || connection.closed) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    try {
      // The new title comes back to every client: in the journal, and as the thread's change.
      await connection.request('thread/rename', { threadId: rest.join('/'), title });
    } catch (error) {
      if (error instanceof HostError && typeof error.data === 'string') throw new Error(`Couldn't rename it: ${error.data}.`);
      throw error;
    }
  }

  async #close(key: string) {
    const followed = this.#followed.get(key);
    const [hostId, ...rest] = key.split('/');
    const entry = this.#hosts.get(hostId);
    const connection = entry?.connection;
    if (!entry || !connection) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    await connection.request('thread/close', { threadId: rest.join('/') }).catch((error: unknown) => {
      throw failed("Couldn't close the thread", error);
    });
    if (followed) this.#followed.delete(key);
    this.#shown.delete(key);
    this.#visible = this.#visible.filter((shown) => shown !== key);
    if (this.#inspecting === key) this.#inspecting = undefined;
    this.#fresh.delete(key);
    if (this.#selectedKey === key) this.#selectedKey = undefined;
    if (entry.durable) {
      this.#releaseRoute(entry);
      this.#changed();
    } else await this.#list(entry);
  }

  async #delete(key: string) {
    const [hostId, ...rest] = key.split('/');
    const threadId = rest.join('/');
    const entry = this.#hosts.get(hostId);
    const connection = entry?.connection;
    if (!entry || !connection) throw new Error(`${entry?.name ?? 'The Host'} isn't connected.`);
    const agentId = entry.threads.find(({ info }) => info.sessionId === threadId)?.agentId ?? this.#followed.get(key)?.state?.agent.id;
    await connection.request('thread/delete', { threadId, ...(agentId ? { agentId } : {}) }).catch((error: unknown) => {
      throw failed("Couldn't delete the thread", error);
    });
    this.#followed.delete(key);
    this.#shown.delete(key);
    this.#visible = this.#visible.filter((shown) => shown !== key);
    if (this.#inspecting === key) this.#inspecting = undefined;
    this.#fresh.delete(key);
    discardComposerDraft(key);
    this.#read.forget(key);
    if (this.#selectedKey === key) this.#selectedKey = undefined;
    entry.threads = entry.threads.filter(({ info }) => info.sessionId !== threadId);
    this.#changed();
    await this.#list(entry);
  }

  /** An error as the person should read it: an agent that needs signing in says how. */
  #explain(error: unknown, entry?: HostEntry, agentId?: string): Error {
    if (error instanceof HostError && error.code === AUTH_REQUIRED) {
      const agent = entry?.agents.find(({ id }) => id === agentId);
      const name = agent?.name ?? agentId ?? 'The agent';
      return new Error(`${name} needs signing in. Run \`weave agents login --agent ${agentId ?? '<agent>'}\` on the Host's computer, then try again.`);
    }
    if (error instanceof HostError && error.code === HOST_PROTOCOL.errors.forbidden) {
      return new Error(`${error.message}. That's done on the Host's computer.`);
    }
    if (error instanceof HostError && error.code === HOST_PROTOCOL.errors.agentDidNotStart) {
      return new Error(didNotStart(error, entry));
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  /**
   * Pairs with the Dispatcher with a code `weave pair` showed, in place of any pairing
   * before, then lists its Hosts. The Hosts an earlier version paired with go.
   */
  async #pair(input: { url: string; code: string; name?: string }) {
    const url = websocketUrl(input.url);
    const { keyId, key } = await this.#options.newKey();
    let connection: DispatcherConnection | undefined;
    let adopted: DispatcherEntry | undefined;
    try {
      connection = await this.#routes.pair({
        url,
        code: input.code.replaceAll(/[\s-]/g, ''),
        name: input.name?.trim() || this.#options.deviceName,
        key,
        client: this.#options.client,
        onClosed: (close) => { if (adopted && connection) this.#dispatcherClosed(adopted, connection, close); },
        onNotification: (notification) => { if (adopted && connection) this.#dispatcherNotified(adopted, connection, notification); },
      });
    } catch (error) {
      await key.forget().catch(() => {});
      throw error instanceof ConnectError ? new Error(error.message) : error;
    }
    const { id, device } = connection.hello;
    if (!id || !device) {
      connection.close();
      await key.forget().catch(() => {});
      throw new Error('The Dispatcher paired no device. Is it a weave Dispatcher?');
    }
    let name = new URL(url).hostname;
    try {
      name = (await connection.request('dispatcher/status', {})).name || name;
    } catch {
      // Its address names it well enough.
    }
    await this.#unpair();
    const record: DispatcherRecord = { dispatcherId: id, name, url, deviceId: device.id, keyId };
    await this.#options.storage.save(record);
    adopted = this.#adopt(record);
    this.#error = undefined;
    if (this.#local) this.#adoptLocal();
    else await this.#findLocal();
    await this.#dispatcherConnected(adopted, connection);
  }

  /** Lets go of the Dispatcher, its Hosts and their threads, and deletes its key. */
  async #unpair() {
    const dispatcher = this.#dispatcher;
    if (!dispatcher) return;
    if (this.#push.supported) await this.#within(this.#push.withdraw());
    this.#letGo(dispatcher);
    for (const entry of this.#hosts.values()) this.#closeHost(entry);
    this.#hosts = new Map();
    this.#forgetShown();
    this.#dispatcher = undefined;
    // A revoked device's key went already.
    if (dispatcher.status !== 'revoked') await dispatcher.key.forget().catch(() => {});
  }

  /** Lets go of every thread and Session on screen, and the Projects, as the pairing goes. */
  #forgetShown() {
    this.#sessions.clear();
    this.#followed.clear();
    this.#shown = new Set();
    this.#fresh.clear();
    this.#selectedKey = undefined;
    this.#session = undefined;
    this.#projects = [];
    this.#bots = undefined;
    this.#canAddBots = false;
    this.#canSetBotAvatars = false;
    this.#canMarkBotRead = false;
    this.#peeked = undefined;
    this.#visible = [];
    this.#inspecting = undefined;
    this.#closeWhenLeft.clear();
  }

  /** Forgets the pairing: the Dispatcher lists this device until it's revoked there. */
  async #forget() {
    await this.#unpair();
    await this.#options.storage.save(undefined);
    this.#changed();
  }

  #openThread(key: string, followed: Followed): OpenThread {
    return {
      key,
      transcript: followed.transcript,
      attached: followed.attached,
      canSteer: this.#canSteer(followed),
      queued: [...followed.steering, ...followed.held, ...followed.queued],
      ...(followed.queuePaused && followed.held.length > 0 ? { queuePaused: true } : {}),
      canAttachImages: followed.state?.agent.initialize.agentCapabilities?.promptCapabilities?.image === true,
      canAttachTextFiles: followed.state?.agent.initialize.agentCapabilities?.promptCapabilities?.embeddedContext === true,
      ...(followed.update
        ? { update: { ...this.#updateNotice(followed.update, this.#hosts.get(followed.hostId)), ...(followed.state?.blank ? { blank: true } : {}) } }
        : {}),
      ...(followed.updating ? { updating: true } : {}),
      ...(followed.reopening ? { reopening: true } : {}),
      ...(followed.loading || (this.#inspecting === key && !followed.pendingShown) ? { loading: true } : {}),
      ...(this.#hosts.get(followed.hostId)?.connection?.supports(HOST_PROTOCOL.features.mcpServers)
        ? { mcpServers: followed.state?.mcpServers ?? [] }
        : {}),
    };
  }

  /**
   * The Session on screen, once its Host has listed its threads: with no layout yet, an empty
   * tab, and with what its Host counts as its own.
   */
  #openSession(): { session?: OpenSession } {
    const shown = this.#session;
    const entry = shown ? this.#hosts.get(shown.hostId) : undefined;
    if (!shown || !entry?.listedThreads) return {};
    const { hostId, directory } = shown;
    const { layout, saved, own } = this.#sessions.open(hostId, directory);
    return {
      session: {
        key: sessionKey(hostId, directory),
        hostId,
        directory,
        layout,
        saved,
        ...(own ? { own } : {}),
        ...(shown.movedFrom ? { movedFrom: shown.movedFrom } : {}),
        ...(shown.terminals ? { terminals: shown.terminals.list.map(terminalSummary) } : {}),
      },
    };
  }

  #model(): AppModel {
    const hosts: HostSummary[] = [];
    const durableRoutes: HostSummary[] = [];
    const threads: ThreadSummary[] = [];
    const agents: Record<string, AgentChoice[]> = {};
    const selected = this.#selected();
    const dispatcher = this.#dispatcher;
    for (const entry of this.#hosts.values()) {
      const { hostId } = entry;
      (entry.durable ? durableRoutes : hosts).push({
        id: hostId,
        name: entry.name,
        status: entry.status,
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.watchPending) ? { reportsRequests: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.listFiles) ? { canBrowse: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.previewFile) ? { canPreview: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.worktreeReview) ? { canReviewGit: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.rename) ? { canRename: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.threadRuntimeV1)
          && this.#dispatcher?.connection?.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.threadRuntimeV1)
          ? { canViewThreads: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.worktrees) ? { canWorktree: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.worktreeBases) ? { canListBases: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.terminals) ? { canTerminals: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.sessionsEnd) ? { canEndSessions: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.reposClone) ? { canClone: true } : {}),
        ...(entry.connection?.hello.host.projectsRoot ? { projectsRoot: entry.connection.hello.host.projectsRoot } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.screens) ? { canScreens: true, screenIssue: this.#screenRoute(hostId).issue } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.screensAppWindows) ? { canAppWindows: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.screensDesktop) ? { canScreenDesktop: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.screensDisplay) ? { canScreenDisplays: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.screensInput) ? { canScreenInput: true } : {}),
      });
      if (!entry.durable) agents[hostId] = entry.agents.map(({ id, name }) => ({ id, name }));
      const agentName = (agentId: string) => entry.agents.find(({ id }) => id === agentId)?.name ?? agentId;
      for (const listing of entry.threads) {
        threads.push({
          key: threadKey(hostId, listing.info.sessionId),
          hostId: hostId,
          threadId: listing.info.sessionId,
          ...(listing.info.title ? { title: listing.info.title } : {}),
          agentId: listing.agentId,
          agentName: agentName(listing.agentId),
          cwd: listing.info.cwd,
          ...(listing.git ? { git: threadGit(listing.git) } : {}),
          state: listing.state,
          ...(listing.activity ? { activity: listing.activity } : {}),
          clients: listing.clients ?? 0,
          headless: listing.headless ?? false,
          lastActivityAt: listing.lastActivityAt ?? (listing.info.updatedAt ? Date.parse(listing.info.updatedAt) : undefined),
          ...(listing.lastMessage ? { lastMessage: listing.lastMessage } : {}),
          ...(listing.lastMessageAt !== undefined && listing.lastMessageAt !== null ? { lastMessageAt: listing.lastMessageAt } : {}),
          ...(listing.startedBy ? { startedBy: { key: threadKey(listing.startedByHost ?? hostId, listing.startedBy), label: '' } } : {}),
          ...(listing.continuedIn ? { continuedIn: { key: threadKey(hostId, listing.continuedIn), label: '' } } : {}),
        });
      }
      // Threads on screen the list doesn't have yet, such as a new one nobody has prompted.
      for (const key of this.#shown) {
        const state = key.startsWith(`${hostId}/`) ? this.#followed.get(key)?.state : undefined;
        if (!state || entry.threads.some(({ info }) => info.sessionId === state.threadId)) continue;
        threads.push({
          key: threadKey(hostId, state.threadId),
          hostId: hostId,
          threadId: state.threadId,
          ...(state.title ? { title: state.title } : {}),
          agentId: state.agent.id,
          agentName: state.agent.name,
          cwd: state.cwd,
          ...(state.git ? { git: threadGit(state.git) } : {}),
          state: 'open',
          activity: state.activity,
          clients: state.clients,
          headless: false,
          lastActivityAt: Date.now(),
        });
      }
    }
    labelStarters(threads, hosts);
    const open: Record<string, OpenThread> = {};
    for (const key of this.#shown) {
      const followed = this.#followed.get(key);
      if (followed) open[key] = this.#openThread(key, followed);
    }
    return {
      ...(this.#starting ? { starting: true } : {}),
      ...(this.#push.supported ? { canRegisterPush: true } : {}),
      ...(dispatcher?.status !== 'revoked' && dispatcher?.inbox.snapshot ? { inbox: dispatcher.inbox.snapshot } : {}),
      ...(dispatcher
        ? {
            dispatcher: {
              id: dispatcher.record.dispatcherId,
              name: dispatcherComputer(dispatcher.record),
              url: dispatcher.record.url,
              status: dispatcher.status,
              ...(dispatcher.error ? { error: dispatcher.error } : {}),
            },
          }
        : {}),
      hosts,
      ...(dispatcher?.native ? { native: dispatcher.native } : {}),
      ...(durableRoutes.length ? { durableRoutes } : {}),
      ...(dispatcher?.connection?.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.durablePlacement)
        ? { canPlaceDurable: true } : {}),
      threads,
      agents,
      ...(this.#projects.length > 0 ? { projects: this.#projects } : {}),
      ...(this.#canManageProjects() ? { canManageProjects: true } : {}),
      ...(this.#canCloneProjects() ? { canCloneProjects: true } : {}),
      known: this.#sessions.known(),
      ...this.#openSession(),
      open,
      selectedKey: this.#selectedKey,
      thread: selected && this.#selectedKey ? open[this.#selectedKey] ?? this.#openThread(this.#selectedKey, selected) : undefined,
      unread: this.#read.unread(),
      ...(this.#bots
        ? {
            bots: [...this.#bots.values()]
              .map((bot) => {
                const summary = botSummary(bot);
                if (!summary.lastMessage && summary.thread) {
                  const listing = this.#hosts.get(summary.hostId)?.threads.find(({ info }) => info.sessionId === summary.thread);
                  if (listing?.lastMessage) summary.lastMessage = listing.lastMessage;
                  if (summary.lastMessageAt === undefined && listing?.lastMessageAt !== undefined && listing.lastMessageAt !== null) {
                    summary.lastMessageAt = listing.lastMessageAt;
                  }
                }
                return summary;
              })
              .sort((left, right) => left.name.localeCompare(right.name)),
          }
        : {}),
      ...(this.#bots && this.#canAddBots ? { canAddBots: true } : {}),
      ...(this.#bots && this.#canSetBotAvatars ? { canSetBotAvatars: true } : {}),
      ...(this.#bots && this.#canMarkBotRead ? { canMarkBotRead: true } : {}),
      ...(this.#error ? { error: this.#error } : {}),
      ...(this.#threadErrors.size > 0 ? { threadErrors: Object.fromEntries(this.#threadErrors) } : {}),
      ...(this.#threadNotices.size > 0 ? { threadNotices: Object.fromEntries(this.#threadNotices) } : {}),
    };
  }
}

/**
 * Name the thread that started each delegated one: its title, and its Host when that's another,
 * as for a thread another Host's agent started through the Dispatcher (ADR 0029). The starter
 * may be on a Host the Dispatcher no longer lists, or gone, and is named as well as it can be
 * then. A thread's successor is named by its title too (WVE-168).
 */
export function labelStarters(threads: ThreadSummary[], hosts: readonly HostSummary[]) {
  const byKey = new Map(threads.map((thread) => [thread.key, thread]));
  for (const thread of threads) {
    if (thread.continuedIn) {
      const successor = byKey.get(thread.continuedIn.key);
      const label = successor?.title ? `“${successor.title}”` : 'another thread';
      thread.continuedIn = { key: thread.continuedIn.key, label };
    }
    if (!thread.startedBy) continue;
    const { key } = thread.startedBy;
    const hostId = key.slice(0, key.indexOf('/'));
    const starter = byKey.get(key);
    const starterName = starter?.title ? `“${starter.title}”` : 'another thread';
    const host = hostId === thread.hostId ? '' : ` on ${hosts.find(({ id }) => id === hostId)?.name ?? 'another Host'}`;
    thread.startedBy = { key, label: `from ${starterName}${host}` };
  }
}
