import { inTrial } from '@/app/pairing-profile';
// What the Mac's shell adds around the app (ADR 0032): its menu bar, built from the app's commands
// and their keys; notifications for threads that need the person or finished while the app isn't
// in front; and `weave://` links, which find work, open a thread or offer a pairing.
import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { isPermissionGranted, onAction, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import type { AppController } from '@/app/app-controller';
import { COMMAND_GROUPS, COMMANDS, type CommandSpec, isCommand, runShellCommand, useCommandKeys } from '@/app/commands';
import { inboxLink, requestOpenInbox, requestOpenThread } from '@/app/open-thread';
import { searchRequest, type SearchRequest } from '@/app/search-link';
import { pairingLink } from '@/host/storage';
import { ownThreads } from '@/session/sessions';
import { macNotices, type NoticeSource, threadLink } from './notices';
import { inShell, onMac } from './routes';
import { useAppZoom } from './zoom';

/** Brings the window to the front, as a click on a notification or a link should. */
const front = async () => {
  const window = getCurrentWindow();
  await window.show().catch(() => {});
  await window.unminimize().catch(() => {});
  await window.setFocus().catch(() => {});
};

/** A command's key as the menu bar takes it: `CmdOrCtrl+Shift+D`. */
export const accelerator = (keys: string) => keys.split('+').map((part) => part === 'Mod' ? 'CmdOrCtrl' : part).join('+');

/** The app's commands as the menu bar lists them: a menu for each group, in the table's order. */
export const menuGroups = (commands: readonly CommandSpec[] = COMMANDS) => COMMAND_GROUPS.map((title) => ({
  title,
  items: commands.filter(({ group }) => group === title).map(({ id, title: name, keys }) => ({
    id,
    title: name,
    ...(keys ? { accelerator: accelerator(keys) } : {}),
  })),
}));

/** The menu bar's commands: it lists the app's, and choosing one, or pressing its key, runs it in the page. */
export function useMacMenu() {
  useAppZoom();
  const [fallback, setFallback] = useState(false);
  useCommandKeys(fallback);
  useEffect(() => {
    if (!onMac()) return;
    void invoke('set_menu', { groups: menuGroups() }).catch(() => {
      console.warn('Unable to install Weave’s menu. Using keyboard shortcuts in the window.');
      setFallback(true);
    });
    const listening = listen<string>('menu', ({ payload }) => {
      if (isCommand(payload)) runShellCommand(payload);
    });
    return () => { void listening.then((unlisten) => unlisten()).catch(() => {}); };
  }, []);
}

/** Notifies of threads that need the person, or finished, while the window isn't in front; a click shows the thread. */
function useNotifications(controller: AppController) {
  const before = useRef<NoticeSource>(undefined);
  const allowed = useRef<Promise<boolean> | undefined>(undefined);
  const queued = useRef(new Set<string>());
  // Thread-level alerts are limited to Sessions and Bots. The inbox can also name an occurrence.
  const { threads: listed, known, bots, inbox, hosts } = controller.model;
  const threads = useMemo(() => ownThreads({ threads: listed, known, bots }), [listed, known, bots]);
  useEffect(() => {
    if (inTrial || !onMac()) return;
    const listening = onAction(({ actionId, notification }) => {
      const key = notification?.extra?.thread;
      const item = notification?.extra?.item;
      if (actionId !== 'tap') return;
      if (typeof item === 'string') requestOpenInbox(item);
      else if (typeof key === 'string') requestOpenThread(key);
      else return;
      void front();
    });
    return () => { void listening.then((listener) => listener.unregister()).catch(() => {}); };
  }, []);
  useEffect(() => {
    const source = { threads, hosts, inbox };
    const notices = macNotices(before.current, source, queued.current);
    before.current = source;
    if (inTrial || !onMac()) return;
    queued.current = new Set(notices.flatMap((notice) => notice.item ? [notice.item] : []));
    let cancelled = false;
    const deliver = async (notice: typeof notices[number]) => {
      if (!document.hasFocus()) {
        allowed.current ??= isPermissionGranted().then(async (yes) => yes || await requestPermission() === 'granted').catch(() => false);
        const granted = await allowed.current;
        if (cancelled) return;
        if (granted && !document.hasFocus() && Date.now() < (notice.expires ?? Infinity)) {
          sendNotification({ title: notice.title, body: notice.body, extra: notice.item ? { item: notice.item } : { thread: notice.key } });
        }
      }
      if (notice.item) queued.current.delete(notice.item);
    };
    const timers = notices.map((notice) => {
      const wait = (notice.due ?? 0) - Date.now();
      if (wait > 0) return setTimeout(() => void deliver(notice), wait);
      void deliver(notice);
    });
    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [threads, hosts, inbox]);
}

/** A search link only prefills the palette. Thread and pairing links have their own handlers. */
function useLinks() {
  const [search, setSearch] = useState<SearchRequest>();
  const [offer, setOffer] = useState<{ url: string; code: string }>();
  useEffect(() => {
    // The iPad and iPhone open the app with a link too (WVE-221).
    if (!inShell()) return;
    let live = true;
    let opened = false;
    const take = (urls: string[] | null) => {
      if (!live) return;
      for (const url of urls ?? []) {
        if (inTrial && !pairingLink(url)) continue;
        const request = searchRequest(url);
        if (request) {
          setSearch(request);
          void front();
          continue;
        }
        const item = inboxLink(url);
        if (item) {
          requestOpenInbox(item);
          void front();
          continue;
        }
        const key = threadLink(url);
        if (key) {
          requestOpenThread(key);
          void front();
          continue;
        }
        const pairing = pairingLink(url);
        if (pairing) {
          setOffer(pairing);
          void front();
        }
      }
    };
    // A slow startup read must not replace a newer link delivered to the running window.
    const listening = onOpenUrl((urls) => { opened = true; take(urls); });
    void getCurrent().then((urls) => { if (!opened) take(urls); }).catch(() => {});
    return () => {
      live = false;
      void listening.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);
  // The form owns an offer as soon as it has been shown. Don't keep its one-time code in
  // the shell after Pair, Forget or a later manual visit to Connections.
  return {
    searchRequest: search,
    onSearchHandled: () => setSearch((current) => current === search ? undefined : current),
    pairingOffer: offer,
    onOfferShown: () => setOffer((current) => current === offer ? undefined : current),
  };
}

/** The Mac's notifications and, on every device in the app's shell, the links that open it. */
export function useMacShell(controller: AppController) {
  useNotifications(controller);
  return useLinks();
}
