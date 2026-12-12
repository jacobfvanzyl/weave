import { useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowTurnBackwardIcon, Cancel01Icon, CommandIcon, Search01Icon } from '@hugeicons/core-free-icons';
import { type CommandId, type CommandSpec, COMMAND_GROUPS, keysLabel, runCommand, useCommandsOn } from '@/app/commands';
import { useWorkspace } from '@/app/workspace';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useResultCursor } from '@/components/use-result-cursor';
import { WorkIcon } from '@/components/work-row';
import { findWork, recentWork, searchTerms, type Destination } from '@/session/work-index';

type Result = { id: string; group: string } & ({ command: CommandSpec } | { item: Destination });
const rows = (items: Destination[], group: string): Result[] => items.map((item) => ({ item, group, id: item.id }));

/** Search here only touches the summaries this device already has. Full message search lives in a thread. */
export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const { work, open: visit, waiting, pinned, pins } = useWorkspace();
  const commands = useCommandsOn().filter(({ id }) => id !== 'palette.open');
  const onlyCommands = query.trimStart().startsWith('>');
  const words = searchTerms(query.replace(/^\s*>/, ''));
  const matching: Result[] = COMMAND_GROUPS
    .flatMap((group) => commands.filter((command) => command.group === group))
    .filter(({ title, group }) => words.every((word) => `${group} ${title}`.toLocaleLowerCase().includes(word)))
    .map((command) => ({ id: command.id, command, group: 'Commands' }));
  const places = onlyCommands ? [] : words.length ? rows(findWork(work, words), 'Results') : [
    ...rows(waiting, 'Needs you'),
    ...rows(pinned.filter((item) => !item.request), 'Pinned'),
    ...rows(recentWork(work, pins).slice(0, 4), 'Recent'),
  ];
  const results = [...places, ...matching];
  const run = (result: Result) => {
    onOpenChange(false);
    // Let the dialog restore focus before the command asks for the keyboard.
    setTimeout(() => {
      if ('command' in result) runCommand(result.command.id as CommandId);
      else visit(result.item);
    }, 0);
  };

  const cursor = useResultCursor(results, run);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='flex max-h-[min(34rem,calc(var(--app-height)-2rem))] w-[min(36rem,calc(100%-1.25rem))] flex-col gap-0 overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-xl'
        showCloseButton={false} initialFocus={input}>
        <DialogHeader className='sr-only'>
          <DialogTitle>Commands</DialogTitle>
          <DialogDescription>Search by name, branch, path or last message. Start with &gt; for commands only. Use arrows and Return to choose.</DialogDescription>
        </DialogHeader>
        <div className='flex shrink-0 items-center gap-2 border-b px-3.5 py-1.5'>
          <HugeiconsIcon icon={onlyCommands ? CommandIcon : Search01Icon} strokeWidth={1.8} className='size-[18px] shrink-0 text-muted-foreground' />
          <Input ref={input} aria-label='Search work and commands' placeholder='Search Weave' autoComplete='off' spellCheck={false} autoCapitalize='off' value={query}
            className='h-9 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent'
            {...cursor.input} onChange={(event) => { setQuery(event.target.value); cursor.reset(); }} />
          <Button size='icon-lg' variant='ghost' aria-label='Close search' onClick={() => onOpenChange(false)} className='text-muted-foreground'>
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.8} />
          </Button>
        </div>
        <ul id={cursor.listId} role='listbox' aria-label='Search results' className='min-h-0 overflow-y-auto overscroll-contain p-1.5'>
          {results.map((result, at) => {
            const first = results[at - 1]?.group !== result.group;
            return (
              <li key={result.id} role='presentation'>
                {first && <div className='px-2.5 pt-2 pb-1.5 text-xs font-medium text-muted-foreground'>{result.group}</div>}
                <div {...cursor.option(result, at)}
                  className='flex min-h-9 cursor-default items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm aria-selected:bg-muted'>
                  {'command' in result ? (
                    <>
                      <span className='w-14 shrink-0 text-xs text-muted-foreground'>{result.command.group}</span>
                      <span className='min-w-0 flex-1 truncate'>{result.command.title}</span>
                      {result.command.keys && <kbd className='shrink-0 font-sans text-xs text-muted-foreground'>{keysLabel(result.command.keys)}</kbd>}
                    </>
                  ) : (
                    <>
                      <WorkIcon item={result.item} />
                      <span className='min-w-0 flex-1'>
                        <span className='block truncate'>{result.item.title}</span>
                        <span className='block truncate text-xs text-muted-foreground'>
                          {result.item.request && <span className='text-warning'>{result.item.request} · </span>}{result.item.detail}
                        </span>
                      </span>
                      <span className='shrink-0 text-xs text-muted-foreground'>{result.item.kind}</span>
                    </>
                  )}
                </div>
              </li>
            );
          })}
          {!results.length && <li role='presentation' className='px-3 py-8 text-center text-sm text-muted-foreground'>{onlyCommands ? 'No command matches.' : 'No matching work or commands.'}</li>}
        </ul>
        <div className='flex shrink-0 items-center gap-3 border-t px-4 py-2.5 text-xs text-muted-foreground'>
          <button type='button' className='rounded-sm outline-ring hover:text-foreground focus-visible:outline-2'
            onClick={() => {
              cursor.reset();
              setQuery(onlyCommands ? query.replace(/^\s*>\s*/, '') : `> ${query}`);
              input.current?.focus();
            }}>
            {onlyCommands ? 'Search everything' : <><kbd className='mr-1 rounded border px-1'>&gt;</kbd> Commands only</>}
          </button>
          <span className='ml-auto flex items-center gap-1.5' aria-live='polite'>{results.length} {results.length === 1 ? 'result' : 'results'}</span>
          <span className='hidden items-center gap-1 sm:flex'><HugeiconsIcon icon={ArrowTurnBackwardIcon} className='size-3.5' strokeWidth={2} />Open</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
