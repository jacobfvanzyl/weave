import { useEffect, useState } from 'react';
import type { Platform, QuickMenuStatus } from './platform';

const key = 'weave.quickMenu';

function saved() {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export type QuickMenuPreference = {
  enabled: boolean;
  setEnabled(value: boolean): void;
  failed: boolean;
};

/** Keep the optional status item current even with Settings closed. Avoid sending
 * updates as messages stream in, or while the person is typing. */
export function useQuickMenu(update: Platform['quickMenu'], status: QuickMenuStatus): QuickMenuPreference | undefined {
  const [enabled, set] = useState(saved);
  const [failed, setFailed] = useState(false);
  const paired = enabled && status.paired;
  const waiting = paired ? status.waiting : 0;
  const canStart = paired && status.canStart;
  const canWorktree = paired && status.canWorktree;
  useEffect(() => {
    if (!update) return;
    let current = true;
    void update(enabled ? { paired, waiting, canStart, canWorktree } : null).then(
      () => { if (current) setFailed(false); },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [update, enabled, paired, waiting, canStart, canWorktree]);

  if (!update) return;
  return {
    enabled, failed,
    setEnabled(value) {
      set(value);
      try {
        if (value) localStorage.setItem(key, 'true');
        else localStorage.removeItem(key);
      } catch {
        // Still apply the setting for this launch.
      }
    },
  };
}
