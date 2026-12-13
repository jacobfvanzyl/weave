// A window of a Host's computer shown in a Block (WVE-236): its stream open while the Block is on
// screen and the page is shown, closed otherwise so the Mac captures nothing nobody sees; its
// pictures decoded by the player onto a canvas sized to the frames, letterboxed in the Block; the
// Block's size in device pixels told to the Host as it settles; attached again after a drop,
// backing off. Never switch to a similarly named window after a process restart. A Block that
// asks for its window on a display of its own says so as its stream opens, with this device's
// pixels per CSS pixel, and opens another stream when it asks otherwise. The size it tells the
// Host is always the Block's own, never one read from the picture, so a display sized for the
// Block, whose picture then takes the Block's shape, doesn't change what the Block asks for.
//
// On the Mac, a window of the Mac's own Host takes the local path when the ticket offers the core's
// layers: the stream asks for surfaces, the Host names where they are, and the core draws them in
// a layer over the page that `useLayerPlace` keeps where the Block is, with no decoder. When the
// core can't, a keyframe request switches the same viewer to encoded frames. This keeps even a
// single viewer's display and windows intact.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { ScreenTicket } from '@/app/app-controller';
import { HOST_PROTOCOL, type ScreenCodec, type ScreenDisplay, type ScreenInput, type ScreenSize, type ScreenStreamClientMessage } from '@/host/protocol';
import type { StreamSocket } from '@/terminal/web/stream';
import { webViewCodecs } from './codecs';
import { useDevicePixelRatio } from './display';
import type { LayerEvent, ScreenLayer } from './layer';
import { type Size, devicePixels, letterbox } from './letterbox';
import { type Measured, layerMeasured, measure, measuring, onMeasuring } from './measure';
import { type DecoderFactory, type PlayerCounts, ScreenPlayer } from './player';
import { type DesktopWindows, type ScreenProps, type ScreenState, screenErrorKind } from './screens';
import { SCREEN_CLOSE, type ScreenStream, openScreenStream } from './stream';
import { useLayerPlace } from './use-layer-place';
import { useScreenZoom } from './use-screen-zoom';
import { webCodecsDecoder } from './webcodecs';

/** Delays before attaching again after a stream drops, in milliseconds; the last repeats. */
export const BACKOFF = [500, 1000, 2000, 5000, 10000];

/** How long the Block's size settles before the Host hears it: a window being dragged sends one. */
const RESIZE_DELAY = 200;
/** A still window may send just one surface. Wait for that first picture only. */
export const FIRST_PICTURE_DELAY = 5000;
/** A Host that doesn't yet switch a surface viewer in place gets one encoded reconnect. */
export const FALLBACK_DELAY = 5000;

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

const subscribeVisibility = (changed: () => void) => {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
};
const pageShown = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/** Whether the page is shown: not while the app is in the background, or its window hidden. */
export const usePageShown = () => useSyncExternalStore(subscribeVisibility, pageShown, () => true);

export type ScreenOptions = {
  hostId: string;
  /** The window the Block names; none shows nothing. */
  props?: ScreenProps;
  /** The Host shows windows (`screens`). */
  canScreens: boolean;
  /** The Host gives a window a display of its own when asked (`screens_display`). */
  canOwnDisplay?: boolean;
  /** Whether the Block is shown: false closes the stream, as for a page that's hidden. */
  shown?: boolean;
  canDesktop?: boolean;
  /** Let the software keyboard cover the view without resizing the actual desktop under it. */
  holdSize?: boolean;
  /** Input gestures are reserved while Control is pending or active. */
  controlling?: boolean;
  onControl?(focused: boolean): void;
  attach?(hostId: string, window: number, pid?: number, binding?: string): Promise<ScreenTicket>;
  /** Tests give their own. */
  decoder?: DecoderFactory<VideoFrame>;
  codecs?(): Promise<ScreenCodec[]>;
  connect?(url: string, subprotocol: string): StreamSocket;
};

export function useScreen(box: RefObject<HTMLElement | null>, canvas: RefObject<HTMLCanvasElement | null>, options: ScreenOptions) {
  const { hostId, props, canScreens } = options;
  const windowId = props?.window;
  const pid = props?.pid;
  const binding = props?.binding;
  const desktop = props?.desktop === true && windowId === 0;
  const canDesktop = Boolean(options.canDesktop);
  /** What the stream asks for: a display of the window's own, where the Host gives one. */
  const ownDisplay = desktop || Boolean(props?.ownDisplay && options.canOwnDisplay);
  const pixelRatio = useDevicePixelRatio();
  const pageVisible = usePageShown();
  const visible = pageVisible && options.shown !== false;
  const [state, setState] = useState<ScreenState>({ kind: 'connecting' });
  const [codecs, setCodecs] = useState<ScreenCodec[]>();
  const [frame, setFrame] = useState<Size>();
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [attempt, setAttempt] = useState(0);
  const stats = useSyncExternalStore(onMeasuring, () => measuring());
  const [measured, setMeasured] = useState<Measured>();
  /** Where the stream last heard the window is captured, if it asked for a display of its own. */
  const [display, setDisplay] = useState<ScreenDisplay>();
  /** Whether input reaches the window, as the stream last heard (`screens_input`). */
  const [input, setInput] = useState<ScreenInput>();
  const [managed, setManaged] = useState<DesktopWindows>();
  const [selected, setSelected] = useState(false);
  const [title, setTitle] = useState<string>();
  const latest = useRef(options);
  latest.current = options;
  const stream = useRef<ScreenStream>(undefined);
  const player = useRef<ScreenPlayer<VideoFrame>>(undefined);
  const failures = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** The device pixels, and pixels per CSS pixel, the Host was last told. */
  const told = useRef<{ size: ScreenSize; scale: number }>(undefined);
  /** The core's layer the window is drawn in, on the local path. */
  const [layer, setLayer] = useState<ScreenLayer>();
  /** What the layer last said it showed, for the measurements. */
  const shown = useRef<Extract<LayerEvent, { type: 'shown' }>>(undefined);
  /** The core couldn't draw this Block's window: it decodes from then on. */
  const decodeOnly = useRef(false);

  const retry = useCallback(() => {
    clearTimeout(retryTimer.current);
    failures.current = 0;
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let current = true;
    void (latest.current.codecs ?? webViewCodecs)().then((found) => { if (current) setCodecs(found); }, () => { if (current) setCodecs([]); });
    return () => { current = false; };
  }, []);

  // The Block's size, as it changes.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const read = () => {
      const { width, height } = element.getBoundingClientRect();
      setSize((was) => was.width === width && was.height === height ? was : { width, height });
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [box]);

  const ratio = () => (typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1);

  // The size settles, then the Host hears it, with the ratio, when either changed.
  useEffect(() => {
    if (options.holdSize || size.width <= 0 || size.height <= 0) return;
    const timer = setTimeout(() => {
      const scale = ratio();
      const next = devicePixels(size, scale);
      const was = told.current;
      if (!stream.current || (was?.size.width === next.width && was.size.height === next.height && was.scale === scale)) return;
      told.current = { size: next, scale };
      stream.current.resize(next, scale);
    }, RESIZE_DELAY);
    return () => clearTimeout(timer);
  }, [size.width, size.height, pixelRatio, options.holdSize]);

  // The stream: open while the Block shows and the page does.
  useEffect(() => {
    // What a stream hears of a display is its own: another may join a capture without one.
    setDisplay(undefined);
    setInput(undefined);
    setSelected(false);
    setManaged(undefined);
    setTitle(undefined);
    if (!canScreens) {
      setState({ kind: 'unavailable', message: "This Host doesn't show its computer's windows: it's older than this app, or not on a Mac with weave-screen installed." });
      return;
    }
    if (windowId === undefined || !codecs) return;
    if (windowId === 0 && (!desktop || !canDesktop)) {
      setState({ kind: 'unavailable', message: 'This Mac needs an updated weave-screen helper to open a Virtual Desktop.' });
      return;
    }
    if (binding && !ownDisplay) {
      setState({ kind: 'unavailable', message: 'The Mac needs a dedicated display for an App Block.' });
      return;
    }
    if (!desktop && !pid) {
      setState({ kind: 'closed' });
      return;
    }
    if (codecs.length === 0) {
      setState({ kind: 'unsupported' });
      return;
    }
    if (!visible) {
      setState({ kind: 'paused' });
      return;
    }
    const { attach } = latest.current;
    if (!attach) {
      setState({ kind: 'unavailable', message: "A browser doesn't show windows: the app does, on the Mac, the iPad and the iPhone." });
      return;
    }
    let stale = false;
    let opened: ScreenStream | undefined;
    let playing: ScreenPlayer<VideoFrame> | undefined;
    let drawn: ScreenLayer | undefined;
    let layerGeneration = 0;
    let placement: ScreenDisplay | undefined;
    let serviceName: string | undefined;
    let pictureTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const surface = canvas.current;
    let hasCanvasFrame = false;
    const clearPicture = () => {
      hasCanvasFrame = false;
      if (surface) surface.width = 0;
      setFrame(undefined);
    };
    const unlayer = () => {
      clearTimeout(pictureTimer);
      layerGeneration += 1;
      drawn?.close();
      const was = drawn;
      drawn = undefined;
      shown.current = undefined;
      if (was) setLayer((current) => current === was ? undefined : current);
    };
    setState((was) => was.kind === 'reconnecting' ? was : { kind: 'connecting' });
    const again = (message?: string) => {
      const delay = BACKOFF[Math.min(failures.current, BACKOFF.length - 1)];
      failures.current += 1;
      setState({ kind: 'reconnecting', ...(message ? { message } : {}) });
      clearTimeout(retryTimer.current);
      retryTimer.current = setTimeout(() => setAttempt((value) => value + 1), delay);
    };
    const fail = (message: string) => {
      stale = true;
      clearTimeout(fallbackTimer);
      opened?.close();
      playing?.close();
      unlayer();
      clearPicture();
      setDisplay(undefined);
      setInput(undefined);
      setManaged(undefined);
      stream.current = undefined;
      setState({ kind: 'failed', message });
    };
    const request = binding ? attach(hostId, windowId, pid, binding) : attach(hostId, windowId, pid);
    void request.then((ticket) => {
      if (stale) return;
      const scale = ratio();
      const size = devicePixels(box.current?.getBoundingClientRect() ?? { width: 1, height: 1 }, scale);
      told.current = { size, scale };
      const newPlayer = () => new ScreenPlayer<VideoFrame>({
        decoder: latest.current.decoder ?? webCodecsDecoder,
        draw: (picture) => {
          const surface = canvas.current;
          if (!surface || stale) return;
          // A fresh canvas already measures 300 × 150, even before its first picture.
          if (!hasCanvasFrame || surface.width !== picture.displayWidth || surface.height !== picture.displayHeight) {
            hasCanvasFrame = true;
            surface.width = picture.displayWidth;
            surface.height = picture.displayHeight;
            setFrame({ width: picture.displayWidth, height: picture.displayHeight });
          }
          surface.getContext('2d')?.drawImage(picture, 0, 0, surface.width, surface.height);
        },
        askKeyframe: () => opened?.keyframe(),
        failed: (message) => {
          if (stale) return;
          fail(message);
        },
        showing: () => {
          if (stale) return;
          failures.current = 0;
          setState({ kind: 'showing' });
        },
      });
      player.current = playing = newPlayer();
      const layers = decodeOnly.current ? undefined : ticket.layers;
      const openLayer = (service: string) => {
        if (!layers || stale || decodeOnly.current) return;
        unlayer();
        serviceName = service;
        const generation = layerGeneration;
        const current = () => !stale && generation === layerGeneration && !decodeOnly.current;
        const fallback = () => {
          if (!current()) return;
          decodeOnly.current = true;
          unlayer();
          clearPicture();
          // Changing delivery keeps the socket. Explicitly release any held
          // keys or pointer before the new decoder is allowed to draw.
          opened?.send({ focus: { focused: false } });
          setSelected(false);
          latest.current.onControl?.(false);
          setState((was) => was.kind === 'waiting' && was.hidden ? was : { kind: 'waiting' });
          opened?.keyframe();
          fallbackTimer = setTimeout(() => {
            if (!stale) setAttempt((value) => value + 1);
          }, FALLBACK_DELAY);
        };
        pictureTimer = setTimeout(fallback, FIRST_PICTURE_DELAY);
        layers.open(service, (event) => {
          if (!current()) return;
          if (event.type === 'picture') {
            clearTimeout(pictureTimer);
            setFrame({ width: event.width, height: event.height });
            failures.current = 0;
            setState({ kind: 'showing' });
          } else if (event.type === 'shown') {
            shown.current = event;
          } else if (event.type === 'ended') fallback();
        }).then((made) => {
          if (!current()) {
            made.close();
            return;
          }
          drawn = made;
          setLayer(made);
        }, fallback);
      };
      const isolated = () => {
        if (stale) return false;
        if ((!desktop && !binding) || placement?.virtual) return true;
        if (binding) {
          fail('The Mac did not confirm the dedicated display for this window. No picture was shown.');
          return false;
        }
        fail('The Mac didn’t identify a Virtual Desktop before sending video. No picture was shown.');
        return false;
      };
      opened = openScreenStream({ url: ticket.url, ticket: ticket.ticket, size, codecs, ownDisplay, scale, surfaces: Boolean(layers) }, {
        opened: (window) => {
          // A window that isn't on the Mac's screen isn't drawn there, so no picture comes.
          if (window.id !== windowId || (!desktop && window.pid !== pid) || (window.binding ?? undefined) !== binding) {
            fail('This window changed before it opened. Choose it again to continue.');
            return;
          }
          setState({ kind: 'waiting', hidden: !desktop && !window.onScreen });
          if (!desktop) setTitle(window.title);
        },
        // The canvas takes the new size with the picture that has it, so the last one stays till then.
        format: (format) => {
          if (!isolated()) return;
          clearTimeout(fallbackTimer);
          playing?.format(format);
        },
        frame: (frame, bytes) => { if (isolated()) playing?.frame(frame, bytes); },
        // Dynamic titles can include private document names. They stay out of the shared layout.
        window: (change) => { if (!stale && !desktop) setTitle(change.title); },
        desktop: (status) => { if (!stale && desktop) setManaged(status); },
        display: (placed) => {
          if (stale) return;
          if (binding && (!placed.virtual || !placed.id || (placement && placed.id !== placement.id))) {
            fail('The Mac lost the dedicated display for this window. Choose the window again.');
            return;
          }
          if (desktop && (!placed.virtual || !placed.id || (placement && placed.id !== placement.id))) {
            fail('The Mac couldn’t isolate the Virtual Desktop. No other display will be shown.');
            return;
          }
          if (desktop && placement && (placement.width !== placed.width || placement.height !== placed.height || placement.scale !== placed.scale)) {
            // Never let an old queued frame or a late surface restore control on a changed layout.
            clearPicture();
            setInput(undefined);
            setSelected(false);
            // The picture and input belong to the new geometry. The viewer's
            // magnification and open menu still belong to this same display.
            setState((was) => ({
              kind: 'waiting',
              resizing: was.kind === 'showing' || (was.kind === 'waiting' && was.resizing),
            }));
            latest.current.onControl?.(false);
            playing?.close();
            player.current = playing = newPlayer();
            if (serviceName) openLayer(serviceName);
          }
          placement = placed;
          setDisplay(placed);
        },
        input: (said) => { if (!stale) setInput(said); },
        control: (focused) => {
          if (stale) return;
          if (!focused) setSelected(false);
          latest.current.onControl?.(focused);
        },
        keyboard: (ready) => { if (!stale && desktop) setSelected(ready); },
        surfaces: (service) => { if (isolated()) openLayer(service); },
        closed: ({ code, reason, end }) => {
          if (stale) return;
          stale = true;
          clearTimeout(fallbackTimer);
          setDisplay(undefined);
          playing?.close();
          unlayer();
          clearPicture();
          setInput(undefined);
          setManaged(undefined);
          stream.current = undefined;
          if (end?.kind === 'closed' || code === SCREEN_CLOSE.closed) {
            setState({ kind: 'closed' });
          } else if (end?.kind === 'failed' || code === SCREEN_CLOSE.failed) {
            setState({ kind: 'failed', message: end?.kind === 'failed' ? end.message : reason || "The window's capture failed." });
          } else if (code === HOST_PROTOCOL.websocket.closeRevoked || code === HOST_PROTOCOL.websocket.closeUnauthenticated) {
            setState({ kind: 'failed', message: `The Dispatcher refused this device${reason ? ` (${reason})` : ''}. Pair it again to see this window.` });
          } else {
            // A late ticket, a Host restarting or a network that dropped: attach again, backing off.
            again(failures.current > 0 ? reason || undefined : undefined);
          }
        },
      }, latest.current.connect);
      stream.current = opened;
    }).catch((error: unknown) => {
      if (stale) return;
      switch (screenErrorKind(error)) {
        case 'unknownWindow':
          setState({ kind: 'closed' });
          return;
        case 'permission':
          setState({ kind: 'permission', message: describe(error) });
          return;
        case 'unavailable':
          setState({ kind: 'unavailable', message: describe(error) });
          return;
        default:
          again(describe(error));
      }
    });
    return () => {
      stale = true;
      clearTimeout(fallbackTimer);
      clearTimeout(retryTimer.current);
      opened?.close();
      clearPicture();
      playing?.close();
      unlayer();
      if (stream.current === opened) stream.current = undefined;
      if (player.current === playing) player.current = undefined;
    };
  }, [hostId, windowId, pid, binding, desktop, canDesktop, canScreens, codecs, visible, attempt, ownDisplay]);

  // The measurements, each second while they're on.
  useEffect(() => {
    if (!stats) {
      setMeasured(undefined);
      return;
    }
    let before: { counts: PlayerCounts; of: ScreenPlayer<VideoFrame> } | undefined;
    let at = performance.now();
    const timer = setInterval(() => {
      const playing = player.current;
      const now = performance.now();
      if (shown.current) {
        setMeasured(layerMeasured(shown.current));
        return;
      }
      if (!playing) {
        before = undefined;
        setMeasured(undefined);
        return;
      }
      const after = { ...playing.counts };
      const latency = playing.sampleLatency();
      // A stream opened again counts from nothing.
      if (before?.of === playing) setMeasured(measure(before.counts, after, (now - at) / 1000, playing.queueSize, latency));
      before = { counts: after, of: playing };
      at = now;
    }, 1000);
    return () => clearInterval(timer);
  }, [stats]);

  const fit = frame ? letterbox(size, frame, pixelRatio) : undefined;
  const resizing = state.kind === 'waiting' && state.resizing;
  const { placed, scale, setScale } = useScreenZoom(box, fit, state.kind === 'showing' && !options.controlling, resizing);
  useLayerPlace(layer, box, placed);
  const send = useCallback((message: ScreenStreamClientMessage) => {
    if ('focus' in message || ('pointer' in message && message.pointer.action === 'down')) setSelected(false);
    stream.current?.send(message);
  }, []);
  const applications = desktop && managed?.canOpenApps && state.kind === 'showing' ? stream.current?.applications : undefined;
  return { state, placed, scale, setScale, measured, retry, display, ownDisplay, local: layer !== undefined, applications,
    input, send, managed, title, keyboardReady: !desktop || selected };
}
