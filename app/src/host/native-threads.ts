// A carried channel switches to Thread v2 immediately after hosts/open.
// The pairing and the proof stay in Routes, including on the Apple shells.
import { PairedAgent, type Change, type Request } from '../../../durable/ag-ui/paired';
import { agUIEnabled } from './interaction';
import { compile } from '@earendil-works/pi-schema';
import schema from '../../../protocol/thread/thread.v2.schema.json';
import type { Action, Body, Cursor, DirectoryReply, DirectoryRequest, Frame, Item, ResourceAction, ResourceResult } from '../../../protocol/thread/v2';
import type { Connector, Transport } from './connection';
import type { ProcessAction, ProcessResult } from '../../../protocol/thread/v2';
export type { ProcessAction, ProcessInfo, ProcessResult } from '../../../protocol/thread/v2';
export type { ResourceChoices, ResourceOption } from '../../../protocol/thread/v2';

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
  ) {}

  // Labels are derived from conversations this device has already read.
  // Never persist a copy of the journal or open every Thread for a preview.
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
    // Names are immutable. A refresh in flight must not drop a new name.
    const names = new Map(this.#bots);
    for (const bot of reply.bots) names.set(bot.threadId, bot.name);
    this.#bots = names;
    this.#listeners.forEach((notify) => notify());
  }

  async createBot(key: string, name: string, instructions: string) {
    const reply = await this.#request({ kind: 'createBot', key, name, instructions });
    if (reply.kind !== 'bot' || reply.key !== key || !threadId(reply.bot.threadId) || reply.bot.name !== name) {
      throw new Error('Invalid Bot receipt.');
    }
    const id = reply.bot.threadId;
    this.#bots = new Map(this.#bots).set(id, name);
    ++this.#revision;
    this.#inventory([id, ...(this.#ids ?? []).filter((old) => old !== id)]);
    return id;
  }
  #ids?: string[];
  #revision = 0;
  #features?: Promise<boolean>;
  // Probe on the short-lived directory channel. Older v2 authorities
  // reject unknown actions by closing a conversation's transport.
  supportsResourceChoices() {
    if (!this.managed) return Promise.resolve(false);
    return this.#features ??= this.#request({ kind: 'features' }).then(
      reply => reply.kind === 'features' && reply.features.includes('resourceChoicesV1'),
    ).catch(() => { this.#features = undefined; return false; });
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
    const title = text.trim().slice(0, 100);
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
        timer = setTimeout(() => reject(new Error('Thread directory timed out.')), timeout);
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

  async process(action: ProcessAction): Promise<ProcessResult> {
    if (!this.managed) throw new Error('Processes require a connected directory.');
    const reply = await this.#request({ kind: 'process', action });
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
    throw new Error('Invalid Process receipt.');
  }

  async #list() {
    if (!this.managed) return this.placements();
    const reply = await this.#request({ kind: 'list' });
    if (reply.kind !== 'list' || !Array.isArray(reply.threadIds) || !reply.threadIds.every(threadId)) {
      throw new Error('Invalid Thread inventory.');
    }
    return reply.threadIds;
  }

  async create(key: string) {
    if (!this.managed) throw new Error('Creation needs a Thread directory.');
    const reply = await this.#request({ kind: 'create', key });
    if (reply.kind !== 'created' || reply.key !== key || !threadId(reply.threadId)) throw new Error('Invalid creation receipt.');
    // A picker and the sidebar may be open together. A late directory
    // response must not hide a Thread created while the list was in flight.
    ++this.#revision;
    this.#inventory([reply.threadId, ...(this.#ids ?? []).filter((value) => value !== reply.threadId)]);
    return reply.threadId;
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
