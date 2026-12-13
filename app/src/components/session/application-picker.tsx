import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AppWindowMacIcon, ArrowRight01Icon, RefreshIcon, Search01Icon } from '@hugeicons/core-free-icons';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useResultCursor } from '@/components/use-result-cursor';
import type { ScreenApplication } from '@/host/protocol';
import type { DesktopApplications } from '@/screen/applications';
import { searchTerms } from '@/session/work-index';

type Page =
  | { kind: 'loading' }
  | { kind: 'list'; items: ScreenApplication[] }
  | { kind: 'confirm'; item: ScreenApplication; items: ScreenApplication[] }
  | { kind: 'opening'; item: ScreenApplication }
  | { kind: 'error'; message: string };

const reason = (error: unknown) => error instanceof Error ? error.message : 'The Mac didn’t return a result.';

/** Reached only by choosing Open an app on a live desktop. An app is never launched by
 * highlighting it, refreshing the list, or pressing Return in the search field. */
export function ApplicationPicker({ host, applications, onWindows, onClose }: {
  host: string;
  applications: DesktopApplications;
  onWindows(): void;
  onClose(): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const opening = useRef(false);
  const [page, setPage] = useState<Page>({ kind: 'loading' });
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const terms = searchTerms(query);
  const matches = page.kind !== 'list' ? [] : page.items.filter((item) => {
    const text = `${item.name} ${item.bundleId}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const cursor = useResultCursor(matches, (item) => {
    if (page.kind === 'list') setPage({ kind: 'confirm', items: page.items, item });
  });
  useEffect(() => {
    mounted.current = true;
    let current = true;
    const expire = setTimeout(() => {
      if (current) setPage((prior) => prior.kind === 'list' || prior.kind === 'confirm'
        ? { kind: 'error', message: 'This list expired. Refresh to choose an app.' }
        : prior);
    }, 60_000);
    void applications.list().then(
      (items) => { if (current) setPage({ kind: 'list', items }); },
      (error) => { if (current) setPage({ kind: 'error', message: reason(error) }); },
    );
    return () => { current = false; mounted.current = false; clearTimeout(expire); };
  }, [applications, attempt]);

  const refresh = () => {
    cursor.reset();
    setPage({ kind: 'loading' });
    setAttempt((value) => value + 1);
  };
  const launch = async () => {
    if (page.kind !== 'confirm' || opening.current) return;
    opening.current = true;
    setPage({ kind: 'opening', item: page.item });
    try {
      await applications.open(page.item.id);
      if (mounted.current) onClose();
    } catch (error) {
      if (mounted.current) setPage({ kind: 'error', message: reason(error) });
    } finally {
      opening.current = false;
    }
  };
  const backToList = () => {
    if (page.kind !== 'confirm') return;
    setPage({ kind: 'list', items: page.items });
  };
  useEffect(() => {
    if (page.kind === 'confirm') back.current?.focus();
    else if (page.kind === 'list' && !softKeyboard()) input.current?.focus();
  }, [page.kind]);
  const selected = page.kind === 'confirm' || page.kind === 'opening' ? page.item : undefined;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className='flex max-h-[min(32rem,calc(var(--app-height)-2rem))] w-[min(29rem,calc(100%-1.25rem))] flex-col gap-3 overflow-hidden sm:max-w-lg'
        initialFocus={softKeyboard() ? false : input}>
        <DialogHeader className='pr-6 text-left'>
          <DialogTitle className='wrap-anywhere'>{selected ? `Open ${selected.name} on ${host}?` : 'Open an app'}</DialogTitle>
          <DialogDescription className='wrap-anywhere'>
            {selected
              ? 'A single new window will move to the Virtual Desktop. Other viewers can see it. The app stays open after you disconnect.'
              : `Choose an app installed on ${host}. For a running app, choose one of its windows instead.`}
          </DialogDescription>
        </DialogHeader>
        {selected && (
          <div className='min-h-0 overflow-y-auto'>
            <div className='flex items-center gap-3 rounded-xl border bg-muted/40 px-3 py-3'>
              <HugeiconsIcon icon={AppWindowMacIcon} strokeWidth={1.7} className='size-6 shrink-0 text-primary' />
              <div className='min-w-0 wrap-anywhere'>
                <p className='text-sm font-medium'>{selected.name}</p>
                <p className='text-xs text-muted-foreground'>{selected.bundleId}</p>
              </div>
            </div>
            <p className='mt-3 text-sm/relaxed text-muted-foreground'>The window may appear on the Mac first. If several open, choose the one to bring here.</p>
          </div>
        )}
        {(page.kind === 'list' || page.kind === 'loading') && (
          <>
            <div className='flex shrink-0 items-center gap-2'>
              <div className='relative min-w-0 flex-1'>
                <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className='pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground' />
                <Input ref={input} aria-label='Filter apps' className='h-10 rounded-lg pl-8 text-base md:text-sm pointer-coarse:h-11' value={query}
                  autoComplete='off' autoCapitalize='off' placeholder='App name or bundle ID' {...cursor.input}
                  onChange={(event) => { cursor.reset(); setQuery(event.target.value); }} />
              </div>
              <Button size='icon-lg' variant='ghost' aria-label='Refresh apps' title='Refresh apps' disabled={page.kind === 'loading'} onClick={refresh}>
                <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.8} />
              </Button>
            </div>
            <div className='min-h-0 overflow-y-auto overscroll-contain'>
              {page.kind === 'loading'
                ? <p role='status' className='flex justify-center gap-2 py-4 text-sm text-muted-foreground'><Spinner aria-hidden />Finding apps…</p>
                : !matches.length && <p role='status' className='px-2 py-5 text-center text-sm text-muted-foreground'>
                  {terms.length ? 'No apps match that search.' : 'No other apps are available. Try choosing a window.'}
                </p>}
              <ul hidden={!matches.length} role='listbox' aria-label='Apps on the Mac' id={cursor.listId}>
                {matches.map((item, index) => (
                  <li {...cursor.option(item, index)} key={item.id} className='flex cursor-default items-center gap-3 rounded-xl px-2.5 py-2.5 aria-selected:bg-muted'>
                    <HugeiconsIcon icon={AppWindowMacIcon} className='size-5 shrink-0 text-muted-foreground' strokeWidth={1.7} />
                    <div className='min-w-0 flex-1' title={item.bundleId}>
                      <div className='truncate text-sm font-medium'>{item.name}</div>
                      <div className='truncate text-xs text-muted-foreground'>{item.bundleId}</div>
                    </div>
                    <HugeiconsIcon icon={ArrowRight01Icon} className='size-4 shrink-0 text-muted-foreground' strokeWidth={1.8} />
                  </li>
                ))}
              </ul>
            </div>
          </>
        )}
        {page.kind === 'error' && <p role='alert' className='overflow-y-auto text-sm/relaxed wrap-anywhere text-destructive'>{page.message}</p>}
        <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 border-t pt-3 pointer-coarse:[&_button]:min-h-11'>
          {page.kind === 'opening'
            ? <p role='status' className='flex items-center gap-2 text-sm text-muted-foreground'><Spinner aria-hidden />Opening on the Mac…</p>
            : page.kind === 'confirm' ? (
              <>
                <Button ref={back} variant='ghost' onClick={backToList}>Back</Button>
                <Button onClick={() => void launch()}>Open app</Button>
              </>
            ) : (
              <>
                <Button variant='ghost' onClick={onWindows}>Choose a window</Button>
                {page.kind === 'error' && <Button variant='outline' onClick={refresh}>Refresh apps</Button>}
              </>
            )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
