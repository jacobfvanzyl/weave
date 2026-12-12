// A short-lived set of choices for one viewer of a Virtual Desktop. It isn't a
// device-wide index. No paths, custom arguments or commands cross this boundary.
import type { ScreenApplication, ScreenStreamClientMessage, ScreenStreamMessage } from '@/host/protocol';

type Choices = Extract<ScreenStreamMessage, { applications: unknown }>['applications'];
type Opened = Extract<ScreenStreamMessage, { applicationOpened: unknown }>['applicationOpened'];
export type DesktopApplications = {
  list(): Promise<ScreenApplication[]>;
  open(id: string): Promise<void>;
};

const expired = 'The app list changed or expired. Refresh to choose again.';
const unavailable = 'This desktop can’t open apps right now.';
const interrupted = 'Weave lost the reply. Check the windows on the Mac before opening the app again.';

// Leave time for a reply to travel back from the Mac after the helper's own deadlines.
function pending<T>(timeout: number, message: string, done: () => void) {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  const timer = setTimeout(() => reject(new Error(message)), timeout);
  return {
    promise: promise.finally(() => { clearTimeout(timer); done(); }),
    resolve,
    fail: (reason: string) => reject(new Error(reason)),
  };
}

export class ApplicationRequests implements DesktopApplications {
  #available = false;
  #listing?: ReturnType<typeof pending<ScreenApplication[]>>;
  #opening?: ReturnType<typeof pending<void>> & { id: string };
  #ids = new Set<string>();
  #expires = 0;
  readonly #send: (request: ScreenStreamClientMessage) => void;

  constructor(send: (request: ScreenStreamClientMessage) => void) {
    this.#send = send;
  }

  available(canOpen: boolean) {
    this.#available = canOpen;
    if (canOpen) return;
    this.#ids.clear();
    this.#listing?.fail(unavailable);
    this.#opening?.fail(interrupted);
  }

  list() {
    if (!this.#available) return Promise.reject(new Error(unavailable));
    if (this.#opening) return Promise.reject(new Error('An app is starting. Check the Mac’s windows in a moment.'));
    if (this.#listing) return this.#listing.promise;
    this.#ids.clear();
    const next = this.#listing = pending<ScreenApplication[]>(10_000, 'The Mac took too long to list its apps.', () => {
      this.#listing = undefined;
    });
    this.#expires = Date.now() + 60_000;
    try {
      this.#send({ applications: {} });
    } catch {
      next.fail(unavailable);
    }
    return next.promise;
  }

  choices({ items, error }: Choices) {
    if (!this.#available || !this.#listing) return;
    if (error) return this.#listing.fail(error);
    this.#ids = new Set(items.map(({ id }) => id));
    this.#listing.resolve(items);
  }

  open(id: string) {
    if (!this.#available) return Promise.reject(new Error(unavailable));
    if (this.#opening || !this.#ids.has(id) || Date.now() >= this.#expires) return Promise.reject(new Error(expired));
    this.#ids.clear();
    const next = this.#opening = {
      id,
      ...pending<void>(12_000, interrupted, () => { this.#opening = undefined; }),
    };
    try {
      this.#send({ openApplication: { id } });
    } catch {
      next.fail(interrupted);
    }
    return next.promise;
  }

  opened({ id, error }: Opened) {
    if (this.#opening?.id !== id) return;
    if (error) this.#opening.fail(error);
    else this.#opening.resolve();
  }
}
