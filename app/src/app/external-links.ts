import { platform } from './platform';

const failures = new EventTarget();

/** The shell's error can contain a private authorization URL. Keep it out of logs and notices. */
export function onLinkFailure(listener: () => void) {
  failures.addEventListener('failed', listener);
  return () => failures.removeEventListener('failed', listener);
}

/** Called from a direct click or the Open action of a confirmation, never on render. */
export async function openExternal(value: string): Promise<boolean> {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw new Error('Unsupported link');
    await platform().openExternal(value);
    return true;
  } catch {
    failures.dispatchEvent(new Event('failed'));
    return false;
  }
}
