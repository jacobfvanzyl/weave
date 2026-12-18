// A page has one immutable pairing. Switching loads a new page so pending
// callbacks, relay channels, draft saves and revocations retain their target.
export type PairingProfile = 'primary' | 'trial';

const preference = 'weave.pairingProfile';

function selected(): PairingProfile {
  try {
    if (globalThis.localStorage?.getItem(preference) === 'trial') return 'trial';
  } catch {
    // A device without preferences can still open its usual pairing.
  }
  return 'primary';
}

export const pairingProfile = selected();
export const inTrial = pairingProfile === 'trial';

// Preserve every pre-trial key. Prefix the entire storage key to prevent
// collisions even when two Dispatchers give resources the same IDs.
export const pairingKey = (key: string) => inTrial ? `trial.${key}` : key;

export function switchPairing(storage: Storage = globalThis.localStorage, reload = () => window.location.reload()) {
  const next = inTrial ? 'primary' : 'trial';
  storage.setItem(preference, next);
  if (storage.getItem(preference) !== next) throw new Error('Unable to save pairing preference');
  try {
    reload();
  } catch (error) {
    storage.setItem(preference, pairingProfile);
    throw error;
  }
}
