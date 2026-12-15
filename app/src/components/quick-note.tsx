import { useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowRight01Icon, PencilEdit02Icon } from '@hugeicons/core-free-icons';
import { runCommand, useCommand } from '@/app/commands';
import { blankNote, type Loaded, type Notes, type RecentNote } from '@/app/notes';
import { platform } from '@/app/platform';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { NoteEditor } from './note-editor';

export function QuickNote() {
  if (!platform().notes) return null;
  return (
    <div className='flex items-center gap-1 rounded-xl border bg-card p-1 shadow-xs'>
      <Button variant='ghost' size='lg' className='h-11 flex-1 justify-start gap-2.5 rounded-lg text-sm' onClick={() => runCommand('note.new')}>
        <HugeiconsIcon icon={PencilEdit02Icon} strokeWidth={1.75} />
        New note
      </Button>
      <Button variant='ghost' size='lg' className='h-11 gap-1 rounded-lg text-sm text-muted-foreground'
        aria-label='Recent notes' onClick={() => runCommand('notes.recent')}>
        Recent <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={1.75} />
      </Button>
    </div>
  );
}

export function NoteLibrary({ unpaired }: { unpaired: boolean }) {
  const notes = platform().notes;
  return notes ? <Library notes={notes} unpaired={unpaired} /> : null;
}

function Library({ notes, unpaired }: { notes: Notes; unpaired: boolean }) {
  const [list, setList] = useState<RecentNote[]>();
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState(false);
  const opening = useRef(false);

  async function show(action: () => Promise<void>) {
    if (opening.current || loaded) return;
    opening.current = true;
    setError(false);
    try { await action(); }
    catch { setError(true); }
    finally { opening.current = false; }
  }
  const recent = () => show(async () => setList(await notes.recent()));
  const open = (id?: string) => show(async () => {
    if (notes.pencil && document.documentElement.dataset.deviceIdiom === 'pad') await notes.pencil(id);
    else setLoaded(id ? await notes.load(id) : blankNote());
    setList(undefined);
  });
  useCommand('note.new', () => void open());
  useCommand('notes.recent', () => void recent());
  // Before pairing, the only available destinations are local notes.
  useCommand('palette.open', () => void recent(), unpaired);

  if (loaded) return <NoteEditor initial={loaded} notes={notes} close={() => setLoaded(undefined)} />;
  if (!list && !error) return null;
  return (
    <Dialog open onOpenChange={(next) => { if (!next) { setList(undefined); setError(false); } }}>
      <DialogContent className='flex max-h-[80dvh] flex-col gap-2 sm:max-w-lg'>
        <DialogTitle>Recent notes</DialogTitle>
        <p className='text-sm text-muted-foreground'>Only on this device</p>
        {error && <p role='alert' className='text-sm text-destructive'>Couldn’t open notes. <button className='underline' onClick={recent}>Try again</button></p>}
        <Button size='lg' className='my-1 h-11 justify-start gap-2 rounded-lg text-sm' variant='outline' onClick={() => open()}>
          <HugeiconsIcon icon={PencilEdit02Icon} strokeWidth={1.75} />New note
        </Button>
        <div className='min-h-0 overflow-y-auto overscroll-contain'>
          {list?.length === 0 && <p className='py-8 text-center text-sm text-muted-foreground'>Your first note will appear here.</p>}
          {list?.map(({ id, title, excerpt, updated, thumbnail }) => {
            const [first, ...rest] = excerpt.split('\n');
            const detail = title.trim() ? excerpt : rest.join(' ');
            return (
              <button key={id} onClick={() => open(id)} className='flex w-full items-center gap-3 rounded-lg p-3 text-left hover:bg-muted focus-visible:bg-muted'>
                <span className='grid min-w-0 flex-1 gap-1'>
                  <span className='truncate text-sm font-medium'>{title.trim() || first || (thumbnail ? 'Drawing' : 'Untitled')}</span>
                  {detail && <span className='line-clamp-2 text-sm text-muted-foreground'>{detail}</span>}
                  <time className='text-xs text-muted-foreground' dateTime={new Date(updated).toISOString()}>
                    {new Date(updated).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                  </time>
                </span>
                {thumbnail && <img className='h-12 w-16 rounded-md border bg-white object-contain p-1' alt='Ink' src={'data:image/png;base64,' + thumbnail} />}
              </button>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
