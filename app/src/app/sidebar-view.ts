import { pairingKey } from '@/app/pairing-profile';
// What this device keeps of the sidebar (WVE-231): which view it shows,
// and which Projects' and Hosts' headings are collapsed. The device's own, in the web view's
// storage, as its width is (`sidebar-width.ts`).
import { useCallback, useState } from 'react';

const STORAGE_KEY = pairingKey('weave.sidebarView');

/** The two sidebar views, plus Home on a phone where it cannot sit beside them. */
export type SidebarViewName = 'sessions' | 'threads' | 'home';

export type SidebarView = {
  view: SidebarViewName;
  /** The headings collapsed, by `sectionGroup`, `projectGroup`, or `hostGroup`. Everything else is open. */
  collapsed: string[];
};

export type SidebarSection = 'bots' | 'projects' | 'hosts';

export const sectionGroup = (section: SidebarSection) => `section:${section}`;
export const projectGroup = (id: string) => `project:${id}`;
export const hostGroup = (id: string) => `host:${id}`;

const initial = (): SidebarView => ({ view: 'sessions', collapsed: [] });

export function loadSidebarView(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): SidebarView {
  try {
    const stored = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null') as Partial<SidebarView> | null;
    if (typeof stored !== 'object' || stored === null) return initial();
    return {
      view: stored.view === 'threads' || stored.view === 'home' ? stored.view : 'sessions',
      collapsed: Array.isArray(stored.collapsed) ? stored.collapsed.filter((group): group is string => typeof group === 'string') : [],
    };
  } catch {
    return initial();
  }
}

export function saveSidebarView(view: SidebarView, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(view));
  } catch {
    // Full or unavailable: it lasts until the app quits.
  }
}

/** `view` with the heading `group` collapsed if it was open, and open if it wasn't. */
export const toggleGroup = (view: SidebarView, group: string): SidebarView => ({
  ...view,
  collapsed: view.collapsed.includes(group) ? view.collapsed.filter((other) => other !== group) : [...view.collapsed, group],
});

/** The sidebar's view on this device, kept as it changes. */
export function useSidebarView() {
  const [view, setView] = useState(loadSidebarView);
  const change = useCallback((next: (current: SidebarView) => SidebarView) => {
    setView((current) => {
      const changed = next(current);
      saveSidebarView(changed);
      return changed;
    });
  }, []);
  return [view, change] as const;
}
