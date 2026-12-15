import { useEffect, useRef, useState } from 'react';
import type { AppController } from '@/app/app-controller';
import type { DurableThread, ThreadPlacements } from '@/host/protocol';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';

/** The Dispatcher lists placements on demand. Browsing never wakes the agents. */
export function DurableThreads({ controller, visible, onPick, onClose }: {
  controller: AppController;
  visible: Set<string>;
  onPick(thread: DurableThread): void;
  onClose(): void;
}) {
  const { model, actions } = controller;
  const [placements, setPlacements] = useState<ThreadPlacements>();
  const [compute, choose] = useState('');
  const [name, rename] = useState('');
  const [error, fail] = useState<string>();
  const [saving, save] = useState(false);
  const [attempt, refresh] = useState(0);
  const request = useRef<{ name: string; computeHostId: string; key: string } | undefined>(undefined);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let current = true;
    fail(undefined);
    actions.listPlacements?.().then((result) => {
      if (!current) return;
      setPlacements(result);
      choose(result.destinations.length === 1 ? result.destinations[0].computeHostId : '');
    }, (cause: unknown) => { if (current) fail(String(cause)); });
    return () => { current = false; mounted.current = false; };
  }, [attempt]);

  const host = (id: string) => model.hosts.find((h) => h.id === id);
  const create = async () => {
    if (!actions.createDurable || !compute || !name.trim() || saving) return;
    fail(undefined);
    save(true);
    // Preserve the request key if creation reached the Dispatcher but its answer was lost.
    if (request.current?.name !== name.trim() || request.current.computeHostId !== compute) {
      request.current = { name: name.trim(), computeHostId: compute, key: crypto.randomUUID() };
    }
    try {
      const placed = await actions.createDurable(request.current);
      if (mounted.current) onPick(placed);
    } catch (cause) {
      if (mounted.current) fail(String(cause));
    } finally {
      if (mounted.current) save(false);
    }
  };
  const available = placements?.threads.filter((t) => !visible.has(t.authority.threadId)) ?? [];
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className='max-h-[85dvh] overflow-y-auto sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>Durable threads</DialogTitle>
          <DialogDescription>
            The Durable Object keeps the conversation. A Host runs its tools. Closing a Block leaves the thread running.
          </DialogDescription>
        </DialogHeader>
        {!placements && !error && <Spinner aria-label='Loading placements' />}
        {placements && (placements.destinations.length ? (
          <form className='grid gap-3' onSubmit={(event) => { event.preventDefault(); void create(); }}>
            <label className='grid gap-1.5 text-xs font-medium'>Thread name
              <Input className='pointer-coarse:min-h-11' value={name} disabled={saving} maxLength={128} placeholder='Build checks' onChange={(e) => rename(e.target.value)} />
            </label>
            <fieldset className='grid gap-1.5' disabled={saving}>
              <legend className='mb-1.5 text-xs font-medium'>Run tools on</legend>
              {placements.destinations.map(({ computeHostId, available }) => {
                const target = host(computeHostId);
                return (
                  <label key={computeHostId} className='flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm has-checked:border-primary has-checked:bg-accent'>
                    <input type='radio' name='compute' value={computeHostId} checked={compute === computeHostId} onChange={() => choose(computeHostId)} />
                    <span className='min-w-0 flex-1 truncate'>{target?.name ?? computeHostId}</span>
                    <span className='text-xs text-muted-foreground'>{target?.status !== 'connected' && 'Offline · '}{available} available</span>
                  </label>
                );
              })}
            </fieldset>
            <p className='text-xs text-muted-foreground'>Experimental · Scripted model, text only. Use test data. No files from this Session are shared.</p>
            <Button type='submit' className='pointer-coarse:min-h-11' busy={saving} disabled={!compute || !name.trim()}>Create durable thread</Button>
          </form>
        ) : <p className='text-sm text-muted-foreground'>No unused placements. Provision more on the Dispatcher to create a thread.</p>)}
        {error && <div role='alert' className='grid gap-2 text-sm text-destructive'>{error}
          <Button variant='outline' onClick={() => refresh(attempt + 1)}>Refresh placements</Button></div>}
        {available.length > 0 && <section className='grid gap-1 border-t pt-3'>
          <h3 className='text-xs font-medium text-muted-foreground'>Open existing</h3>
          {available.map((thread) => (
            <Button key={thread.authority.threadId} variant='ghost' disabled={saving} className='h-auto min-h-11 justify-between' onClick={() => onPick(thread)}>
              <span className='truncate'>{thread.name}</span>
              <span className='truncate text-xs text-muted-foreground'>Tools on {host(thread.computeHostId)?.name ?? thread.computeHostId}</span>
            </Button>
          ))}
        </section>}
      </DialogContent>
    </Dialog>
  );
}
