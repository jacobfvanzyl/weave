import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { DirectoryRequest } from '../../../protocol/thread/v2';
import { NativeThreads, nativeDirectory } from '@/host/native-threads';
import { ClientLinks } from './linked-clients';

const request = {
  kind: 'linkRequest',
  name: '<b>App</b>',
  request: 'mc-' + 'z'.repeat(22),
  callback: 'http://127.0.0.1:4123',
  expiresAt: Date.now() + 600000,
};
const id = 'cg-' + 'y'.repeat(22);
const origin = {
  id,
  name: 'Original',
  projectName: 'One Project',
  state: 'active',
  active: 1,
  policy: { automatic: false, permissions: ['run'], expiresAt: Date.now() + 60000, computers: ['Desk'] },
};

function fixture() {
  const actions: unknown[] = [];
  const state = { supported: true, callback: request.callback, stale: false, clients: [origin] };
  const native = new NativeThreads(
    true,
    (target) => async (events) => ({
      send(text) {
        if (target !== nativeDirectory) throw Error('Unexpected attachment');
        const r = JSON.parse(text) as DirectoryRequest;
        if (r.kind === 'features')
          return events.message(
            JSON.stringify({
              kind: 'features',
              features: state.supported ? ['processListV1', 'personalLinksV1'] : [],
            }),
          );
        if (r.kind !== 'compute') throw Error('Unexpected request');
        const a = r.action;
        actions.push(a);
        const reply = (result: unknown) => events.message(JSON.stringify({ kind: 'compute', result }));
        if (a.kind === 'grants') return reply({ kind: 'grants', grants: state.clients, before: null });
        if (a.kind === 'lookup') return reply({ ...request, callback: state.callback });
        if (a.kind === 'link') {
          const grant = {
            ...origin,
            id: 'cg-' + 'k'.repeat(22),
            name: a.name,
            personal: true,
            signInUntil: request.expiresAt,
          };
          state.clients = [grant, ...state.clients];
          return reply({ kind: 'grant', grant });
        }
        if (a.kind === 'revoke') {
          if (!state.stale) state.clients = state.clients.filter((item) => item.id !== a.id);
          return reply({
            kind: 'grant',
            grant: { ...origin, state: 'revoked', id: state.stale ? 'cg-' + 'j'.repeat(22) : a.id },
          });
        }
        throw Error('Unexpected action');
      },
      close() {},
    }),
    async () => [],
  );
  return { native, actions, state };
}

async function open() {
  const result = fixture();
  render(<ClientLinks client={result.native.links} />);
  fireEvent.click(screen.getByRole('button', { name: 'Linked clients' }));
  await screen.findByText(/Review each command/);
  return result;
}

async function lookup() {
  const submit = screen.getByRole('button', { name: 'Review link' });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Sign-in code'), { target: { value: 'abe12-45678' } });
  fireEvent.click(submit);
}

it('requires independent personal consent, binds the reviewed request and leaves existing clients scoped', async () => {
  const { actions, state } = await open();
  await lookup();
  await screen.findByText('Trust this client?');
  expect(screen.getByText(request.name).querySelector('b')).toBeNull();
  expect(screen.getByText(request.callback)).toBeVisible();
  expect(screen.getByText(/OS account/)).toBeVisible();
  expect(screen.getByText(/all current and future Projects/)).toBeVisible();
  expect(actions).toEqual([{ kind: 'grants' }, { kind: 'lookup', code: 'abe12-45678' }]);
  fireEvent.change(screen.getByLabelText('Name in Weave'), { target: { value: 'My T3' } });
  fireEvent.click(screen.getByRole('button', { name: 'Trust and link' }));
  await screen.findByText(/Return to your browser/);
  await screen.findByText(/Waiting for sign-in/);
  expect(screen.getByText(/One Project/)).toBeVisible();
  expect(actions).toEqual([
    { kind: 'grants' },
    { kind: 'lookup', code: 'abe12-45678' },
    { kind: 'link', request: request.request, name: 'My T3' },
    { kind: 'grants' },
  ]);
  Reflect.deleteProperty(state.clients[0], 'signInUntil');
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Linked My T3.');
  expect(screen.getByText(/All Projects and Computers/)).toBeVisible();
  expect(screen.queryByText(/Return to your browser/)).toBeNull();
  expect(actions.slice(4)).toEqual([{ kind: 'grants' }]);
});

it('never confirms a switched client, callback or revocation receipt', async () => {
  const { native, state, actions } = await open();
  state.callback = 'https://other.invalid';
  await lookup();
  expect(await screen.findByRole('alert')).toHaveTextContent('Check the code');
  expect(screen.queryByText('Trust and link')).toBeNull();
  state.stale = true;
  fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
  expect(screen.getByText(id)).toBeVisible();
  expect(actions).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t confirm'));
  expect(actions[2]).toEqual({ kind: 'revoke', id });
  expect(await native.links.list()).toMatchObject({ clients: [{ id }] });
});

it('can unlink without renewing access or touching another client', async () => {
  const { actions } = await open();
  fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink' }));
  await screen.findByText('Unlinked Original.');
  await screen.findByText('No linked clients yet.');
  expect(actions).toEqual([{ kind: 'grants' }, { kind: 'revoke', id }, { kind: 'grants' }]);
});

it('keeps old Dispatchers out of the link flow', async () => {
  const { native, state, actions } = fixture();
  state.supported = false;
  await expect(native.links.list()).rejects.toThrow('does not support');
  expect(actions).toEqual([]);
});
