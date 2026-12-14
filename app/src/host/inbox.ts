import type { DispatcherConnection } from './dispatcher';
import { HOST_PROTOCOL, type InboxItem, type InboxNotice, type NotificationPreference } from './protocol';

export type InboxSnapshot = { items: InboxItem[]; notices?: InboxNotice[]; preferences?: NotificationPreference[]; current: boolean; loading?: boolean };

/** One watch per pairing. Invalidation while reading requires one more read, even if
 * it arrived before the response to watch. A replacement connection starts afresh. */
export class Inbox {
  #connection?: DispatcherConnection;
  #reading = false;
  #dirty = false;
  #watching = false;
  #retry?: ReturnType<typeof setTimeout>;
  #marking = new Set<string>();
  #snapshot?: InboxSnapshot;
  readonly #changed: () => void;

  constructor(changed: () => void) {
    this.#changed = changed;
  }

  get snapshot() { return this.#snapshot; }

  connect(connection: DispatcherConnection) {
    this.disconnect();
    if (!connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.inbox)) {
      this.#snapshot = undefined;
      return;
    }
    this.#connection = connection;
    const supported = connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.notifications);
    this.#snapshot = {
      items: this.#snapshot?.items ?? [], current: false, loading: true,
      ...(supported && { notices: this.#snapshot?.notices ?? [], preferences: this.#snapshot?.preferences ?? [] }),
    };
    this.refresh();
  }

  disconnect() {
    clearTimeout(this.#retry);
    this.#connection = undefined;
    this.#watching = this.#reading = this.#dirty = false;
    this.#marking.clear();
    if (this.#snapshot) {
      const { loading: _, ...snapshot } = this.#snapshot;
      this.#snapshot = { ...snapshot, current: false };
    }
  }

  refresh() {
    const connection = this.#connection;
    if (!connection || connection.closed) return;
    if (this.#reading) {
      this.#dirty = true;
      return;
    }
    clearTimeout(this.#retry);
    this.#reading = true;
    void this.#read(connection);
  }

  async #read(connection: DispatcherConnection) {
    try {
      const { items, notices, preferences } = await connection.request(this.#watching ? 'inbox/list' : 'inbox/watch', {});
      if (connection !== this.#connection) return;
      this.#watching = true;
      if (!this.#dirty) {
        const supported = connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.notifications);
        this.#snapshot = { items, current: true, ...(supported && { notices: notices ?? [], preferences: preferences ?? [] }) };
        this.#changed();
      }
    } catch {
      if (connection !== this.#connection) return;
      this.#snapshot = { ...this.#snapshot, items: this.#snapshot?.items ?? [], current: false };
      this.#retry = setTimeout(() => this.refresh(), 3000);
      this.#changed();
    } finally {
      if (connection === this.#connection) {
        this.#reading = false;
        if (this.#dirty) {
          this.#dirty = false;
          this.refresh();
        }
      }
    }
  }

  async get(id: string) {
    const connection = this.#connection;
    if (!connection) throw new Error('Inbox offline');
    const { item } = await connection.request('inbox/get', { id });
    if (connection !== this.#connection) throw new Error('Inbox disconnected');
    return item ?? undefined;
  }

  async notice(id: string) {
    const connection = this.#connection;
    if (!connection) throw new Error('Inbox offline');
    const { notice } = await connection.request('inbox/get', { id });
    if (connection !== this.#connection) throw new Error('Inbox disconnected');
    return notice ?? undefined;
  }

  async change(change: NotificationPreference | string) {
    const connection = this.#connection;
    if (!connection || !this.#snapshot?.current || !this.#snapshot.preferences) throw new Error('Reconnect to update notifications.');
    if (typeof change === 'string') await connection.request('inbox/dismiss', { id: change });
    else await connection.request('inbox/setPreference', { preference: change });
    if (connection !== this.#connection || !this.#snapshot?.preferences) return;
    // The next edit can arrive before the watch invalidation returns. Preserve
    // the other field of the acknowledged rule while the new list is on its way.
    if (typeof change !== 'string') {
      const preferences = this.#snapshot.preferences.filter((p) => p.kind !== change.kind || p.scope !== change.scope);
      if (change.mode != null || change.graceSeconds != null) preferences.push(change);
      this.#snapshot = { ...this.#snapshot, preferences };
      this.#changed();
    }
    this.refresh();
  }

  async markSeen(id: string) {
    const connection = this.#connection;
    if (!connection || !this.#snapshot?.current || this.#marking.has(id)) return;
    const item = this.#snapshot.items.find((entry) => entry.id === id);
    const notice = this.#snapshot.notices?.find((entry) => entry.id === id);
    if (notice ? notice.seenAt != null : !item?.live || item.seenAt != null) return;
    this.#marking.add(id);
    try {
      await connection.request('inbox/markSeen', { id });
      // The same invalidation reaches this device and every other one watching.
    } catch {
      if (connection === this.#connection) {
        // Recheck before the next visible-card attempt. A refused write must not spin.
        clearTimeout(this.#retry);
        this.#retry = setTimeout(() => this.refresh(), 3000);
      }
    } finally {
      if (connection === this.#connection) this.#marking.delete(id);
    }
  }
}
