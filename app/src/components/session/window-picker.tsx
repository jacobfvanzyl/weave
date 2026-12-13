import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AppWindowMacIcon, RefreshIcon, Search01Icon } from '@hugeicons/core-free-icons';
import { useWorkspace } from '@/app/workspace';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { ScreenPermissionHelp } from '@/components/session/screen-notice';
import { screenErrorKind, windowsInOrder } from '@/screen/screens';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useResultCursor } from '@/components/use-result-cursor';
import type { ScreenWindow, SessionBlock } from '@/host/protocol';
import { APP_BLOCK, screenOf } from '@/session/blocks';
import { type Destination, searchTerms } from '@/session/work-index';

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
export function WindowPicker({ host, load, keep, managed, returning = false, onApplications, onPick, onClose }: {
  host: string;
  load(): Promise<ScreenWindow[]>;
  /** Only an explicit selection in this picker can keep a window for a Session. */
  keep?: { hostId: string; session: string; saved: SessionBlock[]; replacing?: string };
  /** Present on a dedicated desktop. A choice there moves the window. */
  managed?: number[];
  /** Select one of the managed windows to put it back on the Mac. */
  returning?: boolean;
  /** Only for a live desktop whose Mac offered an app list. */
  onApplications?(): void;
  onPick(window: ScreenWindow, reconnect?: SessionBlock): void;
  onClose(): void;
}) {
  const workspace = useWorkspace();
  const input = useRef<HTMLInputElement>(null);
  const { listing, refresh } = useWindows(load);
  const [query, setQuery] = useState('');
  const terms = searchTerms(query);
  const windows = listing.kind === 'listed' ? listing.windows : [];
  const assignments = workspace.work.filter((item): item is Extract<Destination, { kind: 'App' }> =>
    item.kind === 'App' && item.hostId === keep?.hostId);
  const saved = keep?.saved.filter((block) => block.type === APP_BLOCK);
  const busy: ScreenWindow[] = [];
  const matches = windows.flatMap((window) => {
    if (returning ? !managed?.includes(window.id) : managed && (!window.onScreen || managed.includes(window.id))) return [];
    const owners = window.binding ? assignments.filter((item) =>
      item.binding === window.binding && item.window === window.id && item.pid === window.pid) : [];
    const owner = owners.length === 1 ? owners[0] : undefined;
    // A kept window is only a navigation result. Never offer it for a second
    // assignment, in-place sharing or a move to the Virtual Desktop.
    if (window.binding ? !owner : keep && !window.onScreen) return [];
    // After a restart the saved Block may still be here with no live assignment.
    // Offer a deliberate new choice in that slot. Duplicating it would make the
    // Host reject the claim as ambiguous. A title alone is never a match.
    const previous = !window.binding && saved?.find((block) => {
      const source = screenOf(block);
      return source?.window === window.id && source.pid === window.pid;
    });
    if (previous && keep?.replacing && keep.replacing !== previous.id) return [];
    const reconnect = previous || undefined;
    const text = `${window.app} ${window.title} ${owner?.detail ?? ''}`.toLocaleLowerCase();
    if (!terms.every((term) => text.includes(term))) return [];
    // Keep unavailable results searchable, but outside keyboard selection.
    // A window being viewed can still be viewed or returned to the Mac.
    if (keep && !owner && window.keepBlockedBy) {
      busy.push(window);
      return [];
    }
    return [{ id: `${window.pid}:${window.id}`, window, owner, reconnect }];
  });
  const cursor = useResultCursor(matches, ({ window, owner, reconnect }) => {
    if (owner) {
      onClose();
      workspace.open(owner);
    } else if (reconnect) onPick(window, reconnect);
    else if (!window.binding) onPick(window);
  });
  const empty = listing.kind === 'listed' && !matches.length && !busy.length;
  const recheck = keep && empty;
  const emptyMessage = () => {
    if (terms.length) return 'No windows match that search.';
    if (keep) return 'No windows available.';
    if (returning) return 'No managed windows are available. Refresh or return all windows.';
    if (managed && onApplications) return 'No other visible windows. Open an app to bring its window here.';
    if (managed) return 'No other visible windows. Open a window on the Mac, then refresh.';
    return 'No windows available. Open a window on the Mac, then refresh.';
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className='flex max-h-[min(32rem,calc(var(--app-height)-2rem))] w-[min(29rem,calc(100%-1.25rem))] flex-col gap-3 overflow-hidden sm:max-w-lg' initialFocus={softKeyboard() ? false : input}>
        <DialogHeader className='pr-6'>
          <DialogTitle>{keep ? keep.replacing ? 'Replace app window' : 'Add an app window' : returning ? 'Return a window' : managed ? 'Bring a window here' : 'Choose a window'}</DialogTitle>
          <DialogDescription className='wrap-anywhere'>
            {keep
              ? `${keep.replacing ? 'Return the previous window and keep' : 'Keep'} one window in ${keep.session} until you release it. It moves to its own display on ${host}. macOS may rearrange windows.`
              : returning
              ? `Return one window to its original position on ${host}. The others stay on the Virtual Desktop.`
              : managed ? `Move a visible window from ${host} to this Virtual Desktop. Other viewers of this desktop will see it too.`
              : `View one window on ${host}. Its position stays the same.`}
          </DialogDescription>
        </DialogHeader>
        <div className='flex shrink-0 items-center gap-2'>
          <div className='relative min-w-0 flex-1'>
            <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className='pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground' />
            <Input ref={input} aria-label='Filter windows' className='h-10 rounded-lg pl-8 text-base md:text-sm pointer-coarse:h-11' value={query} autoComplete='off' autoCapitalize='off' placeholder={keep ? 'App, title or Session' : 'App or window title'}
              {...cursor.input} onChange={(event) => { cursor.reset(); setQuery(event.target.value); }} />
          </div>
          <Button size={recheck ? 'lg' : 'icon-lg'} variant={recheck ? 'outline' : 'ghost'} aria-label='Refresh windows' title='Refresh windows'
            className='pointer-coarse:h-11 pointer-coarse:min-w-11' disabled={listing.kind === 'listing'}
            onClick={() => { cursor.reset(); refresh(); if (!softKeyboard()) input.current?.focus(); }}>
            <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.8} />
            {recheck && 'Refresh'}
          </Button>
        </div>
        <div className='@container/windows min-h-0 overflow-y-auto overscroll-contain'>
          {listing.kind === 'listing' && <p role='status' className='flex justify-center gap-2 py-4 text-sm text-muted-foreground'><Spinner aria-hidden />Finding windows…</p>}
          {listing.kind === 'failed' && (
            <div className='wrap-anywhere py-2 text-sm text-muted-foreground'>
              <p role='alert'>{listing.message}</p>
              {listing.permission && <ScreenPermissionHelp />}
            </div>
          )}
          {empty && (
            <p role='status' className='px-2 py-5 text-center text-sm text-muted-foreground'>
              {emptyMessage()}
              {recheck && <span className='mt-1 block text-xs'>If you just returned a window, refresh when it’s back on the Mac.</span>}
            </p>
          )}
          <ul hidden={!matches.length} role='listbox' aria-label='Windows on the Mac' id={cursor.listId}>
            {matches.map((item, index) => (
              <li key={item.id} {...cursor.option(item, index)} className='flex cursor-default items-center gap-x-3 gap-y-0.5 rounded-xl px-2.5 py-2.5 aria-selected:bg-muted @max-[23rem]/windows:flex-wrap'>
                <HugeiconsIcon icon={AppWindowMacIcon} className='size-5 shrink-0 text-muted-foreground' strokeWidth={1.7} />
                <div className='min-w-0 flex-1'>
                  <div className='truncate text-sm font-medium'>{item.window.title || item.window.app}</div>
                  <div className='truncate text-xs text-muted-foreground'>
                    {item.window.app} · {item.owner ? item.owner.detail : `${item.window.width} × ${item.window.height}${item.window.onScreen ? '' : ' · Hidden'}`}
                  </div>
                </div>
                <span className={item.owner ? 'max-w-[44%] truncate text-xs font-medium text-primary @max-[23rem]/windows:ml-8 @max-[23rem]/windows:max-w-[calc(100%-2rem)] @max-[23rem]/windows:basis-full' : 'shrink-0 text-xs text-muted-foreground'} title={item.owner?.detail}>
                  {item.owner ? `Go to ${item.owner.owner}` : item.reconnect ? 'Reconnect' : keep ? 'Keep here' : returning ? 'Return' : managed ? 'Move' : 'View'}
                </span>
              </li>
            ))}
          </ul>
          {busy.length > 0 && (
            <section aria-label='Windows in use' className='mt-1 border-t pt-1'>
              <h3 className='px-2.5 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground'>In use</h3>
              {busy.map((window) => (
                <div key={window.id} className='flex items-center gap-3 px-2.5 py-2'>
                  <HugeiconsIcon icon={AppWindowMacIcon} className='size-5 shrink-0 text-muted-foreground' strokeWidth={1.7} />
                  <div className='min-w-0'>
                    <div className='flex items-baseline gap-1.5'>
                      <span className='truncate text-sm font-medium'>{window.title || window.app}</span>
                      {window.title && window.app !== window.title && <span className='truncate text-xs text-muted-foreground'>{window.app}</span>}
                    </div>
                    <p className='text-xs text-muted-foreground'>
                      {window.keepBlockedBy === 'virtualDesktop' ? 'Return it from the Virtual Desktop first.' : 'Disconnect all Screen viewers first.'}
                    </p>
                  </div>
                </div>
              ))}
            </section>
          )}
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
