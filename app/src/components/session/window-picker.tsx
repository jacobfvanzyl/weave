import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AppWindowMacIcon, RefreshIcon, Search01Icon } from '@hugeicons/core-free-icons';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { ScreenPermissionHelp } from '@/components/session/screen-notice';
import { screenErrorKind, windowsInOrder } from '@/screen/screens';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useResultCursor } from '@/components/use-result-cursor';
import type { ScreenWindow } from '@/host/protocol';
import { searchTerms } from '@/session/work-index';

type Listing =
  | { kind: 'listing' }
  | { kind: 'listed'; windows: ScreenWindow[] }
  | { kind: 'failed'; message: string; permission: boolean };

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

/** List windows once when the picker opens, then only on refresh. */
function useWindows(list: () => Promise<ScreenWindow[]>) {
  const [listing, setListing] = useState<Listing>({ kind: 'listing' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    list().then(
      (windows) => { if (current) setListing({ kind: 'listed', windows: windowsInOrder(windows) }); },
      (error: unknown) => { if (current) setListing({ kind: 'failed', message: describe(error), permission: screenErrorKind(error) === 'permission' }); },
    );
    return () => { current = false; };
  }, [attempt]);
  return { listing, refresh() { setListing({ kind: 'listing' }); setAttempt((value) => value + 1); } };
}

/** An explicit picker. Do not list titles in the background or select a replacement automatically. */
export function WindowPicker({ host, load, managed, returning = false, onApplications, onPick, onClose }: {
  host: string;
  load(): Promise<ScreenWindow[]>;
  /** Present on a dedicated desktop. A choice there moves the window. */
  managed?: number[];
  /** Select one of the managed windows to put it back on the Mac. */
  returning?: boolean;
  /** Only for a live desktop whose Mac offered an app list. */
  onApplications?(): void;
  onPick(window: ScreenWindow): void;
  onClose(): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const { listing, refresh } = useWindows(load);
  const [query, setQuery] = useState('');
  const terms = searchTerms(query);
  const windows = listing.kind === 'listed' ? listing.windows : [];
  const matches = windows.filter((item) => {
    if (returning ? !managed?.includes(item.id) : managed && (!item.onScreen || managed.includes(item.id))) return false;
    const text = `${item.app} ${item.title}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  }).map((window) => ({ id: `${window.pid}:${window.id}`, window }));
  const cursor = useResultCursor(matches, ({ window }) => onPick(window));
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className='flex max-h-[min(32rem,calc(var(--app-height)-2rem))] w-[min(29rem,calc(100%-1.25rem))] flex-col gap-3 overflow-hidden sm:max-w-lg' initialFocus={softKeyboard() ? false : input}>
        <DialogHeader className='pr-6'>
          <DialogTitle>{returning ? 'Return a window' : managed ? 'Bring a window here' : 'Choose a window'}</DialogTitle>
          <DialogDescription className='wrap-anywhere'>
            {returning
              ? `Return one window to its original position on ${host}. The others stay on the Virtual Desktop.`
              : managed ? `Move a visible window from ${host} to this Virtual Desktop. Other viewers of this desktop will see it too.`
              : `View one window on ${host}. Its position stays the same.`}
          </DialogDescription>
        </DialogHeader>
        <div className='flex shrink-0 items-center gap-2'>
          <div className='relative min-w-0 flex-1'>
            <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className='pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground' />
            <Input ref={input} aria-label='Filter windows' className='h-10 rounded-lg pl-8 text-base md:text-sm pointer-coarse:h-11' value={query} autoComplete='off' autoCapitalize='off' placeholder='App or window title'
              {...cursor.input} onChange={(event) => { cursor.reset(); setQuery(event.target.value); }} />
          </div>
          <Button size='icon-lg' variant='ghost' aria-label='Refresh windows' title='Refresh windows' disabled={listing.kind === 'listing'}
            onClick={() => { cursor.reset(); refresh(); input.current?.focus(); }}>
            <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.8} />
          </Button>
        </div>
        <div className='min-h-0 overflow-y-auto overscroll-contain'>
          {listing.kind === 'listing' && <p role='status' className='flex justify-center gap-2 py-4 text-sm text-muted-foreground'><Spinner />Finding windows…</p>}
          {listing.kind === 'failed' && (
            <div className='wrap-anywhere py-2 text-sm text-muted-foreground'>
              <p role='alert'>{listing.message}</p>
              {listing.permission && <ScreenPermissionHelp />}
            </div>
          )}
          {listing.kind === 'listed' && !matches.length && (
            <p role='status' className='px-2 py-5 text-center text-sm text-muted-foreground'>
              {terms.length ? 'No windows match that search.' : returning ? 'No managed windows are available. Refresh or return all windows.' : managed ? onApplications ? 'No other visible windows. Open an app to bring its window here.' : 'No other visible windows. Open a window on the Mac, then refresh.' : 'No windows available. Open a window on the Mac, then refresh.'}
            </p>
          )}
          <ul hidden={!matches.length} role='listbox' aria-label='Windows on the Mac' id={cursor.listId}>
            {matches.map((item, index) => (
              <li key={item.id} {...cursor.option(item, index)} className='flex cursor-default items-center gap-3 rounded-xl px-2.5 py-2.5 aria-selected:bg-muted'>
                <HugeiconsIcon icon={AppWindowMacIcon} className='size-5 shrink-0 text-muted-foreground' strokeWidth={1.7} />
                <div className='min-w-0 flex-1'>
                  <div className='truncate text-sm font-medium'>{item.window.title || item.window.app}</div>
                  <div className='truncate text-xs text-muted-foreground'>{item.window.app} · {item.window.width} × {item.window.height}{!item.window.onScreen && ' · Hidden'}</div>
                </div>
                <span className='shrink-0 text-xs text-muted-foreground'>{returning ? 'Return' : managed ? 'Move' : 'View'}</span>
              </li>
            ))}
          </ul>
        </div>
        {onApplications && (
          <div className='flex shrink-0 items-center justify-between gap-3 border-t pt-3'>
            <span className='text-xs text-muted-foreground'>Need another app?</span>
            <Button variant='outline' className='pointer-coarse:min-h-11' onClick={onApplications}>Open an app…</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
