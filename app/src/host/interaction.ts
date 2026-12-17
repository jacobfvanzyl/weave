// Select once per view. Changing this preference must never drop a
// command, replay a prompt or swap out a pending approval under a user.
const preference = 'weave.ag-ui';

export function agUIEnabled(): boolean {
  const pilot = import.meta.env.VITE_WEAVE_AG_UI_PILOT === '1';
  try {
    const value = localStorage.getItem(preference);
    return value === null ? pilot : value === 'on';
  } catch { return pilot; }
}

export function saveInteraction(enabled: boolean): boolean {
  try {
    localStorage.setItem(preference, enabled ? 'on' : 'off');
    return true;
  } catch { return false; }
}
