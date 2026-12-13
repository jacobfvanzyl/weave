import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, AppModel, OpenSession } from '@/app/app-controller';
import { useAppWindowViews } from '@/app/app-window-views';
import { runCommand } from '@/app/commands';
import { useMockController } from '@/app/use-mock-controller';
import { AppShell } from '@/components/app-shell';
import { WindowPicker } from '@/components/session/window-picker';
import type { BlockContext } from '@/components/session/blocks';
import { screenBlockType } from '@/components/session/screen-block';
import { ScreenError } from '@/screen/screens';
import { screenSocket } from '@/screen/testing';
import type { ScreenLayers } from '@/screen/layer';
import { appBlock, desktopBlock, screenBlock } from '@/session/blocks';
import { layoutWith, removeBlock, setBlockProps } from '@/session/layout';
import { useScreenViews } from './visible-screens';

function MockApp({ scenario }: { scenario: 'screens' | 'session' | 'desktop' }) {
  return <AppShell controller={useMockController(scenario)} />;
}

// The test environment has no WebCodecs: this web view "decodes" both, so the Blocks go on to attach.
const had = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
beforeAll(() => {
  (globalThis as { VideoDecoder?: unknown }).VideoDecoder = class {
    static isConfigSupported = async () => ({ supported: true });
  };
});
afterAll(() => {
  (globalThis as { VideoDecoder?: unknown }).VideoDecoder = had;
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.deviceIdiom = 'pad';
});

const newBlock = () => screen.findByRole('menu', { name: 'New Block' });

describe('App Blocks', () => {
  const safari = { id: 101, pid: 501, title: 'weave — docs', app: 'Safari', width: 1280, height: 800, scale: 2, onScreen: true };

  it('remembers a choice made before the layout, but forgets a removed or replaced assignment', () => {
    const old = desktopBlock('same');
    const chosen = appBlock(safari, old.id);
    const replaced = appBlock(safari, old.id);
    const session: OpenSession = { key: 'mac:/repo', hostId: 'mac', directory: '/repo', layout: layoutWith([old]), saved: true };
    const inSession = (block: typeof chosen) => ({ ...session, layout: layoutWith([block]) });
    const view = renderHook((active) => useAppWindowViews({ session: active } as AppModel), { initialProps: session });
    const choice = { kind: 'keeping' } as const;
    act(() => view.result.current.set(session, chosen, choice));
    view.rerender({ ...session });
    expect(view.result.current.get(session, chosen)).toBe(choice);
    view.rerender(inSession(chosen));
    act(() => view.result.current.set(session, chosen, { kind: 'viewing' }, choice));
    expect(view.result.current.get(session, chosen)).toEqual({ kind: 'viewing' });
    view.rerender(inSession(replaced));
    expect(view.result.current.get(session, replaced)).toBeUndefined();
    view.rerender(inSession(chosen));
    expect(view.result.current.get(session, chosen)).toBeUndefined();
    act(() => view.result.current.set(session, chosen, choice));
    view.rerender(session);
    act(() => view.result.current.set(session, chosen, { kind: 'viewing' }, choice));
    expect(view.result.current.get(session, chosen)).toBeUndefined();
  });

  async function pick(overrides: Partial<AppActions> | ((actions: AppActions) => Partial<AppActions>)) {
    const user = userEvent.setup();
    function Mac() {
      const controller = useMockController('apps');
      const actions = typeof overrides === 'function' ? overrides(controller.actions) : overrides;
      return <AppShell controller={{ ...controller, actions: { ...controller.actions, ...actions } }} />;
    }
    render(<Mac />);
    act(() => { expect(runCommand('app.window')).toBe(true); });
    expect(await screen.findByRole('option', { name: /Release notes.*Go to fix-reconnect/ })).toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: /weave — docs.*Keep here/ }));
    return user;
  }

  it('does not send someone missing Accessibility to the Screen Recording setting', async () => {
    await pick({ attachScreen: async () => { throw new ScreenError('permission', 'Allow Accessibility on the Mac.'); } });
    expect(await screen.findByText('Check Mac permissions')).toBeInTheDocument();
    expect(screen.getByText(/Allow Accessibility/)).toBeInTheDocument();
    expect(screen.queryByText('Allow Screen Recording')).not.toBeInTheDocument();
  });

  it('reconnects an unassigned window in the existing slot only after a new selection', async () => {
    const attachScreen = vi.fn(async () => { throw new ScreenError('unknownWindow', 'The helper restarted.'); });
    const selected = vi.fn();
    const user = await pick((actions) => ({
      attachScreen,
      // The saved assignment is gone, but the live Mac still has that window.
      listScreens: async (id) => (await actions.listScreens!(id)).map((item) => item.id === safari.id ? safari : item),
      async keepWindow(key, block, change) {
        actions.updateLayout!(key, change);
        selected(block.id, block.props?.binding);
      },
    }));
    expect(await screen.findByText('Window no longer assigned')).toBeInTheDocument();
    expect(selected).toHaveBeenCalledTimes(1);
    act(() => { runCommand('app.window'); });
    const reconnect = await screen.findByRole('option', { name: /weave — docs.*Reconnect/ });
    expect(selected).toHaveBeenCalledTimes(1);
    await user.click(reconnect);
    await waitFor(() => expect(attachScreen).toHaveBeenCalledTimes(2));
    expect(selected).toHaveBeenCalledTimes(2);
    expect(selected.mock.calls[1][0]).toBe(selected.mock.calls[0][0]);
    expect(selected.mock.calls[1][1]).not.toBe(selected.mock.calls[0][1]);
    expect(screen.getAllByText('Window no longer assigned')).toHaveLength(1);
  });

  it('keeps a failed assignment visible for an explicit replacement without attaching', async () => {
    const attachScreen = vi.fn();
    const failed = vi.fn(() => { throw new Error('Window is already in use.'); });
    const user = await pick((actions) => ({
      attachScreen,
      async keepWindow(key, _block, change) {
        actions.updateLayout!(key, change);
        failed();
      },
    }));
    expect(await screen.findByText('Window is already in use.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Choose a window…' }));
    expect(await screen.findByRole('dialog', { name: 'Replace app window' })).toBeInTheDocument();
    expect(attachScreen).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it.each(['confirmed', 'wrong assignment', 'no display', 'not virtual', 'changed display'])(
    'opens a local surface only for the selected window on its dedicated display (%s)', async (scenario) => {
      const { host, connect, socket } = screenSocket();
      const close = vi.fn();
      const open = vi.fn<ScreenLayers['open']>(async (_service, events) => {
        events({ type: 'picture', width: 1280, height: 800 });
        return { close, place: vi.fn() };
      });
      const attachScreen = vi.fn<NonNullable<AppActions['attachScreen']>>(async () => ({ url: 'ws://screen.invalid', ticket: 'test', layers: { open } }));
      const user = await pick({ attachScreen, connectScreen: connect });
      await waitFor(() => expect(host.subprotocol()).not.toBe(''));
      expect(attachScreen).toHaveBeenCalledTimes(1);
      const [, id, pid, binding] = attachScreen.mock.calls[0];
      expect([id, pid, binding]).toEqual([101, 501, expect.stringMatching(/^[a-f0-9]{32}$/)]);
      const display = { id: 42, virtual: true, width: 1280, height: 800 };
      act(() => {
        host.open();
        host.say({ window: { ...safari, binding: scenario === 'wrong assignment' ? undefined : binding }, codec: 'h264' });
        if (scenario !== 'no display') host.say({ display: { ...display, virtual: scenario !== 'not virtual' } });
        host.say({ input: { available: true } });
        host.say({ surfaces: { service: 'opaque' } });
      });
      expect(host.said()[0]).toMatchObject({ ownDisplay: true, surfaces: true });
      if (scenario === 'confirmed' || scenario === 'changed display') {
        await waitFor(() => expect(screen.getByRole('button', { name: 'Control' })).toBeEnabled());
        expect(open).toHaveBeenCalledTimes(1);
        if (scenario === 'changed display') act(() => host.say({ display: { ...display, id: 43 } }));
        else {
          await user.click(screen.getByRole('button', { name: 'Disconnect screen' }));
          expect(await screen.findByRole('button', { name: 'Open window' })).toBeInTheDocument();
        }
        await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      } else expect(open).not.toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalledTimes(1);
      if (scenario !== 'confirmed') expect(await screen.findByText(/dedicated display|changed before it opened/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Control' })).not.toBeInTheDocument();
    },
  );
});

describe('a dedicated desktop', () => {
  it.each(['hide', 'disconnect'])('keeps one viewer through zoom, float and dock, then releases on %s', async (end) => {
    const user = userEvent.setup();
    const { host, socket, connect } = screenSocket();
    const close = vi.fn();
    const layers: ScreenLayers = {
      async open(_service, events) {
        events({ type: 'picture', width: 1280, height: 800 });
        return { close, place: vi.fn() };
      },
    };
    const attachScreen = vi.fn(async () => ({ url: 'ws://screen.invalid', ticket: 'test', layers }));
    function Desktop() {
      const { model, actions } = useMockController('desktop');
      return <AppShell controller={{ model, actions: { ...actions, attachScreen, connectScreen: connect } }} />;
    }
    render(<Desktop />);
    await user.click(screen.getByRole('button', { name: 'Open desktop' }));
    await waitFor(() => expect(host.subprotocol()).not.toBe(''));
    act(() => {
      host.open();
      host.say({ window: { id: 0, pid: 0, onScreen: false }, codec: 'h264' });
      host.say({ display: { id: 42, virtual: true, width: 1280, height: 800 } });
      host.say({ desktop: { windows: [1] } });
      host.say({ surfaces: { service: 'opaque' } });
    });
    const canvas = document.querySelector<HTMLCanvasElement>('[data-slot="screen-canvas"]');
    expect(canvas).toBeInTheDocument();
    for (const action of ['Zoom', 'Unzoom', 'Float', 'Dock']) {
      await user.click(await screen.findByRole('button', { name: `${action} Virtual Desktop` }));
      const floating = action === 'Float';
      const pane = await screen.findByRole('group', { name: `${floating ? 'Floating' : 'Block'}, Virtual Desktop` });
      expect(pane).toContainElement(canvas);
      expect(within(pane).getByRole('button', { name: 'Restore windows' })).toBeInTheDocument();
      expect(socket.close).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(attachScreen).toHaveBeenCalledTimes(1);
    }
    if (end === 'hide') {
      await user.click(screen.getByRole('button', { name: 'Zoom Update the Host protocol spec' }));
    } else {
      await user.click(screen.getByRole('button', { name: 'Disconnect screen' }));
    }
    expect(canvas).not.toBeInTheDocument();
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps a local pick while waiting for its layout and drops it if the Host later rolls back', () => {
    const saved = desktopBlock('same');
    const chosen = screenBlock({ id: 72, pid: 100, title: 'Example', app: 'Preview' }, saved.id);
    const old = layoutWith([saved]);
    const view = renderHook((layout) => useScreenViews('mac', layout), { initialProps: old });
    act(() => view.result.current.viewing(chosen, true));
    view.rerender({ ...old });
    expect(view.result.current.isViewing(saved)).toBe(false);
    view.rerender(layoutWith([chosen]));
    expect(view.result.current.isViewing(chosen)).toBe(true);
    view.rerender(old);
    expect(view.result.current.isViewing(saved)).toBe(false);
    view.rerender(layoutWith([chosen]));
    expect(view.result.current.isViewing(chosen)).toBe(false);
  });

  it.each(['remove', 'retarget'])('forgets local viewing consent when another device changes the Block (%s)', async (operation) => {
    const user = userEvent.setup();
    const { socket, host, connect } = screenSocket();
    const attachScreen = vi.fn(async () => ({ url: 'ws://screen.invalid', ticket: 'test' }));
    function Shared({ changed = false }: { changed?: boolean }) {
      const { model, actions } = useMockController('desktop');
      const session = model.session!;
      const other = screenBlock({ id: 72, pid: 100, title: 'Example', app: 'Preview' }, 'desktop');
      const layout = !changed ? session.layout : operation === 'remove'
        ? removeBlock(session.layout, 'desktop')
        : setBlockProps(session.layout, 'desktop', other.props);
      return <AppShell controller={{ model: { ...model, session: { ...session, layout } }, actions: { ...actions, attachScreen, connectScreen: connect } }} />;
    }
    const view = render(<Shared />);
    await user.click(screen.getByRole('button', { name: 'Open desktop' }));
    await waitFor(() => expect(host.subprotocol()).not.toBe(''));
    act(() => host.open());
    view.rerender(<Shared changed />);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(attachScreen).toHaveBeenCalledTimes(1);
    view.rerender(<Shared />);
    expect(screen.getByRole('button', { name: 'Open desktop' })).toBeInTheDocument();
    expect(attachScreen).toHaveBeenCalledTimes(1);
  });

  async function openDesktop(layers: ScreenLayers) {
    const { host, connect } = screenSocket();
    const attachScreen = vi.fn(async () => ({ url: 'ws://screen.invalid', ticket: 'test', layers }));
    const context = {
      controller: {
        model: { hosts: [{ id: 'h', name: 'mac', status: 'connected', canScreens: true, canScreenDesktop: true, canScreenInput: true }] },
        actions: { attachScreen, connectScreen: connect },
      },
      session: { hostId: 'h' },
      viewing: true,
    } as unknown as BlockContext;
    const Body = screenBlockType.Body;
    // Give the initial picture a real size in jsdom so zoom can change its placement.
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 400));
    try {
      render(<><Body block={desktopBlock()} context={context} /><button>Elsewhere</button></>);
      await waitFor(() => expect(host.subprotocol()).not.toBe(''));
    } finally {
      bounds.mockRestore();
    }
    return host;
  }

  it('keeps the zoom menu and selection through a desktop resize while waiting for safe input', async () => {
    const user = userEvent.setup();
    const pictures: (() => void)[] = [];
    const host = await openDesktop({
      async open(_service, events) {
        pictures.push(() => events({ type: 'picture', width: 1280, height: 800 }));
        return { close: vi.fn(), place: vi.fn() };
      },
    });
    const display = (width: number) => host.say({ display: { id: 42, virtual: true, width, height: 800 } });
    act(() => {
      host.open();
      host.say({ window: { id: 0, pid: 0, onScreen: false }, codec: 'h264' });
      display(1280);
      host.say({ desktop: { windows: [1] } });
      host.say({ input: { available: true } });
      host.say({ surfaces: { service: 'opaque' } });
      pictures[0]();
    });
    const control = screen.getByRole('button', { name: 'Control' });
    await waitFor(() => expect(control).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Zoom view' }));
    act(() => { display(1440); host.say({ input: { available: true } }); });
    expect(control).toBeDisabled();
    await user.click(screen.getByRole('menuitemradio', { name: '200%' }));
    act(() => { pictures[0](); });
    expect(control).toBeDisabled();
    act(() => pictures[1]());
    await waitFor(() => expect(control).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Zoom view, 200%' })).toBeInTheDocument();
    act(() => display(1280));
    expect(control).toBeDisabled();
    act(() => pictures[2]());
    expect(screen.getByRole('button', { name: 'Zoom view, 200%' })).toBeInTheDocument();
  });

  it('waits for a private control grant, separates text from Return and never takes back a transferred grant', async () => {
    const user = userEvent.setup();
    const host = await openDesktop({
      async open(_service, events) {
        events({ type: 'picture', width: 1280, height: 800 });
        return { close: vi.fn(), place: vi.fn() };
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      act(() => {
        host.open();
        host.say({ window: { id: 0, pid: 0, onScreen: false }, codec: 'h264' });
        host.say({ display: { id: 42, virtual: true, width: 1280, height: 800 } });
        host.say({ desktop: { windows: [1] } });
        host.say({ input: { available: true } });
      });
      expect(screen.getByText('Waiting for the Virtual Desktop…')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      act(() => vi.advanceTimersByTime(3000));
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByRole('button', { name: 'Control' })).toBeDisabled();
    act(() => host.say({ surfaces: { service: 'opaque' } }));
    const control = screen.getByRole('button', { name: 'Control' });
    await waitFor(() => expect(control).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Zoom view' }));
    await user.click(screen.getByRole('menuitemradio', { name: '200%' }));
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    expect(screen.getByRole('button', { name: 'Zoom view, 200%' })).toBeInTheDocument();
    expect(host.said()).toHaveLength(1);
    await user.click(control);
    expect(screen.queryByRole('button', { name: /Zoom view/ })).toBeNull();
    expect(host.said().at(-1)).toEqual({ focus: { focused: true } });
    expect(screen.queryByRole('application')).toBeNull();
    act(() => host.say({ control: { focused: true } }));
    expect(screen.getByRole('application')).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Type text' }));
    const field = screen.getByRole('textbox', { name: 'Text to type on the Mac' });
    const type = screen.getByRole('button', { name: 'Type' });
    const press = (name: string) => screen.getByRole('button', { name: `Press ${name} on the Mac` });
    const enter = press('Return');
    expect(enter).toBeDisabled();
    expect(press('Tab')).toBeDisabled();
    await user.type(field, 'Ås 𐍈{Enter}');
    expect(screen.getByText('Select a window on the desktop to type.')).toBeInTheDocument();
    expect(type).toBeDisabled();
    expect(field).toHaveValue('Ås 𐍈');
    act(() => host.say({ keyboard: { ready: true } }));
    expect(type).toBeEnabled();
    expect(enter).toBeDisabled();
    expect(press('Backspace')).toBeDisabled();
    act(() => host.say({ keyboard: { ready: false } }));
    expect(type).toBeDisabled();
    expect(field).toHaveValue('Ås 𐍈');
    act(() => host.say({ keyboard: { ready: true } }));
    expect(host.said()).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Type' }));
    expect(host.said().at(-1)).toEqual({ text: { text: 'Ås 𐍈' } });
    for (const [label, code] of [
      ['Tab', 'Tab'], ['Left Arrow', 'ArrowLeft'], ['Up Arrow', 'ArrowUp'],
      ['Down Arrow', 'ArrowDown'], ['Right Arrow', 'ArrowRight'], ['Backspace', 'Backspace'],
      ['Esc', 'Escape'], ['Return', 'Enter'],
    ]) {
      const before = host.said().length;
      await user.click(press(label));
      expect(host.said().slice(before)).toEqual([{ key: { action: 'press', code } }]);
      expect(field).toHaveFocus();
    }
    await user.type(field, 'discard this unsent draft');
    act(() => host.say({ control: { focused: false } }));
    expect(screen.queryByText('Control on')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText(/Control was released/)).toBeInTheDocument();
    act(() => host.say({ control: { focused: true } }));
    expect(screen.queryByRole('application')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Control' }));
    act(() => host.say({ control: { focused: true } }));
    await user.click(screen.getByRole('button', { name: 'Type text' }));
    expect(screen.getByRole('button', { name: 'Press Return on the Mac' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(host.said().at(-1)).toEqual({ focus: { focused: false } });
    expect(screen.getByRole('button', { name: 'Control' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Control' }));
    act(() => host.say({ control: { focused: true } }));
    await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(screen.queryByRole('application')).toBeNull();
    expect(host.said().at(-1)).toEqual({ focus: { focused: false } });
  });

  it('lists apps only by request and discards the choices when the Host withdraws access', async () => {
    const user = userEvent.setup();
    const { host, connect } = screenSocket();
    const layers: ScreenLayers = {
      async open(_service, events) {
        events({ type: 'picture', width: 1280, height: 800 });
        return { close: vi.fn(), place: vi.fn() };
      },
    };
    const attachScreen = vi.fn(async () => ({ url: 'ws://screen.invalid', ticket: 'test', layers }));
    const context = {
      controller: {
        model: { hosts: [{ id: 'h', name: 'Studio', status: 'connected', canScreens: true, canScreenDesktop: true }] },
        actions: { attachScreen, connectScreen: connect, listScreens: async () => [] },
      },
      session: { hostId: 'h' },
      viewing: true,
    } as unknown as BlockContext;
    const Body = screenBlockType.Body;
    render(<Body block={desktopBlock()} context={context} />);
    await waitFor(() => expect(attachScreen).toHaveBeenCalled());
    act(() => {
      host.open();
      host.say({ window: { id: 0, pid: 0, onScreen: false }, codec: 'h264' });
    });
    expect(screen.queryByRole('button', { name: 'Bring a window here' })).toBeNull();
    act(() => {
      host.say({ display: { id: 42, virtual: true, width: 1280, height: 800 } });
      host.say({ desktop: { windows: [] } });
      host.say({ surfaces: { service: 'opaque' } });
    });
    await user.click(await screen.findByRole('button', { name: 'Bring a window here' }));
    expect(screen.queryByRole('button', { name: 'Open an app…' })).toBeNull();
    act(() => host.say({ desktop: { windows: [], canOpenApps: true } }));
    const open = await screen.findByRole('button', { name: 'Open an app…' });
    expect(host.said()).toHaveLength(1);
    await user.click(open);
    expect(host.said().slice(1)).toEqual([{ applications: {} }]);
    const item = { id: '41df9312-93ce-4a61-80d3-530214fd519a', bundleId: 'com.apple.TextEdit', name: 'TextEdit' };
    act(() => host.say({ applications: { items: [item] } }));
    await user.click(await screen.findByRole('option', { name: /TextEdit/ }));
    expect(screen.getByRole('button', { name: 'Back' })).toHaveFocus();
    expect(screen.getByRole('dialog', { name: 'Open TextEdit on Studio?' })).toHaveTextContent(item.bundleId);
    expect(host.said()).toHaveLength(2);
    act(() => host.say({ desktop: { windows: [] } }));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => host.say({ desktop: { windows: [], canOpenApps: true } }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(host.said()).toHaveLength(2);
  });

  it('explains an old Dispatcher in saved Blocks and New Block without offering unusable commands', async () => {
    const user = userEvent.setup();
    const issue = 'Update the Dispatcher on homelab to view Mac windows and desktops.';
    const attachScreen = vi.fn();
    const listScreens = vi.fn();
    function OlderRoute() {
      const { model, actions } = useMockController('screens');
      const hosts = model.hosts.map((host) => ({ ...host, screenIssue: issue }));
      return <AppShell controller={{ model: { ...model, hosts }, actions: { ...actions, attachScreen, listScreens } }} />;
    }
    render(<OlderRoute />);
    const safari = within(screen.getByRole('group', { name: 'Block, Safari — weave — docs' }));
    expect(safari.getByText(issue)).toBeInTheDocument();
    expect(safari.queryByRole('button', { name: 'View window' })).toBeNull();
    expect(runCommand('screen.window')).toBe(false);
    expect(runCommand('screen.desktop')).toBe(false);
    await user.click(safari.getByRole('button', { name: 'Split Safari — weave — docs right' }));
    const menu = within(await newBlock());
    expect(menu.queryByRole('menuitem', { name: 'Window…' })).toBeNull();
    expect(menu.queryByRole('menuitem', { name: 'Virtual Desktop' })).toBeNull();
    expect(menu.getByRole('menuitem', { name: /Screen sharing/ })).toHaveTextContent(issue);
    expect(attachScreen).not.toHaveBeenCalled();
    expect(listScreens).not.toHaveBeenCalled();
  });

  it('opens the Virtual Desktop already in the layout without creating a duplicate', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='desktop' />);
    const desktop = within(screen.getByRole('group', { name: 'Block, Virtual Desktop' }));
    act(() => expect(runCommand('screen.desktop')).toBe(true));
    await desktop.findByRole('button', { name: 'Bring a window here' });
    expect(screen.getAllByRole('group', { name: 'Block, Virtual Desktop' })).toHaveLength(1);
    await user.click(desktop.getByRole('button', { name: 'Disconnect screen' }));
    expect(desktop.getByRole('button', { name: 'Open desktop' })).toBeInTheDocument();
  });

  it('arranges managed windows and returns just the selected one without enabling control', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='desktop' />);
    const desktop = within(screen.getByRole('group', { name: 'Block, Virtual Desktop' }));
    await user.click(desktop.getByRole('button', { name: 'Open desktop' }));
    for (const name of [/Calculator/, /Notes/]) {
      await user.click(await desktop.findByRole('button', { name: 'Bring a window here' }));
      await user.click(await screen.findByRole('option', { name }));
    }
    const manage = () => desktop.getByRole('button', { name: 'Manage windows' });
    for (const name of ['Tile windows', 'Cascade windows', 'Return a window…']) {
      await user.click(manage());
      await user.click(await screen.findByRole('menuitem', { name }));
    }
    const dialog = within(await screen.findByRole('dialog', { name: 'Return a window' }));
    expect(await dialog.findAllByRole('option')).toHaveLength(2);
    expect(dialog.queryByRole('option', { name: /Safari/ })).toBeNull();
    await user.click(dialog.getByRole('option', { name: /Notes/ }));
    expect(await desktop.findByText('1 window')).toBeVisible();
    expect(desktop.getByRole('button', { name: 'Control' })).toHaveAttribute('aria-pressed', 'false');
    await user.click(desktop.getByRole('button', { name: 'Bring a window here' }));
    expect(await screen.findByRole('option', { name: /Notes/ })).toBeVisible();
    expect(screen.queryByRole('option', { name: /Calculator/ })).toBeNull();
  });

  it('requires a local choice after restore and can bring and return windows without granting control', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='desktop' />);
    const desktop = within(screen.getByRole('group', { name: 'Block, Virtual Desktop' }));
    expect(desktop.queryByRole('button', { name: 'Bring a window here' })).not.toBeInTheDocument();
    await user.click(desktop.getByRole('button', { name: 'Open desktop' }));
    expect(await desktop.findByText('View only')).toBeInTheDocument();
    await user.click(await desktop.findByRole('button', { name: 'Bring a window here' }));
    const windows = await screen.findByRole('dialog', { name: 'Bring a window here' });
    await user.click(await within(windows).findByRole('option', { name: /Calculator/ }));
    expect(await desktop.findByText('1 window')).toBeInTheDocument();
    expect(desktop.getByRole('button', { name: 'Control' })).toHaveAttribute('aria-pressed', 'false');
    await user.click(desktop.getByRole('button', { name: 'Bring a window here' }));
    expect(await screen.findByRole('option', { name: /Notes/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Calculator/ })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(desktop.getByRole('button', { name: 'Restore windows' }));
    expect(desktop.queryByRole('button', { name: 'Restore windows' })).toBeNull();
    await user.click(desktop.getByRole('button', { name: 'Disconnect screen' }));
    expect(desktop.getByRole('button', { name: 'Open desktop' })).toBeInTheDocument();
    expect(desktop.queryByRole('button', { name: 'Control' })).toBeNull();
  });
});

describe('a window’s Block (WVE-236)', () => {
  it('is named by the window’s app and title, and says why it can’t show it', async () => {
    render(<MockApp scenario='screens' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    const safari = within(session).getByRole('group', { name: 'Block, Safari — weave — docs' });
    const user = userEvent.setup();
    expect(within(safari).queryByRole('button', { name: 'Disconnect screen' })).not.toBeInTheDocument();
    await user.click(within(safari).getByRole('button', { name: 'View window' }));
    expect(await within(safari).findByText(/Connecting to mac/)).toBeInTheDocument();
    const notes = within(session).getByRole('group', { name: 'Block, Notes — Shopping' });
    await user.click(within(notes).getByRole('button', { name: 'View window' }));
    expect(await within(notes).findByText(/allow weave in System Settings, Privacy & Security, Screen & System Audio Recording/)).toBeInTheDocument();
    expect(within(notes).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    // Its id gone and no window alike: it closed, and another can be picked, or the Block closed.
    const gone = within(session).getByRole('group', { name: 'Block, Preview — Old window' });
    await user.click(within(gone).getByRole('button', { name: 'View window' }));
    expect(await within(gone).findByText('Window closed')).toBeInTheDocument();
    expect(within(gone).getByRole('button', { name: 'Pick another window' })).toBeInTheDocument();
    expect(within(gone).getByRole('button', { name: 'Disconnect screen' })).toBeInTheDocument();
  });

  it('picks another window in place of one that closed', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='screens' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    const gone = within(session).getByRole('group', { name: 'Block, Preview — Old window' });
    await user.click(await within(gone).findByRole('button', { name: 'Pick another window' }));
    const windows = await screen.findByRole('dialog', { name: 'Choose a window' });
    await user.type(within(windows).getByRole('combobox'), 'calc');
    expect(within(windows).getByRole('option')).toHaveTextContent('Calculator');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(session).getByRole('group', { name: 'Block, Calculator' })).toBeInTheDocument());
    expect(within(session).queryByRole('group', { name: 'Block, Preview — Old window' })).not.toBeInTheDocument();
  });

  it('is offered by New Block on a Host that shows its windows: on screen first, then hidden', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='screens' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    await user.click(within(session).getByRole('button', { name: 'Split Safari — weave — docs right' }));
    const menu = await newBlock();
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['New thread', 'New terminal', 'Virtual Desktop', 'Window…', 'Reopen thread', 'From this directory']);
    const trigger = within(menu).getByRole('menuitem', { name: 'Window…' });
    await user.hover(trigger);
    expect(screen.queryByRole('dialog', { name: 'Choose a window' })).toBeNull();
    await user.click(trigger);
    const windows = within(await screen.findByRole('dialog', { name: 'Choose a window' }));
    const options = await windows.findAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveTextContent('Safari');
    expect(options[1]).toHaveTextContent('Notes');
    expect(options[2]).toHaveTextContent(/Calculator.*Hidden/);
    await user.type(windows.getByRole('combobox'), 'shopping{Enter}');
    await waitFor(() => expect(within(session).getAllByRole('group', { name: 'Block, Notes — Shopping' })).toHaveLength(2));
  });

  it('isn’t offered on a Host that doesn’t show its windows', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='session' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    await user.click(within(session).getByRole('button', { name: 'Split Bring Alpha back right' }));
    expect(within(await newBlock()).queryByRole('menuitem', { name: 'Window…' })).not.toBeInTheDocument();
  });

  it('has the measurements behind a switch in its menu, off by default', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='screens' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    const safari = within(session).getByRole('group', { name: 'Block, Safari — weave — docs' });
    await user.click(within(safari).getByRole('button', { name: /actions|menu/i }));
    await user.click(await screen.findByRole('menuitem', { name: 'Show measurements' }));
    expect(localStorage.getItem('weave.screenStats')).toBe('1');
  });
});

describe('a window on a display of its own (WVE-236)', () => {
  const menuOf = async (user: ReturnType<typeof userEvent.setup>, block: HTMLElement) => {
    await user.click(within(block).getByRole('button', { name: /actions/i }));
    return screen.findByRole('menu');
  };

  it('is asked for from the Block’s menu, and the menu then offers to move it back', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='screens' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    const safari = within(session).getByRole('group', { name: 'Block, Safari — weave — docs' });
    await user.click(within(await menuOf(user, safari)).getByRole('menuitem', { name: 'Move to a display of its own' }));
    await waitFor(async () => expect(within(await menuOf(user, safari)).getByRole('menuitem', { name: "Move back to the Mac's screen" })).toBeInTheDocument());
    await user.keyboard('{Escape}');
  });

  it('isn’t offered on a Host that doesn’t give one', () => {
    const block = screenBlock({ id: 101, pid: 501, title: 'Docs', app: 'Safari' });
    const context = (canScreenDisplays: boolean) => ({
      controller: { model: { hosts: [{ id: 'mac', name: 'mac', status: 'connected', canScreens: true, ...(canScreenDisplays ? { canScreenDisplays } : {}) }] } },
      session: { hostId: 'mac' },
      onProps() {},
    }) as unknown as BlockContext;
    const titles = (can: boolean) => (screenBlockType.actions?.(block, context(can)) ?? []).map(({ title }) => title);
    expect(titles(false)).toEqual(['Show measurements']);
    expect(titles(true)).toEqual(['Move to a display of its own', 'Show measurements']);
  });

  it('is marked beside the Block’s name while the window is there, and says why when the Host kept it where it was', async () => {
    const user = userEvent.setup();
    render(<MockApp scenario='screens' />);
    const session = screen.getByRole('region', { name: 'Session weave' });
    await user.click(within(session).getByRole('tab', { name: 'Calculator' }));
    const calculator = await within(session).findByRole('group', { name: 'Block, Calculator' });
    expect(within(calculator).getByRole('button', { name: 'Calculator actions' })).toBeVisible();
    await user.click(within(calculator).getByRole('button', { name: 'View window' }));
    expect(await within(calculator).findByRole('img', { name: 'On a virtual display' })).toBeInTheDocument();
    expect(within(calculator).queryByText(/Kept on the Mac's screen/)).not.toBeInTheDocument();

    const terminal = within(session).getByRole('group', { name: 'Block, Terminal — zsh' });
    await user.click(within(terminal).getByRole('button', { name: 'View window' }));
    const note = await within(terminal).findByText(/weave may not move windows/);
    // Notices must be above the picture, outside its input surface and its intrinsic size.
    const overlay = note.closest('[data-screen-over]');
    expect(overlay).toHaveClass('absolute');
    expect(overlay?.closest('[data-slot=screen]')).toBeNull();
    expect(overlay?.parentElement?.querySelector('[data-slot=screen]')).toBeTruthy();
    expect(within(terminal).queryByRole('img', { name: /display of its own/ })).not.toBeInTheDocument();
    await user.click(within(note.closest('[role=status]') as HTMLElement).getByRole('button', { name: 'Dismiss' }));
    expect(within(terminal).queryByText(/weave may not move windows/)).not.toBeInTheDocument();
    const menu = await menuOf(user, terminal);
    expect(within(menu).getByRole('menuitem', { name: 'Keep the window in place' })).toBeVisible();
    expect(within(menu).queryByRole('menuitem', { name: "Move back to the Mac's screen" })).toBeNull();
  });
});

describe('the windows to pick from', () => {
  it('keeps the filter through an explicit refresh while a window returns to the Mac', async () => {
    const user = userEvent.setup();
    const choose = vi.fn();
    const safari = { id: 101, pid: 501, title: 'Calendar', app: 'Safari', width: 920, height: 512, scale: 2, onScreen: true };
    const load = vi.fn().mockResolvedValueOnce([{ ...safari, id: 102, title: 'Mail' }]).mockResolvedValueOnce([safari]);
    render(<WindowPicker host='mac' load={load} onPick={choose} onClose={vi.fn()}
      keep={{ hostId: 'mac', session: 'Work', saved: [] }} />);
    await screen.findByRole('option', { name: /Mail/ });
    const input = screen.getByRole('combobox');
    await user.type(input, 'Calendar{Enter}');
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(/back on the Mac/);
    const refresh = screen.getByRole('button', { name: 'Refresh windows' });
    expect(refresh).toHaveTextContent('Refresh');
    await user.click(refresh);
    await screen.findByRole('option', { name: /Calendar.*Keep here/ });
    expect(input).toHaveValue('Calendar');
    expect(load).toHaveBeenCalledTimes(2);
    expect(choose).not.toHaveBeenCalled();
    await user.click(input);
    await user.keyboard('{Enter}');
    expect(choose).toHaveBeenCalledExactlyOnceWith(safari);
  });

  it('offers local permission help and retries on demand without picking for the person', async () => {
    const user = userEvent.setup();
    const choose = vi.fn();
    const load = vi.fn()
      .mockRejectedValueOnce(new ScreenError('permission', 'Allow recording on the Mac.'))
      .mockResolvedValue([{ id: 31, app: 'Notes', pid: 5, title: 'Example', width: 860, height: 720, onScreen: true }]);
    render(<WindowPicker host='mac' load={load} onPick={choose} onClose={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Allow recording on the Mac.');
    expect(screen.getByText(/weave screens permissions/)).toBeInTheDocument();
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Refresh windows' }));
    expect(await screen.findByRole('option')).toHaveTextContent('Notes');
    expect(load).toHaveBeenCalledTimes(2);
    expect(choose).not.toHaveBeenCalled();
  });

  it('explains busy windows without letting a click or Return create a dead App Block', async () => {
    const user = userEvent.setup();
    const choose = vi.fn();
    const safari = { id: 101, pid: 501, title: 'Calendar', app: 'Safari', width: 920, height: 512, scale: 2, onScreen: true };
    const load = vi.fn().mockResolvedValueOnce([
      { ...safari, keepBlockedBy: 'virtualDesktop' },
      { ...safari, id: 102, title: 'Mail', keepBlockedBy: 'screen' },
      { ...safari, id: 103, title: 'Planner' },
    ]).mockResolvedValueOnce([safari]);
    render(<WindowPicker host='mac' load={load} onPick={choose} onClose={vi.fn()}
      keep={{ hostId: 'mac', session: 'Work', saved: [] }} />);
    expect(await screen.findByText(/Return it from the Virtual Desktop/)).toBeVisible();
    expect(screen.getByText(/Disconnect all Screen viewers/)).toBeVisible();
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option')).toHaveTextContent('Planner');
    const input = screen.getByRole('combobox');
    await user.type(input, 'Calendar{Enter}');
    expect(screen.queryByRole('option')).toBeNull();
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('No windows match that search.')).toBeNull();
    await user.click(screen.getByText('Calendar'));
    expect(choose).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Refresh windows' }));
    await screen.findByRole('option', { name: /Calendar.*Keep here/ });
    await user.click(input);
    await user.keyboard('{Enter}');
    expect(choose).toHaveBeenCalledExactlyOnceWith(safari);
  });

  it('still offers a managed window for Return and an ordinary capture for viewing', async () => {
    const user = userEvent.setup();
    const window = { id: 43, pid: 331, title: 'Calendar', app: 'Safari', width: 920, height: 512, scale: 2, onScreen: true };
    for (const returning of [true, false]) {
      const item = { ...window, keepBlockedBy: returning ? 'virtualDesktop' as const : 'screen' as const };
      const choose = vi.fn();
      const view = render(<WindowPicker host='mac' load={async () => [item]} onPick={choose} onClose={vi.fn()}
        managed={returning ? [43] : undefined} returning={returning} />);
      await user.click(await screen.findByRole('option', { name: returning ? /Calendar.*Return/ : /Calendar.*View/ }));
      expect(choose).toHaveBeenCalledExactlyOnceWith(item);
      view.unmount();
    }
  });

  it('only offers visible, unmanaged windows for a move', async () => {
    const load = vi.fn().mockResolvedValue([
      { id: 31, app: 'Notes', pid: 5, title: 'Other display', onScreen: false },
      { id: 32, app: 'Maps', pid: 6, title: 'Already here', onScreen: true },
    ]);
    render(<WindowPicker host='mac' load={load} managed={[32]} onPick={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/No other visible windows/)).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
