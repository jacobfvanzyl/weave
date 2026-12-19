// The Mac's side of the platform seam (ADR 0032): the app's Rust core (`../../src-tauri`) opens
// every connection and proves the device with the computer's key in the Secure Enclave, then
// relays the connection to the page over a channel. The page speaks the Host protocol and the
// Dispatcher's API on it as on any other device, and never holds the key. The pairing is the one
// the computer's CLI keeps (`weave dispatcher connect`): the Mac is one device to the Dispatcher.
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ConnectError, type ConnectErrorKind, type Connector } from '@/host/connection';
import type { DeviceKey } from '@/host/device-key';
import { DispatcherConnection, type DispatcherNotification } from '@/host/dispatcher';
import type { DispatcherHello } from '@/host/protocol';
import type { Routes } from '@/host/routes';
import type { DispatcherRecord, PairingStorage } from '@/host/storage';
import type { LayerEvent, LayerPlace, ScreenLayers } from '@/screen/layer';

/** Whether the page runs in the app's shell, whose core opens its connections: on the Mac, the iPad or the iPhone. */
export const inShell = () => isTauri();

/** Whether that shell is the iPad's or iPhone's (WVE-221), which says so before the page starts (`DEVICE` in the core). */
export const onIos = () => isTauri() && (globalThis as { __WEAVE_DEVICE__?: string }).__WEAVE_DEVICE__ === 'ios';

/** Whether the page runs in the Mac's app. */
export const onMac = () => isTauri() && !onIos();

/** WKWebView cancels normal download links. Send just the displayed bytes and a suggested name. */
export async function saveCopy(file: File) {
  await invoke<void>('save_copy', new Uint8Array(await file.arrayBuffer()), {
    headers: { 'x-weave-name': encodeURIComponent(file.name) },
  });
}

// WKWebView can report document.hasFocus() as false until the first touch.
// On iOS Tao checks the window scene's foreground activation state.
export const iosWindowActive = () => getCurrentWindow().isFocused();

/** What a relayed connection tells the page (`relay::Incoming`). */
export type Incoming =
  | { type: 'messages'; texts: string[] }
  | { type: 'closed'; code?: number; reason?: string };

/** Why the core couldn't open a connection (`core::Failure`). */
type Failure = { kind: ConnectErrorKind; message: string; data?: unknown };

const isFailure = (value: unknown): value is Failure =>
  typeof value === 'object' && value !== null && typeof (value as Failure).kind === 'string' && typeof (value as Failure).message === 'string';

/** The core's refusal as the page's `ConnectError`. */
export const failed = (error: unknown): ConnectError => isFailure(error)
  ? new ConnectError(error.kind, error.message, error, error.data)
  : new ConnectError('connection', error instanceof Error ? error.message : String(error), error);

/** How the page reaches the core; tests stand in for it. */
export type Core = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  channel<T = Incoming>(): Channel<T>;
};

export const tauriCore: Core = {
  invoke: (command, args) => invoke(command, args),
  channel: <T = Incoming>() => new Channel<T>(),
};

/**
 * The core's layers (WVE-236, the local path): a window of this Mac's own Host drawn over the page
 * from its surfaces (`src-tauri/src/layers.rs`). Placing sends the latest place, one at a time;
 * closing stops the surfaces.
 */
export const macLayers = (core: Core): ScreenLayers => ({
  open: async (service, events) => {
    const channel = core.channel<LayerEvent>();
    let closed = false;
    channel.onmessage = (event) => { if (!closed) events(event); };
    const id = await core.invoke<number>('screen_layer_open', { service, channel });
    let sending = false;
    let waiting: LayerPlace | undefined;
    const send = async () => {
      sending = true;
      while (waiting && !closed) {
        const place = waiting;
        waiting = undefined;
        await core.invoke('screen_layer_place', { id, place }).catch(() => {});
      }
      sending = false;
    };
    return {
      place(place) {
        if (closed) return;
        waiting = place;
        if (!sending) void send();
      },
      close() {
        if (closed) return;
        closed = true;
        void core.invoke('screen_layer_close', { id }).catch(() => {});
      },
    };
  },
});

/**
 * A connection the core opens with `open`, which gives its id, relayed to the page. Messages the
 * page sends go to the core in order, those sent meanwhile together; once it closes the
 * connection, it hears nothing more of it.
 */
export const relayed = (core: Core, open: (channel: Channel<Incoming>) => Promise<number>): Connector => async (events, signal) => {
  let closed = false;
  const channel = core.channel();
  channel.onmessage = (incoming) => {
    if (closed) return;
    if (incoming.type === 'messages') {
      for (const text of incoming.texts) {
        if (closed) return;
        events.message(text);
      }
      return;
    }
    closed = true;
    events.closed({ ...(incoming.code !== undefined ? { code: incoming.code } : {}), ...(incoming.reason ? { reason: incoming.reason } : {}) });
  };
  let id: number;
  try {
    id = await open(channel);
  } catch (error) {
    closed = true;
    throw failed(error);
  }
  const close = () => {
    if (closed) return;
    closed = true;
    void core.invoke('relay_close', { id }).catch(() => {});
  };
  if (signal?.aborted) {
    close();
    throw signal.reason;
  }
  let waiting: string[] = [];
  let sending = false;
  const flush = async () => {
    sending = true;
    while (waiting.length > 0 && !closed) {
      const texts = waiting;
      waiting = [];
      // A connection the core has let go reports its end on the channel.
      await core.invoke('relay_send', { id, texts }).catch(() => {});
    }
    sending = false;
  };
  return {
    send(message) {
      if (closed) return;
      waiting.push(message);
      if (!sending) void flush();
    },
    close,
  };
};

type Opened = { id: number; hello: DispatcherHello };

/**
 * The core's routes: this Mac's Host over its socket, everything else through the Dispatcher. The
 * Mac's core draws its own Host's windows in layers (`layers`); the iPad's and iPhone's don't.
 */
export const macRoutes = (core: Core = tauriCore, { layers = onMac() }: { layers?: boolean } = {}): Routes => {
  const api = (open: (channel: Channel<Incoming>) => Promise<Opened>, options: {
    client: Parameters<Routes['dispatcher']>[0]['client'];
    onClosed(close: { code?: number; reason?: string }): void;
    onNotification?(notification: DispatcherNotification): void;
    signal?: AbortSignal;
  }) => {
    let hello: DispatcherHello | undefined;
    return DispatcherConnection.connect({
      connector: relayed(core, async (channel) => {
        const opened = await open(channel);
        hello = opened.hello;
        return opened.id;
      }),
      client: options.client,
      credentials: {
        method: 'proven',
        hello: () => {
          if (!hello) throw new ConnectError('connection', "The app's core opened the Dispatcher's API without its hello.");
          return hello;
        },
      },
      onClosed: options.onClosed,
      onNotification: options.onNotification,
      signal: options.signal,
    });
  };
  return {
    dispatcher: ({ client, onClosed, onNotification, signal }) => api((channel) => core.invoke('open_dispatcher', { channel }), { client, onClosed, onNotification, signal }),
    projectSync: onMac() ? async (device, project, action) => {
      try {
        return await core.invoke('project_folder', { input: { ...device, project, action } });
      } catch (e) {
        throw new Error(typeof e === 'string' ? e : 'Unable to inspect folder sync.');
      }
    } : undefined,
    projectFolder: onMac() ? async (device, project, action) => {
      try {
        return await core.invoke('project_folder', { input: { ...device, project, action } });
      } catch (e) {
        throw new Error(typeof e === 'string' ? e : 'The folder could not be opened.');
      }
    } : undefined,
    async saveTreeFile(device, file, progress, signal) {
      signal.throwIfAborted();
      const id = crypto.randomUUID();
      const channel = core.channel<number>();
      const cancel = () => { void core.invoke('cancel_tree_download', { id }).catch(() => {}); };
      channel.onmessage = (received) => {
        if (signal.aborted) cancel();
        else if (Number.isSafeInteger(received) && received >= 0 && received <= file.size) progress(received);
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await core.invoke('save_tree_file', { input: { ...device, ...file, id }, channel });
      } catch (e) {
        throw new Error(typeof e === 'string' ? e : 'Could not download this file.');
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    pair: ({ url, code, name, client, onClosed, onNotification }) => api((channel) => core.invoke('pair_dispatcher', { url, code, name, channel }), { client, onClosed, onNotification }),
    host: ({ hostId }) => relayed(core, (channel) => core.invoke('open_host', { host: hostId, channel })),
    local: {
      find: async () => (await core.invoke<{ hostId: string } | null>('local_host'))?.hostId,
      connector: relayed(core, (channel) => core.invoke('open_local', { channel })),
    },
    // The core listens on a loopback port for the page's streams, and passes each through.
    terminalStream: ({ hostId, local }) => core.invoke<string>('terminal_stream', { host: local ? null : hostId }).catch((error) => {
      throw failed(error);
    }),
    // A window's stream (WVE-236) goes the same way.
    screenStream: ({ hostId, local }) => core.invoke<string>('screen_stream', { host: local ? null : hostId }).catch((error) => {
      throw failed(error);
    }),
    ...(layers ? { screenLayers: macLayers(core) } : {}),
  };
};

/** The key's name in the record: the core keeps the computer's one key. */
export const MAC_KEY = 'computer';

/** The computer's key, which the core holds: the page has nothing to sign with, nor to delete. */
export const macKey: DeviceKey = {
  publicKey: () => Promise.reject(new Error("The Mac's key stays in its app's core.")),
  sign: () => Promise.reject(new Error("The Mac's key stays in its app's core.")),
  // Forgetting the pairing (`storage.save(undefined)`) deletes it with the record.
  forget: async () => {},
};

/** This computer's pairing, as the core reads it (`core::Pairing`). */
type Pairing = { url: string; dispatcherId: string; deviceId: string; name: string };

/** The Hosts the Dispatcher last listed, kept for when it can't be reached. */
const HOSTS = 'weave.mac.hosts';

const keptHosts = (dispatcherId: string): DispatcherRecord['hosts'] => {
  try {
    const kept = JSON.parse(localStorage.getItem(HOSTS) ?? 'null') as { dispatcherId?: unknown; hosts?: unknown } | null;
    if (kept?.dispatcherId !== dispatcherId || !Array.isArray(kept.hosts)) return undefined;
    return kept.hosts.filter((host): host is { id: string; name: string } =>
      typeof host?.id === 'string' && typeof host?.name === 'string');
  } catch {
    return undefined;
  }
};

/**
 * The pairing the core reads, which the CLI shares, with the Hosts last listed kept in the page.
 * Forgetting it forgets the CLI's too.
 */
export const macStorage = (core: Core = tauriCore): PairingStorage => ({
  async load() {
    const pairing = await core.invoke<Pairing | null>('pairing');
    if (!pairing) return undefined;
    const hosts = keptHosts(pairing.dispatcherId);
    return {
      dispatcherId: pairing.dispatcherId,
      name: pairing.name,
      url: pairing.url,
      deviceId: pairing.deviceId,
      keyId: MAC_KEY,
      ...(hosts ? { hosts } : {}),
    };
  },
  async save(record) {
    if (!record) {
      try {
        localStorage.removeItem(HOSTS);
      } catch {
        // Nothing kept.
      }
      await core.invoke('forget_pairing');
      return;
    }
    try {
      localStorage.setItem(HOSTS, JSON.stringify({ dispatcherId: record.dispatcherId, hosts: record.hosts ?? [] }));
    } catch {
      // The Hosts are listed again when the Dispatcher answers.
    }
  },
});
