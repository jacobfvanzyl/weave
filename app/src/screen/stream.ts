// A window's stream, as the page speaks it (WVE-236; `docs/specs/wve-85-host-protocol.md`, "The
// screen stream"): `Open` with a ticket, the Host's `Opened`, a `format` and binary frames from a
// keyframe on, with what else the Host says in text frames between. On the Mac, the iPad and the
// iPhone the WebSocket is one the app's core offered, which it passes through to the Host's
// stream, on this Mac's socket or through the Dispatcher; nothing here knows which.
import { HOST_PROTOCOL, type ScreenCodec, type ScreenDisplay, type ScreenInput, type ScreenSize, type ScreenStreamClientMessage, type ScreenStreamMessage, type ScreenStreamOpen, type ScreenStreamOpened, type ScreenWindow } from '@/host/protocol';
import type { StreamSocket } from '@/terminal/web/stream';
import { ApplicationRequests, type DesktopApplications } from './applications';
import type { DesktopWindows } from './screens';
import { type ScreenFrame, parseFrame } from './frame';

export type ScreenFormat = Extract<ScreenStreamMessage, { format: unknown }>['format'];
export type WindowChange = Extract<ScreenStreamMessage, { window: unknown }>['window'];

/** Why a stream ended, beyond its close code: what the Host said just before. */
export type ScreenEnd =
  | { kind: 'closed' }
  | { kind: 'failed'; message: string };

export type ScreenStreamEvents = {
  /** The stream is open: the window, and the codec its frames come in. */
  opened(window: ScreenWindow, codec: ScreenCodec): void;
  format(format: ScreenFormat): void;
  /** A frame, and how many bytes its message was. */
  frame(frame: ScreenFrame, bytes: number): void;
  window?(change: WindowChange): void;
  /** Where the window is captured, when its capture asked for a display of its own. */
  display?(display: ScreenDisplay): void;
  /** Where the window's surfaces are taken, when the stream asked for them (the local path). */
  surfaces?(service: string): void;
  /** Whether input reaches the window, on a Host with `screens_input`. */
  input?(input: ScreenInput): void;
  /** Private to this viewer. A different device taking control revokes its previous grant. */
  control?(focused: boolean): void;
  /** A private desktop hit test, not inferred from a click on this device. */
  keyboard?(ready: boolean): void;
  desktop?(status: DesktopWindows): void;
  /** The stream ended: the WebSocket's close code, 0 when it failed, and what the Host said. */
  closed(close: { code: number; reason: string; end?: ScreenEnd }): void;
};

export type ScreenStream = {
  /** Temporary choices valid for this stream alone, when the Mac offers them. */
  applications: DesktopApplications;
  /** The Block's new size in device pixels, which the frames fit from then on, and this device's pixels per CSS pixel. */
  resize(size: ScreenSize, scale?: number): void;
  /** Asks for a keyframe, as after the decoder fell behind or failed. */
  keyframe(): void;
  /** Input for the window (`input.ts`), on a Host with `screens_input`. */
  send(message: ScreenStreamClientMessage): void;
  close(): void;
};

export const SCREEN_CLOSE = {
  ticket: HOST_PROTOCOL.screenStream.closeTicket,
  closed: HOST_PROTOCOL.screenStream.closeClosed,
  failed: HOST_PROTOCOL.screenStream.closeFailed,
} as const;

/**
 * Opens the stream at `url` with `ticket`, for a Block of `size` device pixels that decodes
 * `codecs`, asking for the window on a display of its own with `ownDisplay`, at `scale` device
 * pixels per CSS pixel. The first text frame is the Host's `Opened`, whatever it holds besides;
 * events come in the stream's order.
 */
export function openScreenStream(
  options: { url: string; ticket: string; size: ScreenSize; codecs: ScreenCodec[]; ownDisplay?: boolean; scale?: number; surfaces?: boolean },
  events: ScreenStreamEvents,
  connect: (url: string, subprotocol: string) => StreamSocket = (url, subprotocol) => new WebSocket(url, subprotocol) as unknown as StreamSocket,
): ScreenStream {
  let socket: StreamSocket | undefined;
  let closed = false;
  let opened = false;
  // The Block can rotate or move to another display while the socket connects.
  // Only its dimensions survive that wait. Input must never be replayed.
  let initialSize = options.size;
  let initialScale = options.scale;
  let end: ScreenEnd | undefined;

  const applications = new ApplicationRequests((message) => {
    if (!opened || closed || end || socket?.readyState !== 1) throw new Error('Desktop disconnected');
    say(message);
  });
  const detach = () => {
    applications.available(false);
    const ending = socket;
    socket = undefined;
    if (!ending) return;
    ending.onopen = ending.onmessage = ending.onclose = ending.onerror = null;
    try {
      ending.close();
    } catch {
      // Already closed.
    }
  };

  const finish = (close: { code: number; reason: string }) => {
    if (closed) return;
    closed = true;
    detach();
    events.closed({ ...close, ...(end ? { end } : {}) });
  };

  const text = (data: string) => {
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    if (!opened) {
      // `Opened` shares `window` with a later message: the first text frame is it, or an error.
      if ('error' in message) {
        end = { kind: 'failed', message: (message as Extract<ScreenStreamMessage, { error: unknown }>).error.message };
        return;
      }
      if (!('codec' in message) || !('window' in message)) return;
      opened = true;
      const { window, codec } = message as ScreenStreamOpened;
      events.opened(window, codec);
      return;
    }
    const later = message as ScreenStreamMessage;
    if ('format' in later) events.format(later.format);
    else if ('window' in later) events.window?.(later.window);
    else if ('display' in later) events.display?.(later.display);
    else if ('surfaces' in later) events.surfaces?.(later.surfaces.service);
    else if ('desktop' in later) {
      applications.available(later.desktop.canOpenApps === true);
      events.desktop?.(later.desktop);
    } else if ('applications' in later) applications.choices(later.applications);
    else if ('applicationOpened' in later) applications.opened(later.applicationOpened);
    else if ('input' in later) events.input?.(later.input);
    else if ('control' in later) events.control?.(later.control.focused);
    else if ('keyboard' in later) events.keyboard?.(later.keyboard?.ready === true);
    else if ('closed' in later) end = { kind: 'closed' };
    else if ('error' in later) end = { kind: 'failed', message: later.error.message };
  };

  const binary = (bytes: Uint8Array) => {
    if (!opened) return;
    const frame = parseFrame(bytes);
    if (frame) events.frame(frame, bytes.length);
  };

  const say = (message: ScreenStreamClientMessage | ScreenStreamOpen) => {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
  };

  try {
    socket = connect(options.url, HOST_PROTOCOL.screenStream.subprotocol);
  } catch (error) {
    queueMicrotask(() => finish({ code: 0, reason: error instanceof Error ? error.message : String(error) }));
    return { applications, resize() {}, keyframe() {}, send() {}, close() { closed = true; } };
  }
  socket.binaryType = 'arraybuffer';
  socket.onopen = () => say({
    ticket: options.ticket,
    size: initialSize,
    ...(options.codecs.length > 0 ? { codecs: options.codecs } : {}),
    ...(options.ownDisplay ? { ownDisplay: true } : {}),
    ...(initialScale !== undefined ? { scale: initialScale } : {}),
    ...(options.surfaces ? { surfaces: true } : {}),
  });
  socket.onmessage = ({ data }) => {
    if (closed) return;
    if (typeof data === 'string') text(data);
    else if (data instanceof ArrayBuffer) binary(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) binary(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  };
  socket.onclose = ({ code, reason }) => finish({ code, reason });
  socket.onerror = () => finish({ code: 0, reason: "Couldn't reach the window's stream." });

  return {
    applications,
    resize(size, scale) {
      if (socket?.readyState === 0) {
        initialSize = size;
        initialScale = scale ?? initialScale;
      } else if (!closed && !end) {
        say({ resize: { ...size, ...(scale !== undefined ? { scale } : {}) } });
      }
    },
    keyframe: () => say({ keyframe: {} }),
    send: (message) => { if (opened && !closed && !end) say(message); },
    close() {
      if (closed) return;
      closed = true;
      detach();
    },
  };
}
