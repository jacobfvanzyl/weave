import type { DispatcherConnection } from './dispatcher';
import { HOST_PROTOCOL, type RegisterPushRequest } from './protocol';

/** The current native registration stays in memory across reconnects. Send
 * changes in order, including permission withdrawal during a token refresh. */
export class PushRegistration {
  #connection?: DispatcherConnection;
  #current?: RegisterPushRequest;
  #writing?: Promise<void>;
  #retry?: ReturnType<typeof setTimeout>;

  get supported() { return Boolean(this.#connection); }

  connect(connection: DispatcherConnection) {
    this.disconnect();
    if (!connection.hello.features?.includes(HOST_PROTOCOL.dispatcher.features.push)) return;
    this.#connection = connection;
    this.#write();
  }

  disconnect() {
    clearTimeout(this.#retry);
    this.#connection = this.#writing = undefined;
  }

  update(request: RegisterPushRequest) {
    this.#current = request;
    this.#write();
  }

  #write() {
    const connection = this.#connection;
    const current = this.#current;
    if (!connection || connection.closed || !current || this.#writing) return;
    clearTimeout(this.#retry);
    this.#writing = connection.request('push/register', current).then(
      () => this.#finished(connection, current, true),
      () => this.#finished(connection, current, false),
    );
  }

  #finished(connection: DispatcherConnection, sent: RegisterPushRequest, ok: boolean) {
    if (connection !== this.#connection) return;
    this.#writing = undefined;
    if (sent !== this.#current) this.#write();
    else if (!ok) this.#retry = setTimeout(() => this.#write(), 30_000);
  }

  /** Forgetting the pairing while connected also withdraws this installation.
   * Offline, revoking the device at the Dispatcher removes it unconditionally. */
  async withdraw() {
    const connection = this.#connection;
    if (!connection || !this.#current) return true;
    const { topic, environment } = this.#current;
    const writing = this.#writing;
    this.disconnect();
    await writing;
    if (connection.closed) return false;
    return connection.request('push/register', { topic, environment }).then(() => true, () => false);
  }
}
