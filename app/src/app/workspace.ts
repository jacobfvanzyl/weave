import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { type AppModel, type SessionSummary, threadKey } from './app-controller';
import { useCommand } from './commands';
import { type AppWindowViews, useAppWindowViews } from './app-window-views';
import { type WaitingRow, waitingRows } from '@/session/inbox';
import { type Destination, indexWork, nextWaiting, noteWork } from '@/session/work-index';
import { useDirectoryWork } from './use-directory-work';
import { useNoteIndex } from '@/components/quick-note';
import { openExternal } from './external-links';
import { selection, type DecisionRef } from '@/host/native-threads';
import type { ProjectLink } from './project-links';
import { type Navigate, type WorkAction, workActions } from './work-actions';

type Workspace = {
  apps?: AppWindowViews;
  work: Destination[];
  waiting: WaitingRow[];
  expected?: { key: string; decision: DecisionRef };
  checked?(): void;
  refresh?(): void;
  failure?: string;
  loading?: boolean;
  openInbox?(id: string): void;
  pinned: Destination[];
  pins: ReadonlySet<string>;
  togglePin(id: string): void;
  openSearch(query: string): void;
  openNative?(id: string): void;
  open(item: Destination): void;
  actionsFor(item: Destination): WorkAction[];
  editLinks?(id: string): void;
};

export const WorkspaceContext = createContext<Workspace>({
  work: [], waiting: [], pinned: [], pins: new Set(), togglePin() {}, openSearch() {}, open() {}, actionsFor: () => [],
});
export const useWorkspace = () => useContext(WorkspaceContext);

const storageKey = (dispatcher: string) => `weave.pins.${dispatcher}`;
function loadPins(dispatcher?: string): string[] {
  if (!dispatcher) return [];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey(dispatcher)) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Pins stay on this device, including while the Host which owns a destination is away. */
export function useWorkspaceNavigation(model: AppModel, sessions: readonly SessionSummary[], selected: string | undefined, navigate: Navigate, links: ProjectLink[], openInbox?: (id: string) => void, searching = false): Workspace {
  const dispatcher = model.dispatcher?.status === 'revoked' ? undefined : model.dispatcher?.id;
  const notes = useNoteIndex();
  const local = useMemo(() => noteWork(notes?.titles), [notes?.titles]);
  const remote = useDirectoryWork(dispatcher ? model.native : undefined, model.dispatcher?.status === 'connected',
    searching ? 'search' : selected ? 'detail' : 'home');
  const [expected, setExpected] = useState<Workspace['expected']>();
  useEffect(() => { if (expected && selected !== expected.key) setExpected(undefined); }, [selected, expected]);
  const apps = useAppWindowViews(model);
  const [saved, setSaved] = useState<{ dispatcher?: string; ids: string[] }>();
  const pins = useMemo(() => new Set(saved && saved.dispatcher === dispatcher ? saved.ids : loadPins(dispatcher)), [saved, dispatcher]);
  const togglePin = (id: string) => {
    const ids = pins.has(id) ? [...pins].filter((key) => key !== id) : [id, ...pins];
    setSaved({ dispatcher, ids });
    if (dispatcher) {
      try {
        localStorage.setItem(storageKey(dispatcher), JSON.stringify(ids));
      } catch {
        // Pinning still works for this launch when storage isn't available.
      }
    }
  };

  const hostWork = useMemo(() => indexWork(model, sessions, links), [links, model.hosts, model.bots, model.projects, model.known, model.session?.key, model.session?.layout, model.session?.terminals, model.threads, model.unread, sessions]);
  const work = useMemo(() => dispatcher ? [...remote.items, ...hostWork, ...local] : local, [dispatcher, hostWork, remote.items, local]);
  const waiting = useMemo(() => dispatcher ? waitingRows(model, work) : [], [dispatcher, work, model.inbox, model.dispatcher?.status]);
  const pinned = useMemo(() => {
    const indexed = new Map(work.map((item) => [item.id, item]));
    return [...pins].flatMap((id) => indexed.get(id) ?? []);
  }, [work, pins]);
  const open = (item: Destination) => {
    switch (item.kind) {
      case 'App':
      case 'Screen':
      case 'Terminal': navigate.block(item.session, item.key); break;
      case 'Thread':
        if (item.native) {
          setExpected(item.decision ? { key: item.key, decision: item.decision } : undefined);
          navigate.select(item.key);
        } else navigate.reveal(item.key);
        break;
      case 'Process': navigate.select(item.key); break;
      case 'Note': notes?.open(item.key); break;
      case 'Bot':
        if (item.bot.thread && item.request) navigate.reveal(threadKey(item.bot.hostId, item.bot.thread));
        else navigate.select(item.key);
        break;
      case 'Session': navigate.select(item.key); break;
      case 'Tree': navigate.cloudProject?.(item.key); break;
      case 'Project':
        if(item.cloud) navigate.cloudProject?.(item.key);
        else if (item.state === 'away') navigate.connections();
        else navigate.start({ projectId: item.key });
        break;
      case 'Link': void openExternal(item.link.href); break;
      case 'Host': navigate.connections(); break;
    }
  };
  const last = useRef<string>(undefined);
  const available = waiting.filter((item) => item.kind !== 'Request' || !item.offline);
  useCommand('work.waiting', () => {
    if (!available.length) return;
    const previous = available.findIndex((row) => row.id === last.current);
    const next = model.inbox
      ? available[(previous + 1) % available.length]
      : nextWaiting(available.filter((row) => row.kind !== 'Request'), selected, model.selectedKey);
    if (!next) return;
    last.current = next.id;
    if (next.kind === 'Request') openInbox?.(next.id);
    else open(next);
  }, !!available.length);
  const actionsFor = (item: Destination) => workActions(item, model, sessions, navigate, pins.has(item.id), togglePin);
  return { apps, work, waiting, expected, checked: () => setExpected(undefined), refresh: remote.refresh,
    failure: remote.failure, loading: remote.loading, openNative: model.native ? id => navigate.select(selection(id)) : undefined,
    openInbox: (id) => { last.current = id; openInbox?.(id); }, pinned, pins, togglePin, open, openSearch: navigate.search, actionsFor, editLinks: dispatcher ? navigate.links : undefined };
}

/** Session history is per window. A Session which has since ended is skipped on the way back. */
export function useSessionHistory(selected: string | undefined, destinations: readonly string[], select: Navigate['select']) {
  const [history, setHistory] = useState(() => ({ items: [selected], at: 0 }));
  useEffect(() => {
    setHistory((previous) => {
      if (previous.items[previous.at] === selected) return previous;
      const items = [...previous.items.slice(0, previous.at + 1), selected].slice(-100);
      return { items, at: items.length - 1 };
    });
  }, [selected]);
  const adjacent = (by: number) => {
    for (let at = history.at + by; at >= 0 && at < history.items.length; at += by) {
      const id = history.items[at];
      if (id !== selected && (id === undefined || destinations.includes(id))) return at;
    }
  };
  const back = adjacent(-1);
  const forward = adjacent(1);
  const go = (at?: number) => {
    if (at === undefined) return;
    setHistory({ ...history, at });
    select(history.items[at]);
  };
  useCommand('history.back', () => go(back), back !== undefined);
  useCommand('history.forward', () => go(forward), forward !== undefined);
}
