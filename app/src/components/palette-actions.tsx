import { useState, type RefObject } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowLeft01Icon, Cancel01Icon, Copy01Icon, PinIcon, PinOffIcon, ArrowUpRight01Icon } from '@hugeicons/core-free-icons';
import { platform } from '@/app/platform';
import { primaryAction, type WorkAction } from '@/app/work-actions';
import { useWorkspace } from '@/app/workspace';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useResultCursor } from '@/components/use-result-cursor';
import { WorkIcon } from '@/components/work-row';
import { searchTerms, type Destination } from '@/session/work-index';

type PrimaryAction = { id: 'open'; kind: 'primary'; title: string; item: Destination };

export function PaletteActions({ item, input, back, close, open }: {
  item?: Destination; input: RefObject<HTMLInputElement | null>; back(): void; close(): void; open(item: Destination): void;
}) {
  const { actionsFor, pins } = useWorkspace();
  const [query, setQuery] = useState('');
  const [result, setResult] = useState('');
  const words = searchTerms(query);
  const available: (WorkAction | PrimaryAction)[] = item
    ? [{ id: 'open', kind: 'primary', title: primaryAction(item), item }, ...actionsFor(item)] : [];
  const actions = available.filter(({ title }) => words.every((word) => title.toLocaleLowerCase().includes(word)));
  const run = async (action: WorkAction | PrimaryAction) => {
    if (action.kind === 'primary') return open(action.item);
    if (action.kind === 'copy') {
      try {
        await platform().writeClipboard(action.value);
        setResult('Copied to clipboard');
      } catch {
        setResult('Couldn’t access the clipboard');
      }
      input.current?.focus();
    } else if (action.kind === 'pin') {
      action.run();
      setResult(item && pins.has(item.id) ? 'Unpinned' : 'Pinned to Home');
      setQuery('');
      input.current?.focus();
    } else {
      close();
      setTimeout(action.run, 0);
    }
  };
  const cursor = useResultCursor(actions, run);
  return (
    <>
      <div className='flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5'>
        <Button size='icon-lg' variant='ghost' aria-label='Back to results' onClick={back}>
          <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={1.8} />
        </Button>
        <Input ref={input} aria-label='Search actions' placeholder='Search actions' autoComplete='off' spellCheck={false} autoCapitalize='off' value={query}
          className='h-9 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 text-base shadow-none md:text-sm focus-visible:ring-0 dark:bg-transparent'
          {...cursor.input} onChange={(event) => { setQuery(event.target.value); setResult(''); cursor.reset(); }} />
        <Button size='icon-lg' variant='ghost' aria-label='Close search' onClick={close} className='text-muted-foreground'>
          <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.8} />
        </Button>
      </div>
      {item && (
        <div className='flex shrink-0 items-center gap-2.5 px-4 pt-3 pb-1 text-sm'>
          <WorkIcon item={item} />
          <div className='min-w-0'>
            <div className='truncate font-medium'>{item.title}</div>
            <div className='truncate text-xs text-muted-foreground'>{item.detail}</div>
          </div>
        </div>
      )}
      <ul id={cursor.listId} hidden={!actions.length} role='listbox' aria-label='Result actions' className='min-h-0 overflow-y-auto overscroll-contain p-1.5'>
        {actions.map((action, at) => (
          <li key={action.id} {...cursor.option(action, at)} className='flex min-h-10 cursor-default items-center gap-3 rounded-lg px-3 py-2 text-sm aria-selected:bg-muted'>
            <HugeiconsIcon className='size-[17px] shrink-0 text-muted-foreground' strokeWidth={1.8}
              icon={action.kind === 'copy' ? Copy01Icon : action.kind === 'visit' || action.kind === 'primary' ? ArrowUpRight01Icon : item && pins.has(item.id) ? PinOffIcon : PinIcon} />
            {action.title}
          </li>
        ))}
      </ul>
      {!actions.length && <p role='status' className='px-3 py-6 text-center text-sm text-muted-foreground'>{item ? 'No matching action.' : 'That result is no longer available.'}</p>}
      <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-xs text-muted-foreground'>
        <button type='button' className='rounded-sm outline-ring hover:text-foreground focus-visible:outline-2' onClick={back}>
          <kbd className='mr-1 hidden rounded border px-1 sm:inline'>Esc</kbd> Back to results
        </button>
        <span role='status'>{result}</span>
      </div>
    </>
  );
}
