// The lifetime of one observer. Its cursor and pending keystrokes live here,
// never in a Session layout. Disposing a view does not send a remote command.
import type { NativeThreads, ProcessAction, ProcessInfo, ProcessResult } from './native-threads';

export type Page = Extract<ProcessResult, { kind: 'logs' }>;
type Action = Exclude<ProcessAction, { kind: 'plan' | 'list' | 'start' | 'logs' | 'inspect' }>;
type Observer = {
  status(process: ProcessInfo): void;
  page(reply: Page): void;
  connection(error?: string): void;
  failed(message: string): void;
};
export const finished = (p: ProcessInfo) => ['succeeded', 'failed', 'cancelled', 'unknown'].includes(p.state);
export const acceptsInput = (p: ProcessInfo) => p.state === 'running' && p.mode !== 'command' && p.input !== false;

export class ProcessView {
  readonly #client: Pick<NativeThreads, 'process'>;
  readonly #id: string;
  readonly #events: Observer;
  #current?: ProcessInfo;
  #cursor = 0;
  #closed = false;
  #paused = false;
  #reading = false;
  #timer?: ReturnType<typeof setTimeout>;
  #pending?: Action['kind'];
  #buffer = '';
  #version = 0;
  #restore = true;
  #connected = false;
  #misses = 0;

  constructor(client: Pick<NativeThreads, 'process'>, id: string, events: Observer) {
    this.#client = client;
    this.#id = id;
    this.#events = events;
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#buffer = '';
  }

  // Mobile WebViews can suspend in the middle of a request. Leave the
  // Process alone and require fresh state before accepting more typing.
  visibility(visible: boolean) {
    if (this.#closed) return;
    this.#paused = !visible;
    if (visible) return this.refresh();
    clearTimeout(this.#timer);
    this.#connected = false;
    this.#buffer = '';
    this.#version++;
  }

  #status(p: ProcessInfo) {
    if (this.#closed) return;
    if (this.#current?.epoch !== p.epoch) this.#buffer = '';
    this.#current = p;
    this.#events.status(p);
  }

  refresh = async () => {
    if (this.#closed || this.#paused || this.#reading) return;
    this.#reading = true;
    clearTimeout(this.#timer);
    const version = this.#version;
    let delay = 250;
    try {
      const reply = await this.#client.process({ kind: 'logs', id: this.#id, cursor: this.#cursor, screen: this.#restore });
      if (reply.kind !== 'logs' || this.#closed || this.#paused) return;
      if (!this.#connected && version !== this.#version) {
        delay = 0;
        return;
      }
      if (!this.#pending && version === this.#version) this.#status(reply.process);
      this.#events.page(reply);
      if (!this.#connected) this.#events.connection();
      this.#connected = true;
      this.#misses = 0;
      this.#restore =
        reply.process.startedAt === null ||
        (reply.process.mode === 'terminal' && reply.screen === null && reply.gap && reply.next > this.#cursor);
      const advanced = reply.next > this.#cursor;
      this.#cursor = reply.next;
      // One empty read after the exit drains a final page even on fast exits.
      if (advanced && reply.screen === null) delay = 20;
      else if (finished(reply.process)) delay = -1;
      else if (reply.process.state !== 'running') delay = 1000;
    } catch (e) {
      this.#connected = false;
      this.#buffer = '';
      if (!this.#closed && !this.#paused) this.#events.connection(String(e));
      delay = Math.min(10000, 500 * 2 ** Math.min(this.#misses++, 5));
    } finally {
      this.#reading = false;
      if (!this.#closed && !this.#paused && delay >= 0) this.#timer = setTimeout(this.refresh, delay);
    }
  };

  async send(action: Action): Promise<boolean> {
    if (this.#closed) return false;
    if (!this.#connected || this.#pending) {
      this.#events.failed('Wait for the previous request or reconnect first.');
      return false;
    }
    this.#pending = action.kind;
    this.#version++;
    let acknowledged = false;
    try {
      const reply = await this.#client.process(action);
      if (this.#closed || reply.kind !== 'status') return false;
      // Only the receipt for *this* keystroke may carry buffered typing
      // across the first takeover. A handoff from elsewhere never does.
      const queued =
        (action.kind === 'input' || action.kind === 'resize') &&
        reply.process.controller === null &&
        reply.process.epoch === action.epoch + Number(this.#current?.controller != null)
          ? this.#buffer
          : '';
      this.#status(reply.process);
      this.#buffer = queued;
      acknowledged = true;
      return true;
    } catch (e) {
      if (!this.#closed) this.#events.failed(String(e) + ' Check the current state before trying again.');
      return false;
    } finally {
      this.#version++;
      this.#pending = undefined;
      const buffered = this.#buffer;
      this.#buffer = '';
      if (acknowledged && buffered) this.type(buffered);
      else if (!this.#closed) void this.refresh();
    }
  }

  type(text: string) {
    const p = this.#current;
    if (this.#closed || !text) return;
    if (!p || !this.#connected || !acceptsInput(p)) {
      this.#events.failed('Input unavailable. Nothing was sent.');
      return;
    }
    const grouped = this.#buffer + text;
    if (new TextEncoder().encode(JSON.stringify(grouped)).length > 11000) {
      this.#events.failed('Input is too large. Send a smaller selection.');
      return;
    }
    if (this.#pending) {
      if (this.#pending === 'input' || this.#pending === 'resize') this.#buffer = grouped;
      else this.#events.failed('Control is changing. Nothing was sent.');
      return;
    }
    void this.send({ kind: 'input', key: crypto.randomUUID(), id: p.id, epoch: p.epoch, text: grouped });
  }

  fit(columns: number, rows: number) {
    const p = this.#current;
    if (
      !this.#closed &&
      this.#connected &&
      !this.#pending &&
      p &&
      acceptsInput(p) &&
      p.mode === 'terminal' &&
      p.controller === null &&
      (p.columns !== columns || p.rows !== rows)
    ) {
      return this.send({ kind: 'resize', key: crypto.randomUUID(), id: p.id, epoch: p.epoch, columns, rows });
    }
    return Promise.resolve(false);
  }
}
