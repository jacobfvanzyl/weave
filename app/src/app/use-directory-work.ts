import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { NativeThreads } from '@/host/native-threads';
import type { ProcessSummary } from '@/host/work-pages';
import { directoryWork } from '@/session/work-index';

const none = () => undefined;
const idle = () => () => {};
const empty: ProcessSummary[] = [];
type Listings = { client: NativeThreads; processes?: ProcessSummary[]; failed?: boolean; processFailure?: boolean };

/** One foreground refresh per pairing, regardless of the number of visible
 * Blocks. Never open a conversation, subscribe to output, or send the query. */
export function useDirectoryWork(client: NativeThreads | undefined, online: boolean, surface: 'home' | 'search' | 'detail') {
  const ids = useSyncExternalStore(client?.subscribe ?? idle, client?.ids ?? none);
  const summaries = useSyncExternalStore(client?.subscribe ?? idle, client?.summaries ?? none);
  const titles = useSyncExternalStore(client?.subscribe ?? idle, client?.titles ?? none);
  const bots = useSyncExternalStore(client?.subscribe ?? idle, client?.bots ?? none);
  const projects = useSyncExternalStore(client?.subscribe ?? idle, client?.projects?.get ?? none);
  const [result, set] = useState<Listings>();
  const [revision, next] = useState(0);
  const refresh = useCallback(() => next(n => n + 1), []);
  useEffect(() => {
    if (!client || !online) return;
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout>;
    function update(changes: Partial<Listings>) {
      if (active && client) set(previous => ({
        ...(previous?.client === client ? previous : { client }), ...changes,
      }));
    }
    async function load() {
      clearTimeout(timer);
      if (reading || !active || !client || document.hidden) return;
      reading = true;
      await Promise.all([
        client.refreshThreads().then(() => update({ failed: false }), () => update({ failed: true })),
        client.processSummaries().then(processes => update({ processes, processFailure: false }),
          () => update({ processFailure: true })),
      ]);
      reading = false;
      if (active && client.managed && !document.hidden) timer = setTimeout(load, surface === 'detail' ? 60_000 : 15_000);
    }
    void load();
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', load);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', load);
    };
  }, [client, online, surface, revision]);

  const current = result?.client === client ? result : undefined;
  const threadsOK = online && !current?.failed;
  const processesOK = online && !current?.processFailure;
  const processes = current?.processes ?? empty;
  const items = useMemo(() => directoryWork(ids, summaries, titles, bots, processes, threadsOK, processesOK, projects),
    [ids, summaries, titles, bots, processes, threadsOK, processesOK, projects]);
  const failures = [
    current?.failed && 'Threads', current?.processFailure && 'Processes',
  ].filter(Boolean).join(' and ');
  return { items, refresh, failure: online && failures ? failures : undefined,
    loading: !!client && online && ((!ids && !current?.failed) || (!current?.processes && !current?.processFailure)) };
}
