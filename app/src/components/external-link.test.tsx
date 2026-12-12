import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openExternal } from '@/app/external-links';
import { createAcpShowcaseTranscript } from '@/chat/acp-showcase';
import { ChatPane, type ChatPaneActions } from '@/chat/chat-pane';
import { tauriCore } from '@/mac/routes';
import { MessageResponse } from './ai-elements/message';
import { LinkFailure } from './external-link';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function shell(device = 'ios') {
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('__WEAVE_DEVICE__', device);
  return vi.spyOn(tauriCore, 'invoke').mockResolvedValue(undefined);
}

describe('Links across devices', () => {
  it.each(['mac', 'ios'])('uses the explicit %s command once, after confirmation', async (device) => {
    const invoke = shell(device);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const user = userEvent.setup();
    const url = 'https://docs.example.org/guide?ref=agent#start';
    render(<MessageResponse>{`[Guide](${url})`}</MessageResponse>);
    const link = screen.getByRole('button', { name: 'Guide' });
    await user.click(link);
    expect(invoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: "Don't open" }));
    expect(invoke).not.toHaveBeenCalled();
    await user.click(link);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_external', { value: url });
    expect(open).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('rejects non-web schemes in a browser and in the shell', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(await openExternal('javascript:alert(1)')).toBe(false);
    expect(open).not.toHaveBeenCalled();
    const invoke = shell();
    expect(await openExternal('file:///local/example')).toBe(false);
    expect(await openExternal('weave://pair/token')).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not accept an authorization request on failure or expose the system error', async () => {
    const invoke = shell().mockRejectedValueOnce(new Error('private message'));
    const user = userEvent.setup();
    const respond = vi.fn();
    const actions: ChatPaneActions = {
      send: vi.fn(), removeQueued: vi.fn(), resumeQueue: vi.fn(), cancelTurn: vi.fn(),
      respondToPermission: vi.fn(), respondToElicitation: respond, setMode: vi.fn(), setConfigOption: vi.fn(),
    };
    render(<><LinkFailure /><ChatPane model={createAcpShowcaseTranscript()} actions={actions} /></>);
    const open = screen.getByRole('button', { name: 'Open in browser' });
    await user.click(open);
    const error = await screen.findByRole('alertdialog');
    expect(error).not.toHaveTextContent('private message');
    expect(respond).not.toHaveBeenCalled();
    await user.click(within(error).getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await user.click(open);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenCalledExactlyOnceWith('url-showcase', { action: 'accept' });
  });
});
