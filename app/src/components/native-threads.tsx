import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, BubbleChatIcon, RefreshIcon } from '@hugeicons/core-free-icons';
import { type NativeThreads, selection } from '@/host/native-threads';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Spinner } from './ui/spinner';

type Props = {
  client: NativeThreads;
  onPick(id: string): void;
  selected?: string;
  query?: string;
  visible?: Set<string>;
};

export function NativeList({ client, selected, query, onPick, visible }: Props) {
  const ids = useSyncExternalStore(client.subscribe, client.ids);
  const [error, fail] = useState<string>();
  const [busy, saving] = useState(false);
  const [revision, reload] = useState(0);
  const names = useSyncExternalStore(client.subscribe, client.titles);
  const key = useRef<string>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    fail(undefined);
    client.list().catch((e) => { if (current) fail(String(e)); });
    return () => { current = false; };
  }, [client, revision]);
  async function create() {
    if (busy) return;
    saving(true);
    fail(undefined);
    try {
      const id = await client.create(key.current ??= crypto.randomUUID());
      if (!mounted.current) return;
      key.current = null;
      onPick(id);
    } catch (e) {
      if (mounted.current) fail(String(e));
    } finally { if (mounted.current) saving(false); }
  }
  const matches = ids?.filter((id) => !query || (id + ' ' + (names.get(id) ?? '')).toLowerCase().includes(query.toLowerCase()));
  return (
    <section aria-label='Independent Threads' className='min-w-0 px-2 py-1'>
      <div className='flex items-center gap-1 pl-2'>
        <h2 className='mr-auto text-xs font-medium text-muted-foreground'>Threads</h2>
        <Button size='icon' variant='ghost' aria-label='Refresh Threads' title='Refresh Threads' onClick={() => reload(revision + 1)}>
          <HugeiconsIcon icon={RefreshIcon} />
        </Button>
        {client.managed && <Button size='sm' variant='ghost' busy={busy} disabled={!ids && !error} aria-label='New Thread' onClick={create}>
          <HugeiconsIcon icon={Add01Icon} /> New
        </Button>}
      </div>
      {error && <p role='alert' className='p-2 text-xs text-destructive'>{error}</p>}
      {!ids && !error && <Spinner className='m-2' />}
      <div className='max-h-72 overflow-y-auto'>
        {matches?.map((id) => (
          <button key={id} type='button' title={id} disabled={visible?.has(id)}
            aria-current={selected === selection(id) ? 'page' : undefined} onClick={() => onPick(id)}
            className='flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent disabled:opacity-50 aria-[current=page]:bg-sidebar-accent'>
            <HugeiconsIcon icon={BubbleChatIcon} className='size-4 shrink-0 text-muted-foreground' />
            <span className='min-w-0 flex-1 truncate'>{names.get(id) ?? 'Thread ' + id.slice(-7)}</span>
            {visible?.has(id) && <span className='text-xs text-muted-foreground'>In Session</span>}
          </button>
        ))}
      </div>
      {matches?.length === 0 && <p className='p-2 text-xs text-muted-foreground'>{query ? 'No matching Threads' : 'No Threads yet'}</p>}
    </section>
  );
}

export function NativePicker({ onClose, ...props }: Props & { onClose(): void }) {
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Open a Thread</DialogTitle>
        <DialogDescription>Opening a view leaves the Thread’s home unchanged.</DialogDescription>
      </DialogHeader>
      <NativeList {...props} />
    </DialogContent>
  </Dialog>;
}
