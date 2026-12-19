import { NativeThreads, nativeDirectory, threadId as nativeId } from './native-threads';
import { Inbox } from './inbox';
import { PushRegistration } from './push';
import { promptBlocks } from '@/chat/prompt-blocks';
import type {
  AgentChoice, AppActions, CloneProjectInput,
  CloneProjectProgress,
  ScheduleAction,
  ScheduleRun,
  ScheduleSummary, DirectoryListing,
  AppModel,
  LayoutChange,
  ListBases,
  NewCheckout,
  OpenSession, ProjectChange,
  ProjectSummary, DispatcherStatus,
  HostStatus,
  HostSummary, RepositoryListing,
  TerminalSummary,
  StartedTerminal,
  ScreenTicket,
  TerminalTicket, ThreadSummary,
  WorktreeRemoval
} from '@/app/app-controller';
import { sessionKey, sessionOfKey } from '@/app/app-controller';
import { ScreenError } from '@/screen/screens';
import { screenOf, screenSource } from '@/session/blocks';
import { findBlock } from '@/session/layout';
import { CONNECTION_CLOSED, ConnectError, HostConnection, HostError, type HostEvent } from './connection';
import type { DeviceKey } from './device-key';
import type { DispatcherConnection, DispatcherNotification, SocketOpener } from './dispatcher';
import { type Routes, hostCredentials, webRoutes } from './routes';
import { HostSessions } from './sessions';
import {
  HOST_PROTOCOL,
  type ClientInfo, type DispatcherHost, type HostSession,
  type HostTerminal,
  type Occurrence, type Project, type Schedule,
  type ScreenWindow,
  type SessionBlock,
  type SessionLayout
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
  /** No more tries until the person asks: the Host refuses this device, or speaks another protocol. */
  stopped: boolean;
  /** This computer's own Host, reached over its socket rather than through the Dispatcher. */
  local?: boolean;
  /** Reconnecting to this computer's own Host, which the Dispatcher's listing doesn't drive. */
  retry?: ReturnType<typeof setTimeout>;
  attempt?: number;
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

/**
 * An error in words. A Host's refusal says why in its `data`; its message is JSON-RPC's name for
 * the code ("Invalid request"), which tells the person nothing.
 */
const describe = (error: unknown) => {
  if (error instanceof HostError && typeof error.data === 'string' && error.data.trim()) return error.data.trim();
  return error instanceof Error ? error.message : String(error);
};

/** The service includes "Dispatcher on " in its default name. Keep the pairing unchanged. */
const dispatcherComputer = ({ name }: DispatcherRecord) => name.replace(/^Dispatcher on (?=\S)/, '');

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
  prompt: typeof schedule.prompt === 'string' ? schedule.prompt : schedule.prompt.map((block) => block.text).join(' '),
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
  readonly #sessions: HostSessions;
  #session?: ShownSession;
  #projects: ProjectSummary[] = [];
  readonly #listeners = new Set<() => void>();
  #error?: string;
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

  // A machine status probe does not subscribe to a Thread or start one.
  #answers(_entry: HostEntry, connection: HostConnection) {
    return this.#within(connection.request('host/status', {}).then(() => !connection.closed, () => false));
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
    selectThread() {},
    closeThread: retiredThread,
    renameThread: retiredThread,
    deleteThread: retiredThread,
    send: retiredThread,
    removeQueued: retiredThread,
    resumeQueue: retiredThread,
    cancelTurn: retiredThread,
    reopenThread: retiredThread,
    updateAgent: retiredThread,
    respondToPermission: retiredThread,
    respondToElicitation: retiredThread,
    setMode: retiredThread,
    setConfigOption: retiredThread,
    selectSession: (key) => this.#selectSession(key),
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
    listDirectory: (input) => this.#listDirectory(input),
    listWorktrees: (input) => this.#listWorktrees(input),
    listWorktreeBases: (input) => this.#listWorktreeBases(input),
    createWorktree: (input) => this.#createWorktree(input),
    removeWorktree: (input) => this.#removeWorktree(input),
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
    botSchedules: async (id) => {
      try {
        const connection = this.#dispatcherApi();
        if (nativeId(id)) {
          const { schedules } = await connection.request('schedules/list', {});
          return schedules.filter((s) => typeof s.prompt === 'string' && s.thread === id).map(scheduleSummary);
        }
        throw new Error('Choose a native Bot.');
      } catch (error) {
        throw refused("Couldn't list its schedules", error);
      }
    },
    addBotSchedule: async (bot, { name, prompt, zone, at, cron, missed }) => {
      try {
        const { schedule } = await this.#dispatcherApi().request('schedules/add', {
          thread: bot, name, prompt: [{ type: 'text', text: prompt }], zone, missed, overlap: 'skip',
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
  };

  /** The Dispatcher's API, for a request the person waits on, or why there's none. */
  #dispatcherApi(): DispatcherConnection {
    const connection = this.#dispatcher?.connection;
    if (!connection || connection.closed) throw new Error(`The Dispatcher${this.#dispatcher ? ` on ${dispatcherComputer(this.#dispatcher.record)}` : ''} can't be reached now.`);
    return connection;
  }
  #dispatcherNotified(dispatcher: DispatcherEntry, connection: DispatcherConnection, notification: DispatcherNotification) {
    if (dispatcher.connection !== connection || this.#dispatcher !== dispatcher) return;
    if (notification.method === 'inbox/changed') return dispatcher.inbox.refresh();
  }
  #entry(hostId: string, name: string): HostEntry {
    return { hostId, name, status: 'connecting', connected: false, stopped: false };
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
    const managed = features.includes(HOST_PROTOCOL.dispatcher.features.nativeDirectory);
    const triggers = features.includes(HOST_PROTOCOL.dispatcher.features.nativeTriggers);
    if (!features.includes(HOST_PROTOCOL.dispatcher.features.nativeThreads)) dispatcher.native = undefined;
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
      }, triggers, this.#routes.saveTreeFile && ((file, progress, signal) => {
        api(); // Check this view still belongs to the active pairing.
        const { dispatcherId, deviceId } = dispatcher.record;
        return this.#routes.saveTreeFile!({ dispatcherId, deviceId }, file, progress, signal);
      }), this.#routes.projectFolder && ((project, action) => {
        api();
        const { dispatcherId, deviceId } = dispatcher.record;
        return this.#routes.projectFolder!({ dispatcherId, deviceId }, project, action);
      }), this.#routes.projectSync && ((project, action) => {
        // Local inspection and pause still work offline. The native command
        // checks both identifiers against the actual pairing on every call.
        const { dispatcherId, deviceId } = dispatcher.record;
        return this.#routes.projectSync!({ dispatcherId, deviceId }, project, action);
      }));
    } else dispatcher.native.reconnected();
    dispatcher.connected = true;
    dispatcher.status = 'connected';
    dispatcher.error = undefined;
    dispatcher.attempt = 0;
    dispatcher.relists = 0;
    this.#push.connect(connection);
    dispatcher.inbox.connect(connection);
    this.#changed();
    void this.#listProjects(dispatcher);
    await this.#listHosts();
  }

  /** The person's Projects, from a Dispatcher that keeps them (WVE-189): they group the Sessions. */
  async #listProjects(dispatcher: DispatcherEntry) {
    const connection = dispatcher.connection;
    if (connection?.hello.features?.includes('cloudProjectsV1')) {
      this.#projects=[];
      this.#changed();
      return;
    }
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
    return Boolean(connection && !connection.closed && !connection.hello.features?.includes('cloudProjectsV1') && connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.projects));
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
      if (entry.local || hosts.some((host) => host.hostId === hostId)) continue;
      this.#closeHost(entry);
      this.#unfollow(hostId);
    }
    this.#hosts = new Map(hosts.map((host) => {
      const entry = before.get(host.hostId) ?? this.#entry(host.hostId, host.name);
      entry.name = host.name;
      entry.listed = host;
      return [host.hostId, entry];
    }));
    const local = this.#local ? before.get(this.#local) : undefined;
    if (local && !this.#hosts.has(local.hostId)) this.#hosts.set(local.hostId, local);
    const connecting: Promise<void>[] = [];
    for (const entry of this.#hosts.values()) {
      if (entry.connection || entry.connecting || entry.stopped) continue;
      if (entry.local) {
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
    if ([...this.#hosts.values()].some((entry) => !entry.local && !entry.connection && !entry.connecting && !entry.stopped)) this.#relist(dispatcher);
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
    const hosts = [...this.#hosts.values()].map(({ hostId, name }) => ({ id: hostId, name }));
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
    if (entry.connection !== connection) return;
    void this.#sessions.watch(entry.hostId, connection);
    if (this.#session?.hostId === entry.hostId) void this.#watchTerminals(this.#session);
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
    if (entry.local) {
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

  #lost(entry: HostEntry) {
    entry.connection = undefined;
    this.#changed();
  }
  #unfollow(hostId: string) {
    this.#sessions.forget(hostId);
    if (this.#session?.hostId === hostId) this.#session = undefined;
  }

  #event(entry: HostEntry, connection: HostConnection, event: HostEvent) {
    if (entry.connection !== connection && event.type !== 'disconnected') return;
    switch (event.type) {
      case 'disconnected': {
        if (entry.connection !== connection) return;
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
            entry.status = 'reconnecting';
            void this.#connect(entry);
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
          default:
            return;
        }
    }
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
    try {
      const { terminal } = await connection.request('terminals/new', {
        directory: shown.directory,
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
    this.#session = undefined;
    this.#projects = [];
  }

  /** Forgets the pairing: the Dispatcher lists this device until it's revoked there. */
  async #forget() {
    await this.#unpair();
    await this.#options.storage.save(undefined);
    this.#changed();
  }

  #openSession(): { session?: OpenSession } {
    const shown = this.#session;
    const entry = shown ? this.#hosts.get(shown.hostId) : undefined;
    if (!shown || !entry?.connected) return {};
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
    const threads: ThreadSummary[] = [];
    const agents: Record<string, AgentChoice[]> = {};
    const dispatcher = this.#dispatcher;
    for (const entry of this.#hosts.values()) {
      const { hostId } = entry;
      hosts.push({
        id: hostId,
        name: entry.name,
        status: entry.status,
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.watchPending) ? { reportsRequests: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.listFiles) ? { canBrowse: true } : {}),
        ...(entry.connection?.supports(HOST_PROTOCOL.features.previewFile) ? { canPreview: true } : {}),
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
      threads,
      agents,
      ...(this.#projects.length > 0 ? { projects: this.#projects } : {}),
      ...(this.#canManageProjects() ? { canManageProjects: true } : {}),
      ...(this.#canCloneProjects() ? { canCloneProjects: true } : {}),
      known: this.#sessions.known(),
      ...this.#openSession(),
      unread: new Set(),
      ...(this.#error ? { error: this.#error } : {}),
    };
  }
}

// The fixture controller still models Host transcripts. The live controller
// routes all Thread actions through NativeThreads.
function retiredThread(): never {
  throw new Error('Open a native Thread through the Dispatcher.');
}
