import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import WebSocket from 'ws';
import { hello, Stream } from './stream.ts';
import type { Command, Project, Size, Tab, Update } from './types.ts';

const protocol = 'rex.data.terminal.v1';
const terminal = 'com.superlogical.terminal';
const revision = 64;

type Open = Extract<Command, { kind: 'open' }>;
type Bootstrap = {
  client_id: string;
  attach_all: { sessions?: Entry[] };
  attached_sessions?: unknown[];
};
type HostList = { hosts?: { id: string; label: string }[] };
type Entry = { session_id: string; label: string };
type View = {
  active_window_id: string;
  windows?: {
    window_id: string; label: string; focused_block_id: string;
    layers?: { blocks?: {
      block_id: string; label: string; host?: string; flavor: string; creator_name: string;
      availability?: unknown;
    }[] }[];
  }[];
};

export function directory(entries: Entry[], filter?: string) {
  const groups = new Map<string, Project>();
  for (const { session_id, label } of entries) {
    if (!label.startsWith('Weave · ')) continue;
    const [name, ...rest] = label.slice('Weave · '.length).split(' / ');
    if (!name || (filter && filter !== name)) continue;
    const project = groups.get(name) ?? { name, sessions: [] };
    project.sessions.push({ id: session_id, label: rest.join(' / ') || name });
    groups.set(name, project);
  }
  return [...groups.values()];
}

export function discover() {
  const { endpoint } = JSON.parse(execFileSync('rex', ['whoami', '--autostart=false', '--json'], { encoding: 'utf8' }));
  const url = new URL(endpoint);
  if (url.protocol !== 'unix:' || url.host) throw new Error('Expected a local Rex Unix socket');
  return decodeURIComponent(url.pathname);
}

// One connection per selection. Retire both sockets together. A new connection
// gets a fresh snapshot and cannot inherit writes from the previous selection.
export class Rex {
  private control: WebSocket;
  private data?: WebSocket;
  private done = false;
  private seq = 0;
  private pending?: { id: string; receive: (result: unknown) => void };
  private keys = '';
  private size?: Size;
  private session?: string;
  private block?: string;
  private client?: string;
  private mine = false;
  private live = false;
  private emit: (update: Update) => void;
  private path: string;
  private timeout = setTimeout(() => this.fail('Rex connection timed out'), 15000);

  constructor(path: string, filter: string | undefined, open: Open | undefined,
              emit: (update: Update) => void) {
    this.path = path;
    this.emit = emit;
    this.session = open?.session;
    this.control = this.socket('control', 'rex.control.v1');
    this.control.on('open', () => this.control.send(JSON.stringify({
      type: 'hello', api_revision: revision, api_min_revision: revision,
      client: { kind: 'app', name: 'Weave Zero', platform: 'macos' },
    })));
    this.control.on('message', bytes => {
      if (this.done) return;
      try {
        const msg = JSON.parse(bytes.toString());
        if (msg.type === 'welcome') {
          if (msg.api_revision !== revision) throw new Error('Rex API revision mismatch');
          this.bootstrap(filter, open);
        } else if (msg.type === 'response' && this.pending && msg.id === this.pending.id) {
          const { receive } = this.pending;
          this.pending = undefined;
          clearTimeout(this.timeout);
          if (msg.error) throw new Error(msg.error.message || msg.error.code);
          receive(msg.payload);
        }
      } catch (e) { this.fail(String(e)); }
    });
  }

  private bootstrap(filter: string | undefined, open?: Open) {
    this.request('session.bootstrap', {
      event_scope: 'session', attach_session_ids: open ? [open.session] : [],
    }, (result: Bootstrap) => {
      this.client = result.client_id;
      const projects = directory(result.attach_all.sessions ?? [], filter);
      this.emit({ kind: 'directory', opening: !!open, projects });
      if (!open) return;
      if (!projects.some(p => p.sessions.some(s => s.id === open.session)) || !result.attached_sessions?.length)
        throw new Error('Project Session no longer available');
      this.request('hosts.list', {}, ({ hosts }: HostList) => {
        const names = new Map((hosts ?? []).map(h => [h.id, h.label]));
        this.request('session.view', { session_id: open.session }, (view: View) => this.select(open, names, view));
      });
    });
  }

  private select(open: Open, names: Map<string, string>, view: View) {
    const tabs: Tab[] = (view.windows ?? []).map(w => ({
      id: w.window_id, label: w.label || 'Untitled',
      blocks: (w.layers ?? []).flatMap(l => l.blocks ?? []).map(b => ({
        id: b.block_id, label: b.label || b.flavor,
        host: b.host ? names.get(b.host) ?? 'Remote' : 'Local',
        terminal: b.creator_name === terminal && b.flavor === terminal + '.shell' && !b.availability,
      })),
    }));
    const active = view.windows?.find(w => w.window_id === view.active_window_id);
    const blocks = tabs.flatMap(tab => tab.blocks).filter(b => b.terminal);
    const selected = open.block ?? blocks.find(b => b.id === active?.focused_block_id)?.id ?? blocks[0]?.id;
    if (!selected || !blocks.some(b => b.id === selected)) {
      this.emit({ kind: 'layout', session: open.session, tabs });
      throw new Error('Choose an available shell Block');
    }
    this.block = selected;
    this.emit({ kind: 'layout', session: open.session, tabs, selected });
    this.request('data.connect', {
      session_id: open.session, block_id: selected, data_ref_id: 'terminal', subprotocol: protocol,
    }, ({ ticket }: { ticket: string }) => this.stream(hello(ticket)));
  }

  private socket(channel: string, protocol: string) {
    const socket = new WebSocket('ws://localhost/api/' + channel, protocol, {
      createConnection: () => connect(this.path), handshakeTimeout: 5000, perMessageDeflate: false,
    });
    socket.on('error', err => this.fail(err.message));
    socket.on('close', () => this.fail('Rex ' + channel + ' disconnected'));
    return socket;
  }

  private request<T>(method: string, payload: unknown, receive: (result: T) => void) {
    if (this.done) return;
    const id = String(++this.seq);
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.fail(method + ' timed out. Check the shell before retyping.'), 15000);
    this.pending = { id, receive: payload => receive(payload as T) };
    this.control.send(JSON.stringify({ type: 'request', id, method, payload }));
  }

  private stream(greeting: Buffer) {
    this.timeout = setTimeout(() => this.fail('Timed out waiting for the Rex snapshot'), 15000);
    const data = this.data = this.socket('data', protocol);
    const decoder = new Stream();
    data.on('open', () => data.send(greeting));
    data.on('message', (bytes: Buffer) => {
      if (this.done) return;
      try {
        for (const part of decoder.read(bytes)) {
          if (part.kind === 'exit') return this.fail('Shell exited (' + part.code + ')');
          if (part.kind === 'resize') {
            this.mine = part.owner === this.client;
            this.emit({ kind: 'resize', size: { cols: part.cols, rows: part.rows }, mine: this.mine, owned: !!part.owner });
          } else {
            if (part.kind === 'snapshot') {
              clearTimeout(this.timeout);
              this.live = true;
            }
            this.emit({ kind: part.kind, data: part.bytes.toString('base64') });
          }
        }
      } catch (e) { this.fail(String(e)); }
    });
  }

  fit(size: Size) {
    this.size = size;
    this.flush();
  }

  input(text: string) {
    if (!this.live || this.done) return;
    this.keys += text;
    if (this.keys.length > 128 * 1024) return this.fail('Input buffer full. Check the shell before retyping.');
    this.flush();
  }

  // Rex forwards concurrent RPCs out of order on remote Blocks. Keep one
  // outstanding, coalesce the next burst and never replay uncertain writes.
  private flush() {
    if (!this.live || this.done || this.pending) return;
    const target = { session_id: this.session, block_id: this.block };
    if (this.size) {
      const { cols, rows } = this.size;
      this.size = undefined;
      this.request(terminal + '.resize', { ...target, args: { columns: cols, rows } }, () => this.flush());
    } else if (this.keys && !this.mine) {
      this.request('session.own_block', { session_id: this.session, block_ids: [this.block], mode: 'take' },
        () => { this.mine = true; this.flush(); });
    } else if (this.keys) {
      // A command and an answer to Bash's read in one remote PTY write
      // can leave the answer in readline. Preserve Enter as a write boundary.
      const enter = this.keys.indexOf('\r');
      const text = enter < 0 ? this.keys : this.keys.slice(0, enter + 1);
      this.keys = this.keys.slice(text.length);
      this.request(terminal + '.input', { ...target, args: { parts: [{ text }] } },
        ({ bytes_written }: { bytes_written: number }) => {
          if (bytes_written !== Buffer.byteLength(text)) return this.fail('Incomplete write. Check the shell before retyping.');
          this.flush();
        });
    }
  }

  private fail(reason: string) {
    if (this.done) return;
    this.close();
    this.emit({ kind: 'offline', reason });
  }

  close() {
    this.done = true;
    clearTimeout(this.timeout);
    this.data?.close();
    this.control.close();
    this.pending = undefined;
    this.keys = '';
  }
}
