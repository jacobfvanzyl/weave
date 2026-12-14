import { createContext, useContext, useEffect } from 'react';
import type { InboxItem } from '@/host/protocol';
import { requestKey } from '@/session/inbox';
import { platform } from './platform';

export type RequestTarget = {
  key: string;
  transcriptId: string;
  entryId: string;
  pendingId: string;
  reached?(): void;
};

export const InboxContext = createContext<{
  target?: RequestTarget;
  items?: InboxItem[];
  markSeen?(id: string): void;
}>({});
export const InboxThread = createContext<string | undefined>(undefined);

/** A transcript may be mounted in a background tab or hidden by another Block.
 * Count a visible part of the actual card, including the top of a tall form. */
export function useVisibleRequests(viewport: React.RefObject<HTMLDivElement | null>, rows: ReadonlyMap<string, unknown> | string | undefined, noticeId?: string) {
  const { items, markSeen } = useContext(InboxContext);
  const key = useContext(InboxThread);
  useEffect(() => {
    const view = viewport.current;
    if (!view || !markSeen || !window.IntersectionObserver) return;
    if (!noticeId && (!key || !(typeof rows === 'string' ? rows : rows?.size))) return;
    const waiting = noticeId ? new Map([[noticeId, noticeId]]) : new Map((items ?? [])
      .filter((item) => requestKey(item) === key && item.live && item.seenAt == null)
      .map((item) => [item.request.pendingId, item.id]));
    if (!waiting.size) return;
    const visible = new Set<Element>();
    const windowActive = platform().windowActive;
    let generation = 0;
    let blurred = false;
    const markVisible = () => {
      if (document.visibilityState !== 'visible') return;
      for (const card of visible) {
        const request = card.getAttribute('data-request-id');
        const id = request && waiting.get(request);
        if (!id || !view.contains(card) || card.closest('[inert], [aria-hidden="true"], [hidden], [data-closed]')) continue;
        const rect = card.getBoundingClientRect();
        const bounds = view.getBoundingClientRect();
        const top = Math.max(0, bounds.top, rect.top);
        const bottom = Math.min(window.innerHeight, bounds.bottom, rect.bottom);
        const left = Math.max(0, bounds.left, rect.left);
        const right = Math.min(window.innerWidth, bounds.right, rect.right);
        if (bottom - top < Math.min(rect.height, 32) || right <= left || bottom <= top) continue;
        const at = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        if (!at || !card.contains(at)) continue;
        waiting.delete(request);
        markSeen(id);
      }
    };
    const check = () => {
      const current = ++generation;
      if (blurred || !visible.size || !waiting.size || document.visibilityState !== 'visible') return;
      if (!windowActive) {
        if (document.hasFocus()) markVisible();
        return;
      }
      // Recheck geometry after the native reply. A blur, another visibility
      // check or an unmount invalidates it, even if the request is unchanged.
      void windowActive().then((active) => {
        if (active && current === generation) markVisible();
      }, () => {});
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      check();
    });
    for (const card of view.querySelectorAll('[data-request-id]')) observer.observe(card);
    const blur = () => { blurred = true; generation++; };
    const focus = () => { blurred = false; check(); };
    // A notification can open a dialog while the web view is resuming. The card
    // can already intersect before it can be hit, with no subsequent scroll.
    const dialog = view.closest('[role="dialog"]');
    const opened = (event: Event) => {
      if (dialog && event.target === dialog && !dialog.hasAttribute('data-closed')) focus();
    };
    dialog?.addEventListener('animationend', opened);
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    document.addEventListener('focusin', focus);
    view.addEventListener('scroll', check, { passive: true });
    return () => {
      generation++;
      observer.disconnect();
      dialog?.removeEventListener('animationend', opened);
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', focus);
      document.removeEventListener('focusin', focus);
      view.removeEventListener('scroll', check);
    };
  }, [key, items, markSeen, rows, viewport, noticeId]);
}
