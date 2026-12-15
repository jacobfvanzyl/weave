import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, AppController } from '@/app/app-controller';
import * as platforms from '@/app/platform';
import { localNotes } from '@/app/notes';
import { NoteLibrary } from './quick-note';
import { PairDispatcherForm, PairingScreen } from './pair-dispatcher';

const offer = { url: 'wss://studio.example.ts.net:7342', code: '0123456789ABCDEFGHJKMNPQRS' };
const connect = `weave dispatcher connect ${offer.url} ${offer.code}`;
const controller = (): AppController => ({
  model: { hosts: [], threads: [], agents: {}, unread: new Set() },
  actions: { pairDispatcher: vi.fn() } as unknown as AppActions,
});

afterEach(() => {
  vi.restoreAllMocks();
  delete document.documentElement.dataset.deviceIdiom;
});

describe('PairingScreen', () => {
  it('offers capture on phone and keeps it out of pairing confirmations', () => {
    const app = controller();
    const ios = { ...platforms.platform(), kind: 'ios' as const, notes: localNotes };
    vi.spyOn(platforms, 'platform').mockReturnValue(ios);
    document.documentElement.dataset.deviceIdiom = 'phone';
    const { rerender } = render(<PairingScreen controller={app} />);
    expect(screen.queryByRole('button', { name: /New note/ })).toBeTruthy();
    document.documentElement.dataset.deviceIdiom = 'pad';
    rerender(<PairingScreen controller={app} offer={offer} />);
    expect(screen.queryByRole('button', { name: /New note/ })).toBeNull();
  });

  it('opens a local note on iPad without starting a pairing', async () => {
    const openCapture = vi.fn().mockResolvedValue(undefined);
    const app = controller();
    document.documentElement.dataset.deviceIdiom = 'pad';
    vi.spyOn(platforms, 'platform').mockReturnValue({ ...platforms.platform(), kind: 'ios', notes: { ...localNotes, pencil: openCapture } });
    render(<><PairingScreen controller={app} /><NoteLibrary unpaired /></>);
    await userEvent.click(screen.getByRole('button', { name: /New note/ }));
    expect(openCapture).toHaveBeenCalledOnce();
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
  });

  it.each(['URL', 'Code'])('previews a pasted CLI command in %s and waits for confirmation', async (field) => {
    const user = userEvent.setup();
    const app = controller();
    document.documentElement.dataset.deviceIdiom = 'phone';
    render(<PairingScreen controller={app} />);
    expect(screen.getByRole('img', { name: 'Weave' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled();
    await user.click(screen.getByLabelText(field));
    await user.paste(`  ${connect}\n`);
    expect(screen.getByLabelText('URL')).toHaveValue(offer.url);
    expect(screen.getByLabelText('Code')).toHaveValue(offer.code);
    expect(screen.getByLabelText('Code')).toHaveAccessibleDescription('One use · 5 minutes');
    expect(screen.getByText('studio.example.ts.net')).toBeInTheDocument();
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText('Device name'));
    await user.tab();
    expect(screen.getByRole('button', { name: 'Pair' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(app.actions.pairDispatcher).toHaveBeenCalledExactlyOnceWith({ ...offer, name: 'iPhone' });
  });

  it('drops the code and old preview if the offered destination changes', async () => {
    const user = userEvent.setup();
    const app = controller();
    render(<PairingScreen controller={app} offer={offer} />);
    const url = screen.getByLabelText('URL');
    await user.clear(url);
    await user.type(url, 'https://homelab.example.net');
    expect(screen.getByLabelText('Code')).toHaveValue('');
    expect(screen.queryByText('studio.example.ts.net')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled();
    await user.type(screen.getByLabelText('Code'), 'AB-CD');
    expect(screen.getByText('homelab.example.net')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(app.actions.pairDispatcher).toHaveBeenCalledExactlyOnceWith({
      url: 'https://homelab.example.net', code: 'AB-CD', name: 'Browser',
    });
  });

  it.each(['ftp://studio.example.net', 'wss://other@studio.example.net', `${connect} && echo more`])('rejects a malformed destination or command (%s)', async (value) => {
    const user = userEvent.setup();
    const app = controller();
    render(<PairingScreen controller={app} />);
    await user.click(screen.getByLabelText('URL'));
    await user.paste(value);
    await user.tab();
    expect(screen.getByLabelText('URL')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the Dispatcher address');
    expect(screen.getByLabelText('Code')).toHaveValue('');
    await user.keyboard('ABC{Enter}');
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
  });

  it('copies only the setup command and keeps it selectable if copying fails', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platforms.platform(), 'writeClipboard').mockRejectedValueOnce(new Error('Blocked')).mockResolvedValue();
    const app = controller();
    render(<PairingScreen controller={app} />);
    await user.tab();
    const copy = screen.getByRole('button', { name: 'Copy weave pair' });
    expect(copy).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('status')).toHaveTextContent('Select the command');
    await user.click(copy);
    expect(screen.getByRole('status')).toHaveTextContent('Command copied');
    expect(write.mock.calls).toEqual([['weave pair'], ['weave pair']]);
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
  });

  it('does not submit a partial command pasted in place of a code', async () => {
    const user = userEvent.setup();
    const app = controller();
    render(<PairingScreen controller={app} />);
    await user.type(screen.getByLabelText('URL'), offer.url);
    await user.tab();
    await user.paste(`weave dispatcher connect ${offer.url}`);
    expect(screen.getByLabelText('Code')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(app.actions.pairDispatcher).not.toHaveBeenCalled();
  });

  it('keeps the fields and offers a fresh code on failure without submitting twice', async () => {
    const user = userEvent.setup();
    const app = controller();
    let fail!: (error: Error) => void;
    const request = new Promise<void>((_, reject) => { fail = reject; });
    vi.mocked(app.actions.pairDispatcher).mockReturnValueOnce(request);
    const onPaired = vi.fn();
    const onBusy = vi.fn();
    render(<PairDispatcherForm controller={app} offer={offer} onPaired={onPaired} onBusy={onBusy} />);
    await user.click(screen.getByRole('button', { name: 'Pair' }));
    expect(screen.getByLabelText('Code')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pairing…' })).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(app.actions.pairDispatcher).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error('This code has expired.')));
    expect(screen.getByRole('alert')).toHaveTextContent('This code has expired.');
    expect(screen.getByRole('alert')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Copy weave pair' })).toBeInTheDocument();
    expect(screen.getByLabelText('URL')).toHaveValue(offer.url);
    expect(onPaired).not.toHaveBeenCalled();
    expect(onBusy.mock.calls).toEqual([[true], [false]]);
    await user.clear(screen.getByLabelText('Code'));
    await user.type(screen.getByLabelText('Code'), 'NEWCODE{Enter}');
    expect(onPaired).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('explains revocation and names an iPad correctly', () => {
    const app = controller();
    app.model.dispatcher = { id: 'd', name: 'studio', url: offer.url, status: 'revoked', error: 'This device was revoked.' };
    document.documentElement.dataset.deviceIdiom = 'pad';
    render(<PairingScreen controller={app} />);
    expect(screen.getByRole('heading', { name: 'Pair this device again' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This device was revoked.');
    expect(screen.getByLabelText('Device name')).toHaveValue('iPad');
    expect(screen.getByText(/Scan its QR code/)).toBeInTheDocument();
    expect(screen.queryByText(/replaces your pairing/)).not.toBeInTheDocument();
  });
});
