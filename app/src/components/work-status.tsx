import { useWorkspace } from '@/app/workspace';
import { useNoteIndex } from './quick-note';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

export function WorkStatus({ notesOnly = false }: { notesOnly?: boolean }) {
  const { loading, failure, refresh } = useWorkspace();
  const notes = useNoteIndex();
  const error = [!notesOnly && failure, notes?.failed && 'note titles'].filter(Boolean).join(' and ');
  if (error) return <div role='status' className='mx-2.5 flex items-center gap-2 text-xs text-muted-foreground'>
    Couldn’t refresh {error}.
    <Button variant='ghost' size='sm' className='ml-auto pointer-coarse:h-11' onClick={() => {
      if (!notesOnly && failure) refresh?.();
      if (notes?.failed) notes.refresh();
    }}>Retry</Button>
  </div>;
  if (notesOnly ? notes && !notes.titles : loading)
    return <div role='status' className='flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground'>
      <Spinner className='size-4' aria-hidden />{notesOnly ? 'Loading note titles…' : 'Finding work…'}
    </div>;
  return null;
}
