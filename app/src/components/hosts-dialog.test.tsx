import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, AppController, DispatcherSummary, HostSummary } from '@/app/app-controller';
import * as platforms from '@/app/platform';
import { HostsDialog } from './hosts-dialog';

const DISPATCHER: DispatcherSummary = { id: 'd', name: 'homelab', url: 'wss://homelab.example.ts.net:7342', status: 'connected' };

const controller = (hosts: HostSummary[], dispatcher: DispatcherSummary | undefined = DISPATCHER): AppController => ({
  model: { dispatcher, hosts, threads: [], agents: {}, unread: new Set() },
  actions: { forgetDispatcher: vi.fn(), reconnectDispatcher: vi.fn(), reconnectHost: vi.fn(), pairDispatcher: vi.fn() } as unknown as AppActions,
});

describe('HostsDialog', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('lists the Hosts the Dispatcher reaches, and why it can\'t reach one', () => {
    const app = controller([
      { id: 'h1', name: 'mac', status: 'connected' },
      { id: 'h2', name: 'studio', status: 'unreachable', error: "It hasn't connected to the Dispatcher since the Dispatcher started." },
    ]);
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    expect(screen.getByRole('region', { name: 'Dispatcher' })).toHaveTextContent('Dispatcher on homelab');
    expect(screen.getByRole('region', { name: 'Dispatcher' })).toHaveTextContent('Connected');
    const hosts = screen.getByRole('list', { name: 'Hosts' });
    expect(hosts).toHaveTextContent('mac');
    expect(hosts).toHaveTextContent('Unreachable');
    expect(hosts).toHaveTextContent("It hasn't connected to the Dispatcher since the Dispatcher started.");
    expect(screen.getByText('1 of 2 connected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy weave daemon status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect to studio' })).not.toBeInTheDocument();
    // Paired: pairing again is a step away, not in the way.
    expect(screen.queryByRole('form', { name: 'Pair with the Dispatcher' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair again' })).toBeInTheDocument();
  });

  it('checks only the requested Mac without listing windows or asking for access remotely', async () => {
    const user = userEvent.setup();
    const app = controller([
      { id: 'h1', name: 'mac', status: 'connected', canScreens: true, canScreenDesktop: true,
        screenIssue: 'Update the Dispatcher on homelab to view Mac windows and desktops.' },
      { id: 'h2', name: 'homelab', status: 'connected' },
    ]);
    app.actions.listScreens = vi.fn();
    app.actions.screenPermissions = vi.fn()
      .mockResolvedValueOnce({ screenRecording: true, accessibility: false })
      .mockResolvedValueOnce({ screenRecording: true, accessibility: true })
      .mockRejectedValueOnce(new Error('Update weave-screen'));
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    expect(app.actions.screenPermissions).not.toHaveBeenCalled();
    expect(screen.getByText(/Update the Dispatcher on homelab/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check access on homelab' })).toBeNull();
    const check = screen.getByRole('button', { name: 'Check access on mac' });
    await user.click(check);
    expect(app.actions.screenPermissions).toHaveBeenCalledWith('h1');
    expect(await screen.findByText('Needed to move and control')).toBeInTheDocument();
    expect(check).toHaveAccessibleName('Check again on mac');
    expect(screen.getByRole('button', { name: 'Copy weave screens permissions --request' })).toBeInTheDocument();
    await user.click(check);
    expect(screen.getAllByText('Allowed')).toHaveLength(2);
    expect(screen.queryByText('Needed to move and control')).toBeNull();
    await user.click(check);
    expect(await screen.findByRole('alert')).toHaveTextContent('Update weave-screen');
    expect(screen.queryByText('Allowed')).toBeNull();
    expect(app.actions.listScreens).not.toHaveBeenCalled();
  });

  it('can refresh an empty Host list and offers the join command', async () => {
    const user = userEvent.setup();
    const app = controller([]);
    app.actions.refresh = vi.fn();
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'Copy weave hosts add' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Refresh Hosts' }));
    expect(app.actions.refresh).toHaveBeenCalledOnce();
  });

  it('keeps a failed Host retry visible and lets the person try again', async () => {
    const user = userEvent.setup();
    const app = controller([{ id: 'h1', name: 'studio', status: 'disconnected' }]);
    vi.mocked(app.actions.reconnectHost).mockRejectedValueOnce(new Error('The Host is still offline.'));
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    const retry = screen.getByRole('button', { name: 'Reconnect to studio' });
    await user.click(retry);
    expect(screen.getByRole('alert')).toHaveTextContent('The Host is still offline.');
    await user.click(retry);
    expect(app.actions.reconnectHost).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says the Dispatcher can\'t be reached, and tries again when asked', async () => {
    const user = userEvent.setup();
    const app = controller([{ id: 'h1', name: 'mac', status: 'disconnected' }], {
      ...DISPATCHER, status: 'reconnecting', error: "Couldn't reach the Dispatcher: connection refused",
    });
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    expect(screen.getByText('Unreachable')).toBeInTheDocument();
    expect(screen.getByText(/connection refused/)).toBeInTheDocument();
    expect(screen.getByText('Last listed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy weave dispatcher status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect to mac' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reconnect to the Dispatcher' }));
    expect(app.actions.reconnectDispatcher).toHaveBeenCalled();
  });

  it('offers to pair again when the Dispatcher refused the device', async () => {
    const user = userEvent.setup();
    const app = controller([], { ...DISPATCHER, status: 'refused', error: "The Dispatcher refused this device (this device couldn't be authenticated). Pair it again." });
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    expect(screen.getByText('Refused')).toBeInTheDocument();
    const form = screen.getByRole('form', { name: 'Pair with the Dispatcher' });
    expect(form).toBeInTheDocument();
    await user.type(screen.getByLabelText('URL'), 'wss://homelab.example.ts.net:7342');
    await user.type(screen.getByLabelText('Code'), 'ABCD');
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    expect(app.actions.pairDispatcher).toHaveBeenCalledWith({ url: 'wss://homelab.example.ts.net:7342', code: 'ABCD', name: 'Browser' });
  });

  it("fills the URL and code from a pasted `weave pair` link", async () => {
    const user = userEvent.setup();
    const app = controller([], { ...DISPATCHER, status: 'refused' });
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    await user.click(screen.getByLabelText('URL'));
    await user.paste('weave://pair-dispatcher?url=wss%3A%2F%2Fhomelab.example.ts.net%3A7342&code=ABCDE12345');
    expect(screen.getByLabelText('URL')).toHaveValue('wss://homelab.example.ts.net:7342');
    expect(screen.getByLabelText('Code')).toHaveValue('ABCDE12345');
  });

  it('asks to confirm a pairing link, by its address', () => {
    const app = controller([{ id: 'h1', name: 'mac', status: 'connected' }]);
    render(<HostsDialog controller={app} open onOpenChange={() => {}} offer={{ url: 'wss://homelab.example.ts.net:7342', code: 'ABCD' }} />);
    expect(screen.getByText('homelab.example.ts.net')).toBeInTheDocument();
    expect(screen.getByLabelText('URL')).toHaveValue('wss://homelab.example.ts.net:7342');
    expect(screen.getByLabelText('Code')).toHaveValue('ABCD');
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
  });

  it('drops a canceled offer and warns before replacing or forgetting the shared Mac pairing', async () => {
    const user = userEvent.setup();
    const app = controller([]);
    vi.spyOn(platforms, 'platform').mockReturnValue({ ...platforms.platform(), kind: 'mac', localHost: true });
    render(<HostsDialog controller={app} open onOpenChange={() => {}} offer={{ url: 'wss://studio.example.net', code: 'ABCD' }} />);
    expect(screen.getByLabelText('Device name')).toHaveValue('Mac');
    expect(screen.getByText(/in Weave and the CLI on this Mac/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to connections' }));
    expect(screen.getByRole('heading', { name: 'Connections' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Pair again' }));
    expect(screen.getByLabelText('Code')).toHaveValue('');
    expect(screen.getByLabelText('URL')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Back to connections' }));
    await user.click(screen.getByRole('button', { name: 'Forget the Dispatcher' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('key shared by Weave and the CLI on this Mac');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(app.actions.forgetDispatcher).not.toHaveBeenCalled();
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
  });

  it('forgets the Dispatcher, once confirmed', async () => {
    const user = userEvent.setup();
    const app = controller([{ id: 'h1', name: 'mac', status: 'connected' }]);
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Forget the Dispatcher' }));
    await user.click(await screen.findByRole('button', { name: 'Forget Dispatcher' }));
    expect(app.actions.forgetDispatcher).toHaveBeenCalled();
  });

  it('offers to reconnect to a Host that speaks another protocol, once one of them is updated', async () => {
    const user = userEvent.setup();
    const app = controller([{
      id: 'h', name: 'mac', status: 'incompatible',
      error: 'This Host needs a newer version of the app: it speaks protocol versions 3 to 4; this app speaks version 2.',
    }]);
    render(<HostsDialog controller={app} open onOpenChange={() => {}} />);
    expect(screen.getByText('Incompatible')).toBeInTheDocument();
    expect(screen.getByText(/speaks protocol versions 3 to 4/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reconnect to mac' }));
    expect(app.actions.reconnectHost).toHaveBeenCalledWith('h');
  });
});
