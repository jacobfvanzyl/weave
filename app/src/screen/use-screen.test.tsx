import { act, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScreenTicket } from '@/app/app-controller';
import type { ScreenCodec, ScreenWindow } from '@/host/protocol';
import type { DecoderFactory } from './player';
import { ScreenError } from './screens';
import { screenSocket } from './testing';
import { type ScreenOptions, useScreen } from './use-screen';

const WINDOW: ScreenWindow = { id: 42, title: 'Docs', app: 'Safari', pid: 7, width: 800, height: 600, scale: 2, onScreen: true };
const FORMAT = { codec: 'hvc1.1.6.L120.B0', width: 1600, height: 1200, description: 'AQID' };

/** A decoder that decodes each frame as it's given. */
const instantDecoder: DecoderFactory<VideoFrame> = ({ output }) => ({
  configure() {},
  decode({ timestamp }) {
    output({ timestamp, displayWidth: 1600, displayHeight: 1200, close() {} } as unknown as VideoFrame);
  },
  queueSize: 0,
  reset() {},
  close() {},
});

function Harness(props: Partial<ScreenOptions>) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { state, display, ownDisplay, title, managed, placed } = useScreen(box, canvas, {
    hostId: 'h',
    props: { window: WINDOW.id, pid: WINDOW.pid, title: WINDOW.title, app: WINDOW.app },
    canScreens: true,
    decoder: instantDecoder,
    codecs: async () => ['hevc', 'h264'] as ScreenCodec[],
    ...props,
  });
  return (
    <div ref={box}>
      <canvas ref={canvas} />
      <p data-testid='hidden'>{String(state.kind === 'waiting' && !!state.hidden)}</p>
      <p data-testid='title'>{title}</p>
      <p data-testid='placed'>{placed && `${placed.width}x${placed.height}`}</p>
      <p data-testid='managed'>{managed?.windows.join(',')}</p>
      <p data-testid='state'>{state.kind}{'message' in state && state.message ? `: ${state.message}` : ''}</p>
      <p data-testid='display'>{ownDisplay ? 'asked' : 'not asked'}{display ? display.virtual ? `, own ${display.width}x${display.height}` : `, kept: ${display.reason}` : ''}</p>
    </div>
  );
}

const stateText = () => screen.getByTestId('state').textContent;

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
};

afterEach(() => {
  setVisibility('visible');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A Host that hands out tickets and streams, each stream a fresh socket. */
function host() {
  const sockets: ReturnType<typeof screenSocket>[] = [];
  const attach = vi.fn(async (_hostId: string, window: number): Promise<ScreenTicket> => ({ url: `ws://127.0.0.1:1/${window}`, ticket: `ticket-${window}` }));
  const connect = (url: string, subprotocol: string) => {
    const made = screenSocket();
    sockets.push(made);
    return made.connect(url, subprotocol);
  };
  return { sockets, attach, connect, last: () => sockets[sockets.length - 1] };
}

describe('a screen on a Block', () => {
  it('opens its stream, waits for the first picture, then shows it', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const { host: end } = hostEnd.last();
    act(() => end.open());
    expect(end.said()[0]).toMatchObject({ ticket: 'ticket-42', codecs: ['hevc', 'h264'] });
    act(() => end.say({ window: WINDOW, codec: 'hevc' }));
    expect(stateText()).toBe('waiting');
    act(() => {
      end.say({ format: FORMAT });
      end.frame(1, true);
    });
    await waitFor(() => expect(stateText()).toBe('showing'));
  });

  it('places the first picture even when it matches the default 300 × 150 canvas', async () => {
    const hostEnd = host();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 150));
    const decoder: DecoderFactory<VideoFrame> = (events) => instantDecoder({
      ...events,
      output: (picture) => events.output({ ...picture, displayWidth: 300, displayHeight: 150 } as VideoFrame),
    });
    render(<Harness decoder={decoder} attach={hostEnd.attach} connect={hostEnd.connect} />);
    for (const count of [1, 2]) {
      await waitFor(() => expect(hostEnd.sockets).toHaveLength(count));
      const { host: end } = hostEnd.last();
      expect(screen.getByTestId('placed')).toBeEmptyDOMElement();
      act(() => {
        end.open();
        end.say({ window: WINDOW, codec: 'hevc' });
        end.say({ format: { ...FORMAT, width: 300, height: 150 } });
        end.frame(1, true);
      });
      await waitFor(() => expect(stateText()).toBe('showing'));
      expect(screen.getByTestId('placed')).toHaveTextContent('300x150');
      if (count === 1) {
        setVisibility('hidden');
        setVisibility('visible');
      }
    }
  });

  it('closes its stream while the page is hidden, and opens another when it shows again', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const first = hostEnd.last();
    act(() => first.host.open());
    setVisibility('hidden');
    expect(first.socket.close).toHaveBeenCalled();
    expect(stateText()).toBe('paused');
    setVisibility('visible');
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(2));
    expect(hostEnd.attach).toHaveBeenCalledTimes(2);
  });

  it('closes its stream when the Block isn’t shown', async () => {
    const hostEnd = host();
    const { rerender } = render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    rerender(<Harness attach={hostEnd.attach} connect={hostEnd.connect} shown={false} />);
    expect(hostEnd.last().socket.close).toHaveBeenCalled();
    rerender(<Harness attach={hostEnd.attach} connect={hostEnd.connect} shown />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(2));
  });

  it.each([1006, 1013])('backs off and requests a new ticket after a temporary close (%i)', async (code) => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    vi.useFakeTimers();
    act(() => hostEnd.last().host.close(code));
    expect(stateText()).toBe('reconnecting');
    await act(async () => { await vi.advanceTimersByTimeAsync(499); });
    expect(hostEnd.attach).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(hostEnd.attach).toHaveBeenCalledTimes(2);
    expect(hostEnd.sockets).toHaveLength(2);
    // The second drop waits longer.
    act(() => hostEnd.last().host.close(code));
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(hostEnd.sockets).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(hostEnd.sockets).toHaveLength(3);
  });

  it('says the window closed, or why its capture failed, and attaches no more', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    act(() => {
      hostEnd.last().host.open();
      hostEnd.last().host.say({ window: WINDOW, codec: 'hevc' });
      hostEnd.last().host.say({ closed: {} });
      hostEnd.last().host.close(4011);
    });
    expect(stateText()).toBe('closed');

    const failing = host();
    render(<Harness attach={failing.attach} connect={failing.connect} />);
    await waitFor(() => expect(failing.sockets).toHaveLength(1));
    act(() => {
      failing.last().host.open();
      failing.last().host.say({ window: WINDOW, codec: 'hevc' });
      failing.last().host.say({ error: { message: 'The capture stopped.' } });
      failing.last().host.close(4012);
    });
    expect(screen.getAllByTestId('state')[1].textContent).toBe('failed: The capture stopped.');
    expect(failing.attach).toHaveBeenCalledTimes(1);
  });

  it('says the window closed instead of guessing a replacement after its id disappears', async () => {
    const hostEnd = host();
    hostEnd.attach.mockRejectedValueOnce(new ScreenError('unknownWindow', 'no window 42'));
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(stateText()).toBe('closed'));
    expect(hostEnd.attach).toHaveBeenCalledExactlyOnceWith('h', 42, 7);
    expect(hostEnd.sockets).toHaveLength(0);
  });

  it('makes no ticket for an unverified source or for a desktop on a window-only Host', async () => {
    const hostEnd = host();
    const { rerender } = render(<Harness attach={hostEnd.attach} props={{ window: 42, title: 'Docs', app: 'Safari' }} />);
    await waitFor(() => expect(stateText()).toEqual('closed'));
    rerender(<Harness attach={hostEnd.attach} props={{ window: 0, desktop: true, title: '', app: 'Virtual Desktop' }} />);
    await waitFor(() => expect(stateText()).toMatch(/^unavailable/));
    expect(hostEnd.attach).not.toHaveBeenCalled();
  });

  it('requires an isolated display for the desktop, receives managed windows and stops on unexpected placement', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} canDesktop props={{ window: 0, desktop: true, ownDisplay: true, title: '', app: 'Virtual Desktop' }} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    expect(hostEnd.attach).toHaveBeenCalledWith('h', 0, undefined);
    const peer = hostEnd.last().host;
    act(() => peer.open());
    expect(peer.said()[0]).toMatchObject({ ownDisplay: true });
    act(() => {
      peer.say({ window: { ...WINDOW, id: 0 }, codec: 'hevc' });
      peer.say({ desktop: { windows: [73, 74] } });
    });
    expect(screen.getByTestId('managed')).toHaveTextContent('73,74');
    act(() => peer.say({ display: { virtual: false, reason: 'unavailable' } }));
    expect(stateText()).toMatch(/^failed: .*isolate/);
  });

  it('does not show an unverified desktop image or a different process with the same window id', async () => {
    const hostEnd = host();
    const { rerender } = render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    act(() => {
      hostEnd.last().host.open();
      hostEnd.last().host.say({ window: { ...WINDOW, pid: 10 }, codec: 'hevc' });
    });
    expect(stateText()).toMatch(/^failed: .*changed/);
    rerender(<Harness attach={hostEnd.attach} connect={hostEnd.connect} canDesktop props={{ window: 0, desktop: true, title: '', app: 'Virtual Desktop' }} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(2));
    const { host: end, socket } = hostEnd.last();
    act(() => {
      end.open();
      end.say({ window: { ...WINDOW, id: 0, onScreen: false }, codec: 'hevc' });
    });
    expect(screen.getByTestId('hidden')).toHaveTextContent('false');
    act(() => end.say({ format: FORMAT }));
    expect(stateText()).toMatch(/^failed: .*identify/);
    expect(socket.close).toHaveBeenCalled();
  });

  it('drops stale pictures and private control on real desktop resizes and refuses a different display', async () => {
    const hostEnd = host();
    const onControl = vi.fn();
    const { container } = render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} onControl={onControl}
      canDesktop props={{ window: 0, desktop: true, title: '', app: 'Virtual Desktop' }} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const { host: end } = hostEnd.last();
    const display = { virtual: true, id: 11, width: 1600, height: 1200, scale: 2 };
    act(() => {
      end.open();
      end.say({ window: { ...WINDOW, id: 0 }, codec: 'hevc' });
      end.say({ display });
      end.say({ format: FORMAT });
      end.frame(1, true);
    });
    await waitFor(() => expect(stateText()).toBe('showing'));
    act(() => {
      end.say({ control: { focused: true } });
      end.say({ display });
    });
    expect(onControl.mock.calls).toEqual([[true]]);
    act(() => {
      end.frame(2, false);
      end.say({ display: { ...display, width: 1200, height: 1600 } });
    });
    expect(onControl.mock.calls).toEqual([[true], [false]]);
    expect(stateText()).toBe('waiting');
    expect(container.querySelector('canvas')?.width).toBe(0);
    act(() => {
      end.say({ format: FORMAT });
      end.frame(3, true);
    });
    await waitFor(() => expect(stateText()).toBe('showing'));
    act(() => end.say({ display: { ...display, id: 22 } }));
    expect(stateText()).toMatch(/^failed: .*isolate/);
    expect(container.querySelector('canvas')?.width).toBe(0);
  });

  it('says what to allow when the Host may not record its screen, and when it shows no windows', async () => {
    const refusing = vi.fn(async (): Promise<ScreenTicket> => { throw new ScreenError('permission', 'Allow weave in System Settings.'); });
    render(<Harness attach={refusing} />);
    await waitFor(() => expect(stateText()).toBe('permission: Allow weave in System Settings.'));
  });

  it('says so where the Host has no screens, or the web view decodes neither codec', async () => {
    const { unmount } = render(<Harness canScreens={false} />);
    expect(stateText()).toMatch(/^unavailable/);
    unmount();
    render(<Harness codecs={async () => []} />);
    await waitFor(() => expect(stateText()).toBe('unsupported'));
  });

  it('keeps changing document titles local to the stream', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    act(() => {
      hostEnd.last().host.open();
      hostEnd.last().host.say({ window: WINDOW, codec: 'hevc' });
      hostEnd.last().host.say({ window: { title: 'Docs — 2', width: 800, height: 600, scale: 2 } });
    });
    expect(screen.getByTestId('title')).toHaveTextContent('Docs — 2');
  });
});

describe('a screen on a display of its own', () => {
  const asking = { window: WINDOW.id, pid: WINDOW.pid, title: WINDOW.title, app: WINDOW.app, ownDisplay: true };

  it('is asked for where the Host gives one, and another stream asks when the Block changes its mind', async () => {
    const hostEnd = host();
    const { rerender } = render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} canOwnDisplay props={asking} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    act(() => hostEnd.last().host.open());
    expect(hostEnd.last().host.said()[0]).toMatchObject({ ticket: 'ticket-42', ownDisplay: true, scale: expect.any(Number) });
    expect(screen.getByTestId('display').textContent).toBe('asked');

    const { ownDisplay: _, ...plain } = asking;
    rerender(<Harness attach={hostEnd.attach} connect={hostEnd.connect} canOwnDisplay props={plain} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(2));
    expect(hostEnd.sockets[0].socket.close).toHaveBeenCalled();
    act(() => hostEnd.last().host.open());
    expect(hostEnd.last().host.said()[0]).not.toHaveProperty('ownDisplay');
  });

  it('isn’t asked for of a Host that doesn’t give one', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} props={asking} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    act(() => hostEnd.last().host.open());
    expect(hostEnd.last().host.said()[0]).not.toHaveProperty('ownDisplay');
    expect(screen.getByTestId('display').textContent).toBe('not asked');
  });

  it('hears where the window is, the stream going on when the Host kept it where it was', async () => {
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} canOwnDisplay props={asking} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const { host: end } = hostEnd.last();
    act(() => {
      end.open();
      end.say({ window: WINDOW, codec: 'hevc' });
      end.say({ display: { virtual: false, reason: 'No Accessibility.' } });
      end.say({ format: FORMAT });
      end.frame(1, true);
    });
    await waitFor(() => expect(stateText()).toBe('showing'));
    expect(screen.getByTestId('display').textContent).toBe('asked, kept: No Accessibility.');
    act(() => end.say({ display: { virtual: true, id: 7, width: 1600, height: 1260, scale: 2, windowWidth: 800, windowHeight: 600, fitted: true } }));
    expect(screen.getByTestId('display').textContent).toBe('asked, own 1600x1260');
  });

  it('tells the Host the Block’s own size and ratio, which a picture of the Block’s shape doesn’t change', async () => {
    let rect = { width: 400, height: 300 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ ...rect, x: 0, y: 0, top: 0, left: 0, right: rect.width, bottom: rect.height, toJSON() {} }) as DOMRect);
    vi.stubGlobal('devicePixelRatio', 2);
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(changed: () => void) { observers.push(changed); }
      observe() {}
      disconnect() {}
    });
    const hostEnd = host();
    render(<Harness attach={hostEnd.attach} connect={hostEnd.connect} canOwnDisplay props={asking} />);
    await waitFor(() => expect(hostEnd.sockets).toHaveLength(1));
    const { host: end } = hostEnd.last();
    act(() => end.open());
    expect(end.said()[0]).toMatchObject({ size: { width: 800, height: 600 }, ownDisplay: true, scale: 2 });
    // The window takes the Block's shape: the picture is the Block's size now, then larger still.
    act(() => {
      end.say({ window: WINDOW, codec: 'hevc' });
      end.say({ display: { virtual: true, id: 7, width: 800, height: 660, scale: 2, windowWidth: 400, windowHeight: 300, fitted: true } });
      end.say({ format: { ...FORMAT, width: 800, height: 600 } });
      end.frame(1, true);
      end.say({ format: FORMAT });
      end.frame(2, true);
    });
    await waitFor(() => expect(stateText()).toBe('showing'));
    await act(async () => { await new Promise((done) => setTimeout(done, 300)); });
    expect(end.said()).toHaveLength(1);

    // The Block itself resizing is told, with the ratio.
    rect = { width: 500, height: 300 };
    act(() => observers.forEach((changed) => changed()));
    await waitFor(() => expect(end.said()).toEqual([expect.anything(), { resize: { width: 1000, height: 600, scale: 2 } }]));
  });
});
