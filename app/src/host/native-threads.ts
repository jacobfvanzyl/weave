// A carried channel switches to Thread v2 immediately after hosts/open.
// The pairing and the proof stay in Routes, including on the Apple shells.
import { PairedAgent, type Change, type Request } from '../../../durable/ag-ui/paired';
import type { LocalFolder } from './project-folder';
import type { LocalSync } from './project-sync';
import { ProjectDirectory, type CloudProject } from './cloud-projects';
import { reviews } from './compute-reviews';
import { LinkedClients } from './linked-clients';
import type { ComputeReview } from '../../../protocol/thread/v2';
export type { ComputeReview } from '../../../protocol/thread/v2';
import { WorkingTreeFiles, type TreeDownload } from './working-tree';
import { agUIEnabled } from './interaction';
import { compile } from '@earendil-works/pi-schema';
import schema from '../../../protocol/thread/thread.v2.schema.json';
import type { Action, Body, Cursor, DirectoryReply, DirectoryRequest, Frame, Item, ResourceAction, ResourceResult } from '../../../protocol/thread/v2';
import type { Connector, Transport } from './connection';
import type {
  CommandAction,
  CommandResult,
  ProcessAction,
  ProcessResult,
  ThreadOverview,
} from '../../../protocol/thread/v2';
import { collectPages, validOverview, processSummary, type ProcessSummary } from './work-pages';
export type { ThreadOverview, DecisionRef } from '../../../protocol/thread/v2';
export type {
  CommandAction,
  CommandResult,
  CommandInfo,
  NamedComputer,
  TreeAttachment,
  ProcessAction,
  ProcessInfo,
  ProcessResult,
} from '../../../protocol/thread/v2';
export type { ResourceChoices, ResourceOption } from '../../../protocol/thread/v2';

export class CommandRefusal extends Error {}
export const processId = (id: unknown): id is string => typeof id === 'string' && /^wp-[\w-]{22}$/.test(id);
export const processSelection = (id: string) => 'process/' + id;
export function selectedProcess(key?: string) {
  const id = key?.startsWith('process/') ? key.slice(8) : undefined;
  return processId(id) ? id : undefined;
}

export type State = Extract<Body, { kind: 'state' }>;
type Mutation = Extract<Body, { kind: 'command' | 'manage' }>;
export type Entry = { cursor: Cursor; item: Item; message?: Change['message'] };
export type Snapshot = {
  entries: Entry[];
  state?: State;
  interrupt?: Request['interrupt'];
  online: boolean;
  error?: string;
  sending?: Mutation;
  accepted?: Mutation;
  uncertain?: Mutation;
};

export const threadId = (value: unknown): value is string => typeof value === 'string' && /^wt-[\w-]{22}$/.test(value);
const frames = compile(schema);
const resourceChoices = compile({ $defs: schema.$defs, $ref: '#/$defs/ResourceChoices' });
const timeout = 15000;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
export const nativeDirectory = 'runtime:durable:directory';
export const selection = (id: string) => 'native/' + id;
export function selectedNative(key?: string) {
  const id = key?.startsWith('native/') ? key.slice(7) : undefined;
  return threadId(id) ? id : undefined;
}

export class NativeThreads {
  constructor(
    readonly managed: boolean,
    private readonly route: (id: string) => Connector,
    private readonly placements: () => Promise<string[]>,
    readonly triggers = false,
    readonly download?: TreeDownload,
    readonly projectFolder?: LocalFolder,
    readonly projectSync?: LocalSync,
  ) {}

  // Labels come from the paired directory or a conversation already read
  // on this device. They never leave this pairing or enter local storage.
  #titles = new Map<string, string>();
  #bots = new Map<string, string>();
  bots = () => this.#bots;
  #loading?: Promise<void>;
  loadBots() {
    return this.#loading ??= this.#readBots().finally(() => { this.#loading = undefined; });
  }
  async #readBots() {
    if (!this.managed) return;
    const reply = await this.#request({ kind: 'bots' });
    if (reply.kind !== 'bots' || !Array.isArray(reply.bots) ||
      !reply.bots.every((bot) => threadId(bot.threadId) && typeof bot.name === 'string')) {
      throw new Error('Invalid named Thread list.');
    }
    this.#rememberBots(reply.bots);
    this.#listeners.forEach((notify) => notify());
  }

  // Names are permanent. Replace the personal title in every local view,
  // even if an older overview or transcript arrives after the receipt.
  #rememberBots(named: { threadId: string; name: string }[]) {
    const names = new Map(this.#bots);
    for (const bot of named) names.set(bot.threadId, bot.name);
    const titles = new Map(this.#titles);
    const summaries = this.#summaries && new Map(this.#summaries);
    for (const [id, name] of names) {
      titles.set(id, name);
      const row = summaries?.get(id);
      if (row && (row.bot !== name || row.title || row.canTurnIntoBot))
        summaries?.set(id, { ...row, bot: name, title: null, canTurnIntoBot: false });
    }
    this.#titles = titles;
    this.#bots = names;
    this.#summaries = summaries;
  }

  async createBot(key: string, name: string, instructions: string) {
    const reply = await this.#request({ kind: 'createBot', key, name, instructions });
    if (reply.kind !== 'bot' || reply.key !== key || !threadId(reply.bot.threadId) || reply.bot.name !== name) {
      throw new Error('Invalid Bot receipt.');
    }
    const id = reply.bot.threadId;
    this.#rememberBots([reply.bot]);
    ++this.#revision;
    this.#inventory([id, ...(this.#ids ?? []).filter((old) => old !== id)]);
    return id;
  }
  async turnIntoBot(id: string, key: string, name: string, instructions: string) {
    if (!threadId(id) || !await this.#supports('turnIntoBotV1')) throw Error('This Dispatcher cannot turn a Thread into a Bot.');
    const reply = await this.#request({ kind: 'turnIntoBot', threadId: id, key, name, instructions });
    if (reply.kind !== 'bot' || reply.key !== key || reply.bot?.threadId !== id || reply.bot.name !== name)
      throw new Error('Invalid Bot receipt.');
    ++this.#revision;
    this.#rememberBots([reply.bot]);
    this.#inventory(this.#ids?.includes(id) ? this.#ids : [id, ...(this.#ids ?? [])]);
    return id;
  }
  #ids?: string[];
  #revision = 0;
  readonly files = new WorkingTreeFiles(async (input) => {
    if (!await this.#supports('workingTreeV1')) throw Error('The Working Tree is unavailable.');
    return this.#request(input);
  });
  readonly projects = new ProjectDirectory(async request=>{
    if(!await this.#supports(request.kind==='library'?'treeLibraryV1':'cloudProjectsV1')) throw Error('Cloud Projects are unavailable.');
    return this.#request(request);
  },()=>this.#listeners.forEach(notify=>notify()),()=>!!this.#service.library);
  readonly links = new LinkedClients(async action => {
    if (!await this.#supports('personalLinksV1')) throw Error('This Dispatcher does not support linked clients.');
    return this.#request({ kind: 'compute', action });
  });
  #service: {
    tree: boolean;
    download: boolean;
    compute: boolean;
    named?: boolean;
    blocked: boolean;
    projects?: boolean;
    library?: boolean;
    folder?: boolean;
    git?: boolean;
    sync?: boolean;
    links?: boolean;
  } = { tree: false, download: false, compute: false, blocked: false };
  service = () => this.#service;
  #serviceListeners = new Set<() => void>();
  subscribeService = (notify: () => void) => {
    this.#serviceListeners.add(notify);
    return () => { this.#serviceListeners.delete(notify); };
  };
  #features?: Promise<string[]>;
  // A Dispatcher can reconnect to an upgraded or downgraded authority
  // while existing views keep the same pairing and client instance.
  reconnected() {
    ++this.#revision;
    this.#features = undefined;
    this.projects.reset();
    this.#refreshing = undefined;
    this.#listingProcesses = undefined;
  }
  // Probe on the short-lived directory channel. Older v2 authorities
  // reject unknown actions by closing a conversation's transport.
  async #supports(feature: string) {
    if (!this.managed) return false;
    const active: Promise<string[]> = this.#features ??= this.#request({ kind: 'features' }).then(reply => {
      if (reply.kind !== 'features' || !Array.isArray(reply.features)) throw Error('Invalid directory features.');
      if (this.#features === active) {
        const tree = reply.features.includes('workingTreeV1');
        const download = tree && !!this.download && reply.features.includes('workingTreeDownloadV1');
        const compute = reply.features.includes('processListV1');
        const named = reply.features.includes('computeV1');
        const blocked = reply.features.includes('inferenceBlocked');
        const projects=tree && reply.features.includes('cloudProjectsV1');
        const library = projects && reply.features.includes('treeLibraryV1');
        const before = this.#service;
        const git = projects && reply.features.includes('projectGitV1');
        const folder = projects && !!this.projectFolder && reply.features.includes('projectFilesV1');
        const sync = projects && !!this.projectSync && reply.features.includes('projectSyncV1');
        const links = compute && reply.features.includes('personalLinksV1');
        if (
          named !== !!before.named ||
          links !== !!before.links ||
          sync !== !!before.sync ||
          git !== !!before.git ||
          folder !== !!before.folder ||
          projects !== !!before.projects ||
          library !== !!before.library ||
          tree !== before.tree ||
          download !== before.download ||
          compute !== before.compute ||
          blocked !== before.blocked
        ) {
          this.#service = {
            tree,
            download,
            compute,
            ...(named && { named }),
            blocked,
            ...(projects && { projects }),
            ...(library && { library }),
            ...(folder && { folder }),
            ...(git && { git }),
            ...(sync && { sync }),
            ...(links && { links }),
          };
          this.#serviceListeners.forEach((notify) => notify());
        }
      }
      return reply.features;
    });
    const features: string[] = await active.catch(() => {
      if (active === this.#features) this.#features = undefined;
      return [];
    });
    return features.includes(feature);
  }
  supportsResourceChoices = () => this.#supports('resourceChoicesV1');
  #summaries?: Map<string, ThreadOverview>;
  summaries = () => this.#summaries;
  #refreshing?: Promise<void>;
  refreshThreads() {
    const active = this.#refreshing ??= this.#readThreads().finally(() => {
      if (active === this.#refreshing) this.#refreshing = undefined;
    });
    return active;
  }
  async #readThreads() {
    const revision = ++this.#revision;
    const supported = await this.#supports('overviewV1');
    if(this.#service.projects) await this.projects.refresh().catch(()=>{});
    if (revision !== this.#revision) return;
    if (!supported) {
      // Static placements and older v2 authorities keep their ID-only list.
      this.#summaries = undefined;
      await Promise.all([this.list(), this.loadBots().catch(() => {})]);
      return;
    }
    const rows = await collectPages(async before => {
      const reply = await this.#request({ kind: 'overview', before });
      if (reply.kind !== 'overview' || !Array.isArray(reply.threads) || reply.threads.length > 64 ||
          !reply.threads.every(row => validOverview(row, threadId))) throw Error('Invalid Thread overview.');
      return { before: reply.before, items: reply.threads };
    }, row => row.threadId);
    if (revision !== this.#revision) return;
    this.#summaries = new Map(rows.map(row => [row.threadId, row]));
    this.#titles = new Map(this.#titles);
    for (const row of rows) if (row.title) this.#titles.set(row.threadId, row.title);
    this.#rememberBots(rows.flatMap(row => row.bot ? [{ threadId: row.threadId, name: row.bot }] : []));
    this.#inventory([...this.#summaries.keys()]);
  }
  #listingProcesses?: Promise<ProcessSummary[]>;
  processSummaries() {
    const active = this.#listingProcesses ??= this.#readProcesses().finally(() => {
      if (active === this.#listingProcesses) this.#listingProcesses = undefined;
    });
    return active;
  }
  async #readProcesses() {
    if (!await this.#supports('processListV1')) return [];
    return collectPages(async before => {
      const reply = await this.process({ kind: 'list', before });
      if (reply.kind !== 'list' || reply.processes.length > 50) throw Error('Invalid command list.');
      return { before: reply.before, items: reply.processes.map(processSummary) };
    }, row => row.id);
  }
  ids = () => this.#ids;
  #inventory(ids: string[]) {
    this.#ids = ids;
    this.#listeners.forEach((notify) => notify());
  }
  #listeners = new Set<() => void>();
  titles = () => this.#titles;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  remember(id: string, text: string) {
    if (this.#bots.has(id)) return;
    const title = Array.from(text.trim().replace(/\s+/gu, ' ')).slice(0, 100).join('');
    if (!title || this.#titles.get(id) === title) return;
    this.#titles = new Map(this.#titles).set(id, title);
    this.#listeners.forEach((notify) => notify());
  }

  // One request per directory channel. Merely listing must never open each Thread.
  async #request(request: DirectoryRequest): Promise<DirectoryReply> {
    const abort = new AbortController();
    let socket: Transport | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<DirectoryReply>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Thread directory timed out.')),
          request.kind === 'projectGit' || (request.kind === 'library' && request.action.kind === 'forkTree') || (request.kind === 'command' && request.action.kind === 'attach')
            ? 180_000
            : timeout,
        );
        this.route(nativeDirectory)({
          closed: () => reject(new Error('Thread directory disconnected.')),
          message: (text) => {
            try {
              const reply: DirectoryReply = JSON.parse(text);
              if (reply.kind === 'error') throw new Error(reply.message);
              resolve(reply);
            } catch (e) { reject(e); }
          },
        }, abort.signal).then((transport) => {
          if (abort.signal.aborted) return transport.close();
          socket = transport;
          socket.send(JSON.stringify(request));
        }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      abort.abort();
      socket?.close();
    }
  }

  async list() {
    const revision = ++this.#revision;
    const ids = await this.#list();
    if (revision === this.#revision) this.#inventory([...ids].reverse());
    return ids;
  }

  async computeReviews(before?: number) {
    if (!await this.#supports('computeGrantsV1')) return null;
    const reply = await this.#request({ kind: 'compute', action: { kind: 'approvals', before } });
    if (reply.kind !== 'compute') throw Error('Compute reviews unavailable.');
    return reviews(reply.result, before);
  }

  async decideCompute({ id, approval, terminalControl }: ComputeReview, allow: boolean) {
    if (!await this.#supports('computeGrantsV1')) throw Error('Compute reviews unavailable.');
    const reply = await this.#request({
      kind: 'compute',
      action: { kind: 'decide', id, approval, allow, ...(allow && terminalControl && { allowControl: true }) },
    });
    if (reply.kind !== 'compute' || reply.result.kind !== 'decision' ||
        reply.result.id !== id || reply.result.allow !== allow)
      throw Error('Compute decision unconfirmed.');
  }

  async command(action: CommandAction): Promise<CommandResult> {
    // A hibernating pairing can span a Worker upgrade. On opening or
    // refreshing Computers, recheck a missing capability on the directory
    // channel. The parallel activity and attachment reads share that probe.
    if (action.kind === 'inventory' && !this.#service.named) this.#features = undefined;
    if (!(await this.#supports('computeV1'))) throw Error('Connect to a Dispatcher with named Computers.');
    const reply = await this.#request({ kind: 'command', action });
    if (reply.kind === 'command') {
      const r = reply.result;
      if (r.kind === 'refused') throw new CommandRefusal(r.message);
      if (
        r.kind === 'inventory' &&
        action.kind === 'inventory' &&
        Array.isArray(r.computers) &&
        new Set(r.computers.map((c) => c.id)).size === r.computers.length &&
        r.computers.every(
          (c) =>
            typeof c.id === 'string' &&
            !!c.id &&
            typeof c.available === 'boolean' &&
            typeof c.managed === 'boolean' &&
            typeof c.os === 'string' &&
            typeof c.arch === 'string',
        )
      )
        return r;
      if (
        r.kind === 'commands' &&
        action.kind === 'commands' &&
        Array.isArray(r.commands) &&
        r.commands.every(
          (c) =>
            processId(c.id) &&
            typeof c.name === 'string' &&
            typeof c.computer === 'string' &&
            (!action.computer || action.computer === c.computer),
        ) &&
        (r.before === null ||
          (Number.isSafeInteger(r.before) && r.before > 0 && r.before < (action.before ?? Infinity)))
      )
        return r;
      if (
        r.kind === 'attachments' &&
        action.kind === 'attachments' &&
        Array.isArray(r.attachments) &&
        r.attachments.every(
          (a) =>
            typeof a.tree === 'string' &&
            typeof a.name === 'string' &&
            typeof a.computer === 'string' &&
            Number.isSafeInteger(a.revision),
        )
      )
        return r;
      if (
        r.kind === 'attached' &&
        action.kind === 'attach' &&
        r.attachment.computer === action.computer &&
        r.attachment.tree === action.tree &&
        Number.isSafeInteger(r.attachment.revision)
      )
        return r;
      if (
        r.kind === 'detached' &&
        action.kind === 'detach' &&
        r.computer === action.computer &&
        r.tree === action.tree
      )
        return r;
      if (
        r.kind === 'execution' &&
        processId(r.info.id) &&
        (action.kind === 'exec'
          ? r.key === action.key &&
            r.info.computer === action.computer &&
            r.info.tree === (action.tree ?? null) &&
            r.info.pty === !!action.pty
          : 'id' in action && r.info.id === action.id)
      )
        return r;
    }
    throw Error('Invalid command receipt.');
  }

  async process(action: ProcessAction, project?:string): Promise<ProcessResult> {
    if (!this.managed) throw new Error('Commands need a connected directory.');
    const reply = await this.#request(project === undefined || project === 'working' ? { kind: 'process', action } : {kind:'projectProcess',action,project});
    if (reply.kind === 'process') {
      const r = reply.result;
      if (action.kind === 'resources' && r.kind === 'resources' && resourceChoices.check(r.choices) &&
          r.choices.options.every(o => !!o.profile && !!o.environment && !!o.version)) return r;
      if (action.kind === 'list' && r.kind === 'list' && Array.isArray(r.processes) &&
          r.processes.every((p) => processId(p.id))) return r;
      if (action.kind === 'plan' && r.kind === 'plan' && processId(r.id) && r.approval && typeof r.summary === 'string') return r;
      if ('id' in action && 'process' in r && processId(action.id) && r.process.id === action.id &&
          Number.isSafeInteger(r.process.epoch)) {
        if (action.kind === 'logs') {
          if (r.kind === 'logs' && Number.isSafeInteger(r.next) && r.next >= (action.cursor ?? 0) && Array.isArray(r.output)) return r;
        } else if (r.kind === 'status') return r;
      }
    }
    throw new Error('Invalid command receipt.');
  }

  async #list() {
    if (!this.managed) return this.placements();
    const reply = await this.#request({ kind: 'list' });
    if (reply.kind !== 'list' || !Array.isArray(reply.threadIds) || !reply.threadIds.every(threadId)) {
      throw new Error('Invalid Thread inventory.');
    }
    return reply.threadIds;
  }

  async create(key: string, project?:CloudProject) {
    if (!this.managed) throw new Error('Creation needs a Thread directory.');
    if(project && !this.projects.get()?.byId.has(project.id)) throw Error('Working Tree changed. Refresh and choose again.');
    let id: string;
    const library = await this.#supports('treeLibraryV1');
    if(library) id=await this.projects.createThread(key,project?.id);
    else {
      if(this.#service.library || this.projects.get()?.library) throw Error('Refresh before creating a Thread.');
      const reply = await this.#request(project ? {kind:'projectThread',project:project.id,key}:{ kind: 'create', key });
      if (reply.kind !== 'created' || reply.key !== key || !threadId(reply.threadId)) throw new Error('Invalid creation receipt.');
      id=reply.threadId;
    }
    // A late directory response must not hide a concurrently created Thread.
    ++this.#revision;
    if(project) this.projects.link(id,project);
    this.#inventory([id, ...(this.#ids ?? []).filter((value) => value !== id)]);
    return id;
  }

  view(id: string, agUI = agUIEnabled()) {
    if (!threadId(id)) throw new Error('Invalid Thread ID.');
    return new NativeView(id, this.route(id), agUI);
  }
}

// One view owns only its connection. Resume after the last retained entry or state.
// A dropped receipt is ambiguous. Retain the exact command until the person
// chooses whether to retry it, and never replay it against another generation.
export class NativeView {
  #snapshot: Snapshot = { online: false, entries: [] };
  #listeners = new Set<() => void>();
  #abort?: AbortController;
  #socket?: Transport;
  #timer?: ReturnType<typeof setTimeout>;
  #retry?: ReturnType<typeof setTimeout>;
  #attempt = 0;
  #cursor?: Cursor;
  // Buffer the attach replay until the authoritative live state arrives.
  #replay: Entry[] = [];

  #reads = new Map<string, (result?: ResourceResult) => void>();
  #receipt?: { key: string; finish(error?: string): void };
  #agent?: PairedAgent;
  constructor(readonly id: string, private readonly open: Connector, readonly agUI = false) {
    if (agUI) this.#agent = new PairedAgent(id);
  }
  snapshot = () => this.#snapshot;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) void this.connect();
    return () => {
      this.#listeners.delete(listener);
      if (!this.#listeners.size) {
        this.#disconnect();
        this.#receipt?.finish('View closed before the receipt arrived. Check the history first.');
      }
    };
  };

  #update(changes: Partial<Snapshot>) {
    this.#snapshot = { ...this.#snapshot, ...changes };
    this.#listeners.forEach((notify) => notify());
  }

  #stopReads() {
    for (const finish of this.#reads.values()) finish();
    this.#reads.clear();
  }

  resource(action: ResourceAction): Promise<ResourceResult> {
    const { online, state } = this.#snapshot;
    if (!online || !state || !this.#socket || this.#reads.size >= 32) return Promise.reject(Error('Reconnect to read this item.'));
    const key = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (result?: ResourceResult) => {
        clearTimeout(timer);
        this.#reads.delete(key);
        if (result && result.kind !== 'unavailable') resolve(result);
        else reject(Error('This item is unavailable. Check access to the original Thread or Working Tree.'));
      };
      const timer = setTimeout(finish, timeout);
      this.#reads.set(key, finish);
      this.#send({ kind: 'resource', generation: state.head.generation, key, action });
    });
  }

  #disconnect(error?: string) {
    this.#stopReads();
    clearTimeout(this.#timer);
    clearTimeout(this.#retry);
    this.#abort?.abort();
    this.#socket?.close();
    this.#socket = undefined;
    this.#replay = [];
    const { sending, uncertain } = this.#snapshot;
    this.#update({ online: false, sending: undefined, uncertain: sending ?? uncertain, error });
  }

  #lost = (error: unknown) => {
    this.#disconnect(message(error));
    if (this.#listeners.size) this.#retry = setTimeout(this.connect, Math.min(15000, 750 * 2 ** this.#attempt++));
  };

  connect = async () => {
    this.#disconnect();
    const abort = this.#abort = new AbortController();
    this.#timer = setTimeout(() => this.#lost('Thread did not answer.'), timeout);
    try {
      const socket = await this.open({
        closed: () => { if (!abort.signal.aborted) this.#lost('Thread disconnected.'); },
        message: (text) => {
          if (abort.signal.aborted) return;
          try {
            const frame: Frame = JSON.parse(text);
            if (!frames.check(frame) || frame.threadId !== this.id) throw Error();
            this.#receive(frame.body);
          } catch { this.#disconnect('Incompatible Thread response. This app needs Thread v2.'); }
        },
      }, abort.signal);
      if (abort.signal.aborted) return socket.close();
      this.#socket = socket;
      this.#send(this.#agent?.attach().body ?? { kind: 'attach', after: this.#cursor });
    } catch (e) { if (!abort.signal.aborted) this.#lost(e); }
  };

  #send(body: Body) {
    const frame: Frame = { protocol: 'weave.thread.v2', threadId: this.id, body };
    try { this.#socket!.send(JSON.stringify(frame)); } catch (e) { this.#lost(e); }
  }

  #receive(body: Body) {
    const { entries, sending } = this.#snapshot;
    // The SDK publishes a batch only at its state barrier. Losing the
    // connection mid-batch leaves the last complete cursor available.
    if (this.#agent && (body.kind === 'entry' || body.kind === 'state')) {
      const batch = this.#agent.receive({ protocol: 'weave.thread.v2', threadId: this.id, body });
      if (!batch) return;
      const { changes, state } = batch;
      if (!sending) clearTimeout(this.#timer);
      this.#attempt = 0;
      this.#cursor = state.head;
      this.#update({ online: true, state, interrupt: this.#agent.pending?.interrupt,
        entries: changes.length ? entries.concat(changes) : entries });
      return;
    }
    const last = this.#replay.at(-1)?.cursor ?? this.#cursor;
    switch (body.kind) {
      case 'resourceResult':
        this.#reads.get(body.key)?.(body.result);
        break;
      case 'resetRequired':
        this.#stopReads();
        if (!this.#cursor) throw Error();
        this.#cursor = undefined;
        this.#replay = [];
        if (this.agUI) this.#agent = new PairedAgent(this.id);
        this.#update({ entries: [], state: undefined, interrupt: undefined, online: false, sending: undefined,
          uncertain: sending ?? this.#snapshot.uncertain });
        this.#send({ kind: 'attach' });
        break;
      case 'entry':
        if (last && last.generation !== body.cursor.generation) throw Error();
        if (last && body.cursor.entryId <= last.entryId) return;
        if (!this.#snapshot.online) {
          this.#replay.push(body);
          return;
        }
        this.#cursor = body.cursor;
        this.#update({ entries: [...entries, body] });
        break;
      case 'state':
        if (last && (last.generation !== body.head.generation || body.head.entryId < last.entryId)) throw Error();
        if (!sending) clearTimeout(this.#timer);
        this.#attempt = 0;
        this.#cursor = body.head;
        const history = this.#replay.length ? entries.concat(this.#replay) : entries;
        this.#replay = [];
        this.#update({ online: true, state: body, entries: history });
        break;
      case 'accepted':
      case 'rejected':
        if (!sending || sending.key !== body.key) throw Error();
        if (this.#receipt?.key === body.key) this.#receipt.finish(body.kind === 'rejected' ? body.reason : undefined);
        clearTimeout(this.#timer);
        this.#update({ sending: undefined, accepted: body.kind === 'accepted' ? sending : undefined,
          error: body.kind === 'accepted' ? undefined : sending.kind === 'manage' && sending.change.kind === 'useResources'
            ? 'Resources changed or became unavailable. Check the current choices and try again.'
            : body.reason === 'inferenceBlocked' ? 'ChatGPT is paused. Your prompt was not queued.'
            : 'Command rejected · ' + body.reason });
        break;
      default: throw Error();
    }
  }

  #submit(command: Mutation) {
    const { state, sending, online } = this.#snapshot;
    if (!online || sending || state?.head.generation !== command.generation) return;
    this.#timer = setTimeout(() => this.#lost('Missing command receipt.'), timeout);
    this.#update({ sending: command, uncertain: undefined, error: undefined });
    this.#send(command);
  }
  // The composer keeps an unsent copy until this exact command is settled.
  // A lost response waits for the person's explicit same-key retry or dismissal.
  prompt(action: Extract<Action, { kind: 'submit' | 'steer' }>, turnId: string = crypto.randomUUID()) {
    const { online, sending, state, uncertain } = this.#snapshot;
    if (!online || sending || !state || state.closed || uncertain || this.#receipt) throw Error('Wait for this Thread to reconnect.');
    const command: Mutation = this.#agent?.prepare(action, turnId) ??
      { kind: 'command', turnId, key: crypto.randomUUID(), generation: state.head.generation, action };
    if (new TextEncoder().encode(JSON.stringify(command)).length > 126 * 1024) throw Error('Attach large text as a file instead.');
    return new Promise<void>((resolve, reject) => {
      this.#receipt = { key: command.key, finish: (error) => {
        this.#receipt = undefined;
        if (error) reject(Error(error));
        else resolve();
      } };
      this.#submit(command);
    });
  }

  command(action: Action, turnId: string = crypto.randomUUID()) {
    const { state, uncertain } = this.#snapshot;
    if (!state || state.closed || uncertain) return;
    if (this.#agent) {
      try { this.#submit(this.#agent.prepare(action, turnId)); }
      catch { this.#update({ error: 'Couldn’t prepare this message. Check the current request and try again.' }); }
    } else this.#submit({ kind: 'command', turnId, key: crypto.randomUUID(), generation: state.head.generation, action });
  }
  manage(change: Extract<Body, { kind: 'manage' }>['change']) {
    const { state, uncertain } = this.#snapshot;
    if (!state || state.closed || uncertain) return;
    this.#submit({ kind: 'manage', change, key: crypto.randomUUID(), generation: state.head.generation });
  }
  retry() { if (this.#snapshot.uncertain) this.#submit(this.#snapshot.uncertain); }
  dismiss() {
    this.#receipt?.finish('Check the original command before sending again.');
    this.#update({ uncertain: undefined, error: undefined }); }
}
