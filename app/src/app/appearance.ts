/** The device's reading and appearance choices, shared between the shell and live dialogs. */
export const themes = ['system', 'light', 'dark', 'mocha'] as const;
export type Theme = (typeof themes)[number];
export type Appearance = { theme: Theme; largeText: boolean; compact: boolean; wide: boolean };
const defaults: Appearance = { theme: 'dark', largeText: false, compact: false, wide: false };
const key = 'weave.appearance';

export function appearance(): Appearance {
  try {
    const saved: Partial<Appearance> = JSON.parse(localStorage.getItem(key) ?? '{}');
    return {
      theme: saved.theme && themes.includes(saved.theme) ? saved.theme : defaults.theme,
      largeText: saved.largeText === true,
      compact: saved.compact === true,
      wide: saved.wide === true,
    };
  } catch {
    return defaults;
  }
}

export function applyAppearance(value: Appearance, light = window.matchMedia?.('(prefers-color-scheme: light)').matches ?? false) {
  const theme = value.theme === 'system' ? (light ? 'light' : 'dark') : value.theme;
  const root = document.documentElement;
  root.classList.toggle('dark', theme !== 'light');
  root.dataset.theme = theme;
  root.toggleAttribute('data-large-text', value.largeText);
  root.toggleAttribute('data-compact', value.compact);
  root.toggleAttribute('data-wide', value.wide);
  const color = getComputedStyle(root).getPropertyValue('--zed-rail-background').trim();
  if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
}

export function saveAppearance(value: Appearance) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Still apply the choice if the web view has no persistent storage.
  }
  applyAppearance(value);
}

export function startAppearance() {
  const scheme = window.matchMedia?.('(prefers-color-scheme: light)');
  const update = () => applyAppearance(appearance(), scheme?.matches);
  update();
  scheme?.addEventListener('change', update);
  return () => scheme?.removeEventListener('change', update);
}
