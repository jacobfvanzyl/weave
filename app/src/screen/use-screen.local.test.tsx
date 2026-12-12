// The local path through the Block's hook (WVE-236): a ticket that offers the core's layers asks
// the Host for surfaces, opens a layer on the service the Host names, shows once it has a
// picture, places it, and closes it with the stream; a core that can't makes the Block decode.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScreenTicket } from '@/app/app-controller';
import type { ScreenCodec, ScreenWindow } from '@/host/protocol';
import type { LayerEvent, LayerPlace, ScreenLayers } from './layer';
import type { DecoderFactory } from './player';
import { screenSocket } from './testing';
import { FALLBACK_DELAY, FIRST_PICTURE_DELAY, useScreen } from './use-screen';

const WINDOW: ScreenWindow = { id: 42, title: 'Docs', app: 'Safari', pid: 7, width: 800, height: 600, scale: 2, onScreen: true };
const SERVICE = 'com.veezee.weave.screen.surfaces.77';

const noDecoder: DecoderFactory<VideoFrame> = () => ({ configure() {}, decode() {}, queueSize: 0, reset() {}, close() {} });

/** The core's layers, by hand: what was opened, placed and closed, and its events to say. */
function core(refuse = false) {
  const opened: string[] = [];
  const places: LayerPlace[] = [];
  const closed = vi.fn();
  let say: (event: LayerEvent) => void = () => {};
  const layers: ScreenLayers = {
    open: async (service, events) => {
      opened.push(service);
      if (refuse) throw new Error(`no service ${service}`);
      say = events;
      return { place: (place) => places.push(place), close: closed };
    },
  };
  return { layers, opened, places, closed, say: (event: LayerEvent) => act(() => say(event)) };
}

function host(layers: ScreenLayers) {
  const sockets: ReturnType<typeof screenSocket>[] = [];
  const attach = vi.fn(async (_hostId: string, window: number): Promise<ScreenTicket> => ({ url: `ws://127.0.0.1:1/${window}`, ticket: `ticket-${window}`, layers }));
  const connect = (url: string, subprotocol: string) => {
    const made = screenSocket();
    sockets.push(made);
    return made.connect(url, subprotocol);
  };
  return { sockets, attach, connect, last: () => sockets[sockets.length - 1] };
}

function Harness({ attach, connect, shown, onControl }: {
  attach: ReturnType<typeof host>['attach'];
  connect: ReturnType<typeof host>['connect'];
  shown?: boolean;
  onControl?(granted: boolean): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { state, local, placed } = useScreen(box, canvas, {
    hostId: 'h',
    props: { window: WINDOW.id, pid: WINDOW.pid, title: WINDOW.title, app: WINDOW.app },
    canScreens: true,
    decoder: noDecoder,
    codecs: async () => ['hevc'] as ScreenCodec[],
    attach,
    connect,
    onControl,
    ...(shown === undefined ? {} : { shown }),
  });
  return (
    <div ref={box}>
      <canvas ref={canvas} />
      <p data-testid='state'>{state.kind}{local ? ' local' : ''}{placed ? ` ${placed.width}x${placed.height}` : ''}</p>
    </div>
  );
}

const stateText = () => screen.getByTestId('state').textContent;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a screen on the local path', () => {
  it('asks for surfaces, draws them in a layer it places, and closes it with the stream', async () => {
    const made = core();
    const hostEnd = host(made.layers);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 400, height: 300, x: 0, y: 0, right: 400, bottom: 300, toJSON: () => ({}) } as DOMRect);
    document.elementFromPoint = () => null;
    const { rerender } = render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const { host: end } = hostEnd.last();
    act(() => end.open());
    expect(end.said()[0]).toMatchObject({ ticket: 'ticket-42', surfaces: true });
    act(() => end.say({ window: WINDOW, codec: 'hevc' }));
    act(() => end.say({ surfaces: { service: SERVICE } }));
    await waitFor(() => expect(made.opened).toEqual([SERVICE]));
    expect(stateText()).toBe('waiting local');
    // The first picture: showing, letterboxed as the canvas would be, and placed over the Block.
    made.say({ type: 'picture', width: 800, height: 600 });
    expect(stateText()).toBe('showing local 400x300');
    await waitFor(() => expect(made.places.at(-1)).toMatchObject({ visible: true, picture: { x: 0, y: 0, width: 400, height: 300 } }));

    // Magnifying stays local. The native layer uses the same clipping rectangle
    // and the same centre as a 2x canvas, without resizing the shared display.
    const before = end.said().length;
    fireEvent.doubleClick(screen.getByTestId('state'), { clientX: 200, clientY: 150 });
    expect(stateText()).toBe('showing local 800x600');
    await waitFor(() => expect(made.places.at(-1)).toMatchObject({
      visible: true,
      box: { x: 0, y: 0, width: 400, height: 300 },
      picture: { x: -200, y: -150, width: 800, height: 600 },
    }));
    expect(end.said()).toHaveLength(before);
    expect(hostEnd.sockets).toHaveLength(1);

    // Hidden, the stream closes, and the layer with it.
    rerender(<Harness attach={hostEnd.attach} connect={hostEnd.connect} shown={false} />);
    expect(made.closed).toHaveBeenCalled();
    expect(stateText()).toBe('paused');
  });

  it('decodes instead when the core can’t take the surfaces', async () => {
    const made = core(true);
    const hostEnd = host(made.layers);
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const first = hostEnd.last().host;
    act(() => first.open());
    act(() => first.say({ window: WINDOW, codec: 'hevc' }));
    act(() => first.say({ surfaces: { service: SERVICE } }));
    await waitFor(() => expect(first.said().at(-1)).toEqual({ keyframe: {} }));
    expect(made.opened).toEqual([SERVICE]);
    expect(hostEnd.sockets).toHaveLength(1);
    expect(hostEnd.last().socket.close).not.toHaveBeenCalled();
  });

  it('falls back if the first surface never arrives, without replaying a late picture', async () => {
    const made = core();
    const hostEnd = host(made.layers);
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const first = hostEnd.last().host;
    vi.useFakeTimers();
    await act(async () => {
      first.open();
      first.say({ window: WINDOW, codec: 'hevc' });
      first.say({ surfaces: { service: SERVICE } });
    });
    expect(stateText()).toBe('waiting local');
    await act(() => vi.advanceTimersByTimeAsync(FIRST_PICTURE_DELAY));
    expect(stateText()).toBe('waiting');
    expect(made.closed).toHaveBeenCalledOnce();
    expect(first.said().at(-1)).toEqual({ keyframe: {} });
    made.say({ type: 'picture', width: 800, height: 600 });
    expect(stateText()).toBe('waiting');
  });

  it('allows a still window after the first picture and restarts the deadline for a new layer', async () => {
    const made = core();
    const hostEnd = host(made.layers);
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const first = hostEnd.last().host;
    vi.useFakeTimers();
    await act(async () => {
      first.open();
      first.say({ window: WINDOW, codec: 'hevc' });
      first.say({ surfaces: { service: SERVICE } });
    });
    await act(() => vi.advanceTimersByTimeAsync(FIRST_PICTURE_DELAY - 1));
    await act(async () => first.say({ surfaces: { service: SERVICE + '.next' } }));
    await act(() => vi.advanceTimersByTimeAsync(2));
    made.say({ type: 'picture', width: 800, height: 600 });
    await act(() => vi.advanceTimersByTimeAsync(FIRST_PICTURE_DELAY * 3));
    expect(first.said()).toHaveLength(1);
    expect(stateText()).toMatch(/^showing local/);
    expect(made.closed).toHaveBeenCalledOnce();
  });

  it('releases control before switching to encoded video if the native layer ends', async () => {
    const made = core();
    const hostEnd = host(made.layers);
    const grants = vi.fn();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} onControl={grants} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const first = hostEnd.last().host;
    act(() => first.open());
    act(() => first.say({ window: WINDOW, codec: 'hevc' }));
    act(() => first.say({ surfaces: { service: SERVICE } }));
    await waitFor(() => expect(stateText()).toBe('waiting local'));
    made.say({ type: 'picture', width: 800, height: 600 });
    act(() => first.say({ control: { focused: true } }));
    vi.useFakeTimers();
    made.say({ type: 'ended' });
    expect(stateText()).toBe('waiting');
    expect(grants.mock.calls).toEqual([[true], [false]]);
    expect(first.said().slice(-2)).toEqual([{ focus: { focused: false } }, { keyframe: {} }]);
    made.say({ type: 'picture', width: 800, height: 600 });
    expect(stateText()).toBe('waiting');
    act(() => first.say({ format: { codec: 'hvc1.1.6.L120.B0', width: 800, height: 600, description: 'AQID' } }));
    await act(() => vi.advanceTimersByTimeAsync(FALLBACK_DELAY * 2));
    expect(hostEnd.sockets).toHaveLength(1);
    expect(made.closed).toHaveBeenCalledTimes(1);
  });

  it('reconnects without surfaces if an older Host ignores the switch', async () => {
    const made = core();
    const hostEnd = host(made.layers);
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const first = hostEnd.last().host;
    act(() => first.open());
    act(() => first.say({ window: WINDOW, codec: 'hevc' }));
    act(() => first.say({ surfaces: { service: SERVICE } }));
    await waitFor(() => expect(stateText()).toBe('waiting local'));
    vi.useFakeTimers();
    made.say({ type: 'ended' });
    await act(() => vi.advanceTimersByTimeAsync(FALLBACK_DELAY));
    expect(hostEnd.sockets).toHaveLength(2);
    const next = hostEnd.last().host;
    act(() => next.open());
    expect(next.said()[0]).not.toHaveProperty('surfaces');
    expect(made.closed).toHaveBeenCalledTimes(1);
  });

  it('decodes as before when the Host sends frames, not where the surfaces are', async () => {
    const made = core();
    const hostEnd = host(made.layers);
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const { host: end } = hostEnd.last();
    act(() => end.open());
    act(() => end.say({ window: WINDOW, codec: 'hevc' }));
    act(() => end.say({ format: { codec: 'hvc1.1.6.L120.B0', width: 1600, height: 1200, description: 'AQID' } }));
    expect(made.opened).toEqual([]);
    expect(stateText()).toBe('waiting');
  });
});
