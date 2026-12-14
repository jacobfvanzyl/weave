import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ConnectionStatus } from '@/host/protocol';
import { ConnectionSettings } from './connection-settings';

const fixture: ConnectionStatus = {
  name: 'checks', source: { provider: 'github', repository: 'example/site', repositoryId: 42 },
  health: 'rateLimited', branch: 'main', label: 'review', backlog: 2, retries: 1, expired: 3,
  failed: 1, uncertain: 1, paused: 1, rules: 2, retryAt: 1700000000000,
};

it('shows grants and waiting work, then clears stale health when the Dispatcher goes offline', async () => {
  const load = vi.fn().mockResolvedValueOnce([fixture]).mockRejectedValueOnce(new Error('private error'));
  render(<ConnectionSettings load={load} />);
  await screen.findByText('Rate limited');
  for (const text of ['2 pending', '1 retry', '3 expired', '1 failed', '1 unconfirmed']) {
    expect(screen.getByText(text)).toBeInTheDocument();
  }
  expect(screen.getByText(/1 of 2 rules active.*Add label “review”/)).toBeInTheDocument();
  expect(screen.getByText(/Next attempt/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText(/Dispatcher is offline/);
  expect(screen.queryByText(/Rate limited|private error/)).not.toBeInTheDocument();
});

it('distinguishes an older Dispatcher from a new one with no connections', async () => {
  const view = render(<ConnectionSettings />);
  await screen.findByText(/updated Dispatcher/);
  view.rerender(<ConnectionSettings load={async () => []} />);
  await screen.findByText(/No external services/);
});
