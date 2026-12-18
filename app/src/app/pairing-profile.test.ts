import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it('scopes hosts, drafts and choices even with identical Dispatcher and Thread IDs', async () => {
  const main = await import('./pairing-profile');
  const primary = await import('./last-choices');
  const before = await import('@/chat/composer-drafts');
  primary.saveLastChoices({ hostId: 'private' });
  before.writeComposerDraft('same', { revision: 1, text: 'unsent idea' });
  localStorage.setItem('weave.mac.hosts', JSON.stringify({ dispatcherId: 'same', hosts: [{ id: 'host', name: 'Mac' }] }));
  main.switchPairing(localStorage, () => {});
  expect(main.pairingProfile).toBe('primary');
  // Late saves from the old page cannot change the trial's state.
  primary.saveLastChoices({ agentId: 'main' });
  vi.resetModules();
  const trial = await import('./pairing-profile');
  const other = await import('./last-choices');
  const drafts = await import('@/chat/composer-drafts');
  const { macStorage, macRoutes, tauriCore } = await import('@/mac/routes');
  expect(trial.pairingProfile).toBe('trial');
  expect(macRoutes().local).toBeUndefined();
  expect(macRoutes().screenLayers).toBeUndefined();
  const record = { dispatcherId: 'same', deviceId: 'trial', name: 'Test', url: 'wss://trial.invalid' };
  vi.spyOn(tauriCore, 'invoke').mockResolvedValue(record);
  expect((await macStorage().load())?.hosts).toBeUndefined();
  expect(drafts.composerDrafts.size).toBe(0);
  expect(other.loadLastChoices()).toEqual({});
  other.saveLastChoices({ hostId: 'trial' });
  drafts.writeComposerDraft('same', { revision: 1, text: 'synthetic' });
  await macStorage().save(undefined);
  trial.switchPairing(localStorage, () => {});
  vi.resetModules();
  expect((await import('./last-choices')).loadLastChoices()).toEqual({ hostId: 'private', agentId: 'main' });
  expect((await import('@/chat/composer-drafts')).composerDrafts.get('same')?.text).toBe('unsent idea');
  expect(localStorage.getItem('weave.mac.hosts')).toContain('Mac');
});

it('keeps the chosen pairing when local storage or navigation fails', async () => {
  const { switchPairing } = await import('./pairing-profile');
  const reload = vi.fn();
  expect(() => switchPairing({ setItem() {}, getItem: () => null } as unknown as Storage, reload)).toThrow();
  expect(reload).not.toHaveBeenCalled();
  expect(() => switchPairing(localStorage, () => { throw Error('navigation blocked'); })).toThrow();
  vi.resetModules();
  expect((await import('./pairing-profile')).pairingProfile).toBe('primary');
});
