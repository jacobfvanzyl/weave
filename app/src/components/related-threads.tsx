import { useState } from 'react';
import type { AppController, ThreadSummary } from '@/app/app-controller';
import { Button } from './ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';

export function hasRelated(thread: ThreadSummary, threads: ThreadSummary[]) {
  return !!thread.startedBy || !!thread.continuedIn || threads.some((other) =>
    other.startedBy?.key === thread.key || other.continuedIn?.key === thread.key);
}

/** Keep the key, not a cached listing or a guessed directory. A remote title can
 * arrive late and the Host can disappear while the person is reading this sheet. */
export function RelatedThreads({ controller, thread, open, close, phone }: {
  controller: AppController; thread: ThreadSummary; open(key: string): boolean | void;
  close(): void; phone: boolean;
}) {
  const { model, actions } = controller;
  const [failure, setFailure] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const links: { relation: string; key: string }[] = [];
  if (thread.startedBy) links.push({ relation: 'Started by', key: thread.startedBy.key });
  if (thread.continuedIn) links.push({ relation: 'Continues in', key: thread.continuedIn.key });
  const listed = new Map<string, ThreadSummary>();
  for (const other of model.threads) {
    listed.set(other.key, other);
    if (other.continuedIn?.key === thread.key) links.push({ relation: 'Continues from', key: other.key });
    if (other.startedBy?.key === thread.key) links.push({ relation: 'Started here', key: other.key });
  }
  const retry = async (hostId?: string) => {
    setFailure(undefined);
    setRefreshing(true);
    try {
      if (hostId) await actions.reconnectHost(hostId);
      else await actions.refresh?.();
    } catch (error) { setFailure(String(error)); }
    finally { setRefreshing(false); }
  };
  return (
    <Sheet open onOpenChange={(shown) => { if (!shown) close(); }}>
      <SheetContent side={phone ? 'bottom' : 'right'} className="gap-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
        <SheetHeader className="shrink-0 gap-1 border-b pr-12">
          <SheetTitle>Related threads</SheetTitle>
          <SheetDescription>Follow work across Hosts and Sessions.</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 overflow-auto px-3 py-2">
          {links.map(({ key, relation }) => {
            const dest = listed.get(key);
            const id = key.slice(0, key.indexOf('/'));
            const host = model.hosts.find((value) => value.id === id) ?? model.durableRoutes?.find((value) => value.id === id);
            const offline = host && host.status !== 'connected';
            const name = host?.name ?? 'another Host';
            return (
              <div key={relation + key} className="py-2">
                <p className="px-2 text-xs font-medium text-muted-foreground">{relation}</p>
                <Button variant="ghost" className="mt-1 h-auto min-h-11 w-full flex-col items-start gap-0.5 px-2 py-1.5 text-left"
                  disabled={!dest || !host || offline} onClick={() => {
                    if (open(key) === false) setFailure('This thread has no available Block. Refresh its Session and try again.');
                    else close();
                  }}>
                  <span className="w-full truncate">{dest ? dest.title || dest.agentName : 'Thread not listed on ' + name}</span>
                  <span className="w-full truncate text-xs font-normal text-muted-foreground">{offline ? name + ' is offline' : name}</span>
                </Button>
                {offline && <Button variant="outline" size="sm" disabled={refreshing} onClick={() => void retry(id)}>Reconnect</Button>}
              </div>
            );
          })}
          {links.length === 0 && <p className="p-2 text-sm text-muted-foreground">No related threads are listed.</p>}
          {failure && <p className="p-2 text-sm text-destructive" role="alert">{failure}</p>}
        </div>
        {actions.refresh && <div className="mt-auto shrink-0 border-t p-3">
          <Button variant="outline" disabled={refreshing} onClick={() => void retry()}>{refreshing ? 'Refreshing…' : 'Refresh'}</Button>
        </div>}
      </SheetContent>
    </Sheet>
  );
}
