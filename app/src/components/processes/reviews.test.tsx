import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DirectoryRequest } from '../../../../protocol/thread/v2';
import { NativeThreads, nativeDirectory } from '@/host/native-threads';
import { sampleReview } from '@/host/testing/process-fixture';
import { ComputeReviews } from './reviews';

function fixture() {
  const requests: DirectoryRequest[] = [];
  const state = { supported: true, stale: false, proposals: [sampleReview()] };
  const client = new NativeThreads(
    true,
    (id) => async (events) => ({
      send(text) {
        if (id !== nativeDirectory) throw Error('Unexpected attachment');
        const request = JSON.parse(text) as DirectoryRequest;
        requests.push(request);
        if (request.kind === 'features')
          return events.message(
            JSON.stringify({ kind: 'features', features: state.supported ? ['computeGrantsV1'] : [] }),
          );
        if (request.kind !== 'compute') throw Error('Unexpected request');
        const a = request.action;
        if (a.kind === 'approvals')
          return events.message(
            JSON.stringify({
              kind: 'compute',
              result: { kind: 'approvals', approvals: state.proposals, before: null },
            }),
          );
        if (a.kind !== 'decide') throw Error('Unexpected operation');
        const result = { kind: 'decision', id: a.id, allow: state.stale ? !a.allow : a.allow };
        if (!state.stale) state.proposals = [];
        events.message(JSON.stringify({ kind: 'compute', result }));
      },
      close() {},
    }),
    async () => [],
  );
  return { client, state, requests };
}

afterEach(() => {
  vi.useRealTimers();
});

it('reviews inert shell text and submits only the exact ID, reference and decision once', async () => {
  const { client, state, requests } = fixture();
  const plan = state.proposals[0];
  plan.command = 'printf "<img src=x>"\n# \u202Ewrong direction';
  const done = vi.fn();
  render(<ComputeReviews client={client} onDecision={done} />);
  fireEvent.click(await screen.findByRole('button', { name: /T3 · Weave/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Review external command' });
  expect(dialog.querySelector('img')).toBeNull();
  expect(dialog).toHaveTextContent('\\u{202e}');
  expect(dialog).toHaveTextContent('app');
  expect(dialog).toHaveTextContent('revision 42');
  expect(dialog).toHaveTextContent('fly-sprite');
  expect(dialog).toHaveTextContent('linux@1');
  expect(dialog).toHaveTextContent('300s');
  expect(dialog).toHaveTextContent('Shared monthly limit USD 5');
  expect(dialog).toHaveTextContent('Cold storage is extra');
  expect(dialog).toHaveTextContent('other Project directories');
  const button = screen.getByRole('button', { name: 'Approve once' });
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText('Command approved.');
  expect(done).toHaveBeenCalledOnce();
  expect(requests.filter((r) => r.kind === 'compute' && r.action.kind === 'decide')).toEqual([
    { kind: 'compute', action: { kind: 'decide', id: plan.id, approval: plan.approval, allow: true } },
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('explicitly authorizes input for the reviewed Terminal and warns about later commands', async () => {
  const { client, state, requests } = fixture();
  const plan = state.proposals[0];
  plan.command = '/bin/bash';
  plan.terminalControl = true;
  render(<ComputeReviews client={client} onDecision={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /T3 · Weave/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Open persistent Terminal' });
  expect(dialog).toHaveTextContent('without further review');
  expect(dialog).toHaveTextContent('first input');
  expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Allow interactive control' }));
  await screen.findByText('Command approved.');
  expect(requests).toContainEqual({
    kind: 'compute',
    action: { kind: 'decide', id: plan.id, approval: plan.approval, allow: true, allowControl: true },
  });
});

it('keeps the original request visible but disables a stale decision on refresh', async () => {
  const { client, state, requests } = fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => {
    render(<ComputeReviews client={client} onDecision={vi.fn()} />);
  });
  fireEvent.click(screen.getByRole('button', { name: /T3 · Weave/ }));
  state.proposals = [{ ...sampleReview(), approval: 'b'.repeat(64), command: 'other' }];
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByRole('dialog')).toHaveTextContent('bun run check');
  expect(screen.getByRole('button', { name: 'Approve once' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  expect(requests.some((r) => r.kind === 'compute' && r.action.kind === 'decide')).toBe(false);
});

it('does not confirm a mismatched receipt or put a prior pairing in charge', async () => {
  const { client, state } = fixture();
  const done = vi.fn();
  state.stale = true;
  const view = render(<ComputeReviews client={client} onDecision={done} />);
  fireEvent.click(await screen.findByRole('button', { name: /T3 · Weave/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Deny' }));
  await screen.findByText(/Decision unconfirmed/);
  expect(done).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: /T3 · Weave/ }));
  const other = fixture();
  other.state.supported = false;
  view.rerender(<ComputeReviews client={other.client} onDecision={done} />);
  await waitFor(() => expect(other.requests).toEqual([{ kind: 'features' }]));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('does not render incomplete reviews or touch an older directory', async () => {
  const { client, state, requests } = fixture();
  state.supported = false;
  expect(await client.computeReviews()).toBeNull();
  expect(requests).toEqual([{ kind: 'features' }]);
  client.reconnected();
  state.supported = true;
  state.proposals[0].approval = '';
  await expect(client.computeReviews()).rejects.toThrow('Invalid Compute approval list');
});
