import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowTurnBackwardIcon, Cancel01Icon, CommandIcon, MoreHorizontalIcon, Search01Icon } from '@hugeicons/core-free-icons';
import { type CommandId, type CommandSpec, findCommands, keysLabel, runCommand, useCommandsOn } from '@/app/commands';
import { platform } from '@/app/platform';
import { searchLink, searchPin } from '@/app/search-link';
import { primaryAction } from '@/app/work-actions';
import { useWorkspace } from '@/app/workspace';
import { useNoteIndex } from './quick-note';
import { WorkStatus } from './work-status';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { PaletteActions } from '@/components/palette-actions';
import { PaletteCommand } from '@/components/palette-command';
import { PaletteFilters } from '@/components/palette-filters';
import { usePaletteRows } from '@/components/use-palette-rows';
import { useResultCursor } from '@/components/use-result-cursor';
import { RequestLabel } from './inbox-row';
import type { WaitingRow } from '@/session/inbox';
import { WorkIcon } from '@/components/work-row';
import { filterWork, findWork, recentWork, searchTerms, parseSearch, type Destination, type WorkFilter } from '@/session/work-index';

type Result = { id: string; group: string } & ({ command: CommandSpec } | { item: WaitingRow });
const rows = (items: WaitingRow[], group: string): Result[] => items.map((item) => ({ item, group, id: item.id }));

/** Search here only touches the summaries this device already has. Full message search lives in a thread. */
export function CommandPalette({ open, onOpenChange, linkedQuery, localOnly = false }: {
  open: boolean;
  onOpenChange(open: boolean): void;
  linkedQuery?: string;
  localOnly?: boolean;
}) {
  const [query, setQuery] = useState(linkedQuery ?? '');
  const [feedback, setFeedback] = useState<{ link: string; message: string }>();
  const input = useRef<HTMLInputElement>(null);
  const [acting, setActing] = useState<string>();
  useLayoutEffect(() => { input.current?.focus(); }, [acting]);
  const { work, open: visit, openInbox, waiting, pinned, pins, togglePin, loading } = useWorkspace();
  const notes = useNoteIndex();
  const commands = useCommandsOn().filter(({ id }) => id !== 'palette.open');
  const onlyCommands = !localOnly && query.trimStart().startsWith('>');
  const { words, selected } = useMemo(() => localOnly ? { words: searchTerms(query), selected: [] } : onlyCommands
    ? { words: searchTerms(query.replace(/^\s*>/, '')), selected: [] }
    : parseSearch(query), [query, onlyCommands, localOnly]);
  // A search from outside the app must never preselect a command, even before the
  // first Host has connected. Typing a new query returns to normal search.
  const linked = linkedQuery !== undefined && query === linkedQuery;
  const matches = localOnly || linked || selected.length ? [] : findCommands(commands, words, onlyCommands);
  const grouped = !words.length || matches.every((command) => command.group === matches[0].group);
  const matching: Result[] = matches.map((command) => ({ id: command.id, command, group: grouped ? command.group : 'Commands' }));
  const places = useMemo(() => onlyCommands ? [] : localOnly || selected.length || words.length
    ? rows(findWork(selected.length ? filterWork(work, selected, pins) : work, words), 'Results') : [
      ...rows(waiting, 'Needs you'),
      ...rows(pinned.filter((item) => !item.request), 'Pinned'),
      ...rows(recentWork(work, pins).slice(0, 4), 'Recent'),
    ], [onlyCommands, selected, words, work, pins, waiting, pinned, localOnly]);
  const results = [...places, ...matching];
  const run = (result: Result) => {
    onOpenChange(false);
    // Opening a web link needs the current user gesture on WebKit.
    if ('item' in result && result.item.kind === 'Link') return visit(result.item);
    // Let the dialog restore focus before the command asks for the keyboard.
    setTimeout(() => {
      if ('command' in result) runCommand(result.command.id as CommandId);
      else if (result.item.kind === 'Request') openInbox?.(result.item.id);
      else visit(result.item);
    }, 0);
  };

  const start = commands.find(({ id }) => id === 'session.new') ?? commands.find(({ id }) => id === 'project.add');
  const cursor = useResultCursor(results, run);
  const list = usePaletteRows(results.length, places[0]?.group === 'Results' ? places.length : 0, cursor.index, query, !!acting);
  const active = !localOnly && cursor.active && 'item' in cursor.active && cursor.active.item.kind !== 'Request' ? cursor.active.item : undefined;
  const showActions = (item: Destination) => {
    cursor.select(item.id);
    setActing(item.id);
  };
  const noteSearch = localOnly || selected.includes('type:note');
  const link = noteSearch ? undefined : searchLink(query);
  const loadingResults = (noteSearch && notes && !notes.titles && !notes.failed) || (!noteSearch && !onlyCommands && loading);
  const pin = searchPin(query);
  const toggleSearch = () => {
    if (!pin || !link) return;
    togglePin(pin);
    setFeedback({ link, message: pins.has(pin) ? 'Search unpinned from Home' : 'Search pinned to Home' });
    requestAnimationFrame(() => input.current?.focus());
  };
  const copySearch = async () => {
    if (!link) return;
    requestAnimationFrame(() => input.current?.focus());
    try {
      await platform().writeClipboard(link);
      setFeedback({ link, message: 'Search link copied' });
    } catch {
      setFeedback({ link, message: 'Couldn’t copy the search link' });
    }
  };
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(undefined), 3000);
    return () => clearTimeout(timer);
  }, [feedback]);
  const apply = (filter?: WorkFilter) => {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    const keep = terms.filter((word) => {
      const match = selected.find((term) => term === word.toLowerCase());
      if (!match) return true;
      if (!filter || match === filter) return false;
      if (filter === 'is:pinned' || match === 'is:pinned') return true;
      return match.split(':')[0] !== filter.split(':')[0];
    });
    if (filter && !selected.includes(filter)) keep.unshift(filter);
    setQuery(keep.length ? `${keep.join(' ')} ` : '');
    cursor.reset();
    requestAnimationFrame(() => input.current?.focus());
  };

  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      if (!next && acting && details.reason === 'escape-key') {
        details.cancel();
        setActing(undefined);
      } else onOpenChange(next);
    }}>
      <DialogContent data-work-search='' className='flex w-[min(36rem,calc(100%-1.25rem))] translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-xl'
        showCloseButton={false} initialFocus={input}>
        <DialogHeader className='sr-only'>
          <DialogTitle>{localOnly ? 'Find a note' : 'Commands'}</DialogTitle>
          <DialogDescription>{localOnly ? 'Search note titles on this device.' :
            'Search by name, branch, path or note title. Start with > for commands only. Use arrows and Return to choose. Press Command or Control and Return for result actions.'}</DialogDescription>
        </DialogHeader>
        {acting ? (
          <PaletteActions input={input} item={work.find((item) => item.id === acting)}
            open={(item) => run({ id: item.id, group: 'Results', item })} back={() => setActing(undefined)} close={() => onOpenChange(false)} />
        ) : (
          <>
            <div className='flex shrink-0 items-center gap-2 border-b px-3.5 py-1.5'>
              <HugeiconsIcon icon={onlyCommands ? CommandIcon : Search01Icon} strokeWidth={1.8} className='size-[18px] shrink-0 text-muted-foreground' />
              <Input ref={input} aria-label={localOnly ? 'Search note titles' : 'Search work and commands'} placeholder={localOnly ? 'Search note titles' : 'Search Weave'} autoComplete='off' spellCheck={false} autoCapitalize='off' value={query}
                className='h-9 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 text-base shadow-none md:text-sm focus-visible:ring-0 dark:bg-transparent'
                {...cursor.input} onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    event.preventDefault();
                    if (active) showActions(active);
                  } else cursor.input.onKeyDown(event);
                }} onChange={(event) => { setQuery(event.target.value); cursor.reset(); }} />
              {!onlyCommands && !localOnly && <PaletteFilters selected={selected} apply={apply} copy={link ? copySearch : undefined}
                pin={pin && link ? { pinned: pins.has(pin), toggle: toggleSearch } : undefined} />}
              <Button size='icon-lg' variant='ghost' aria-label='Close search' onClick={() => onOpenChange(false)} className='text-muted-foreground'>
                <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.8} />
              </Button>
            </div>
            {feedback && feedback.link === link && (
              <p role='status' className='shrink-0 border-b px-3 py-1.5 text-xs text-muted-foreground'>{feedback.message}</p>
            )}
            <ul ref={list.ref} id={cursor.listId} hidden={!results.length} role='listbox' aria-label='Search results' className='min-h-0 overflow-y-auto overscroll-contain p-1.5'>
              {list.indexes.map((at, row) => {
                const result = results[at];
                const first = results[at - 1]?.group !== result.group;
                return (
                  <li key={result.id} role='presentation' style={list.gap(row)}>
                    {first && <div className='px-2.5 pt-2 pb-1.5 text-xs font-medium text-muted-foreground'>{result.group}</div>}
                    <div {...cursor.option(result, at)} style={list.optionStyle(at)}
                      aria-setsize={results.length} aria-posinset={at + 1}
                      onContextMenu={(event) => {
                        if (!localOnly && 'item' in result && result.item.kind !== 'Request') {
                          event.preventDefault();
                          showActions(result.item);
                        }
                      }}
                      className='group/option flex min-h-9 cursor-default items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm aria-selected:bg-muted pointer-coarse:min-h-11'>
                      {'command' in result ? (
                        <PaletteCommand command={result.command} grouped={grouped} aliases={onlyCommands} />
                      ) : result.item.kind === 'Request' ? (
                        <RequestLabel row={result.item} />
                      ) : (
                        <>
                          <WorkIcon item={result.item} />
                          <span className='min-w-0 flex-1'>
                            <span className='block truncate'>{result.item.title}</span>
                            <span className='block truncate text-xs text-muted-foreground'>
                              {result.item.request && <span className='text-warning'>{result.item.request} · </span>}{result.item.detail}
                            </span>
                          </span>
                          <span className='shrink-0 text-xs text-muted-foreground [@media(hover:hover)]:group-aria-selected/option:hidden'>{result.item.kind}</span>
                          {!localOnly && <span aria-hidden='true' title={`Actions for ${result.item.title}`}
                            className='-my-1 -mr-1 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-background/60 hover:text-foreground active:bg-background [@media(hover:hover)]:hidden [@media(hover:hover)]:group-aria-selected/option:flex'
                            onClick={(event) => { event.stopPropagation(); if (result.item.kind !== 'Request') showActions(result.item); }}>
                            <HugeiconsIcon icon={MoreHorizontalIcon} className='size-4' strokeWidth={2} />
                          </span>}
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {!onlyCommands && <WorkStatus notesOnly={noteSearch} />}
            {!results.length && !loadingResults && !(noteSearch && notes?.failed) && (
              <div className='min-h-0 overflow-auto px-3 py-7 text-center'>
                <p role='status' className='text-sm text-muted-foreground'>{noteSearch ? 'No matching notes on this device.' : onlyCommands ? 'No command matches.' : linked ? 'No matching work.' : 'No matching work or commands.'}</p>
                <div className='mt-3 flex flex-wrap items-center justify-center gap-2'>
                  <Button variant='outline' className='pointer-coarse:h-10' onClick={() => {
                    if (selected.length) apply();
                    else {
                      setQuery('');
                      cursor.reset();
                      input.current?.focus();
                    }
                  }}>{selected.length ? 'Clear filters' : 'Clear search'}</Button>
                  {start && !onlyCommands && !noteSearch && !linked && <Button className='pointer-coarse:h-10' onClick={() => run({ id: start.id, group: 'Commands', command: start })}>{start.title}</Button>}
                </div>
              </div>
            )}
            <div className='flex shrink-0 flex-wrap items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground'>
              {localOnly ? <span>Titles only · On this device</span> :
              <button type='button' className='-my-1 min-h-7 rounded-sm outline-ring hover:text-foreground focus-visible:outline-2 pointer-coarse:min-h-9'
                onClick={() => {
                  cursor.reset();
                  setQuery(onlyCommands ? query.replace(/^\s*>\s*/, '') : `> ${query}`);
                  input.current?.focus();
                }}>
                {onlyCommands ? 'Search everything' : <><kbd className='mr-1 rounded border px-1'>&gt;</kbd> Commands only</>}
              </button>}
              <span className='ml-auto hidden items-center gap-1.5 sm:flex' aria-live='polite'>{results.length} {results.length === 1 ? 'result' : 'results'}</span>
              {cursor.active && (
                <span className='hidden h-7 items-center gap-1 text-foreground sm:flex'>
                  {localOnly ? 'Open note' : active ? primaryAction(active) : 'command' in cursor.active ? 'Run command' : 'Open request'}
                  <HugeiconsIcon icon={ArrowTurnBackwardIcon} className='size-3.5 text-muted-foreground' strokeWidth={2} />
                </span>
              )}
              {active && (
                <Button size='sm' variant='ghost' className='ml-auto h-7 gap-1.5 px-2 text-xs text-foreground sm:ml-1 pointer-coarse:h-9'
                  onClick={() => showActions(active)}>
                  Actions <kbd className='hidden rounded border px-1 font-sans text-xs text-muted-foreground sm:block'>{keysLabel('Mod+Enter')}</kbd>
                </Button>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
