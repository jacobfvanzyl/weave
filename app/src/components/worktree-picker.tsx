import { useState, type FormEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { GitBranchIcon, Tick02Icon } from '@hugeicons/core-free-icons';
import type { RepositoryListing } from '@/app/app-controller';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { directoryName } from '@/lib/display-path';
import { branchProblem } from '@/session/worktree';
import { cn } from '@/lib/utils';

/** Local means a checkout on the chosen Host. Picking one never switches its branch. */
export function WorktreePicker({ repository, selected, onChoose, onCheckout, onCancel }: {
  repository: RepositoryListing;
  selected?: string;
  onChoose(path: string): void;
  onCheckout(branch: string): void;
  onCancel(): void;
}) {
  const [query, setQuery] = useState('');
  const [branch, setBranch] = useState('');
  const [adding, setAdding] = useState(false);
  const matches = repository.worktrees.filter(({ branch, path }) =>
    `${branch ?? ''} ${path}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const name = branch.trim();
  const problem = name && branchProblem(name, repository.worktrees);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name && !problem) onCheckout(name);
  };
  if (adding) {
    return (
      <form className='grid min-w-0 gap-3' onSubmit={submit} aria-label='Check out a branch'>
        <Label htmlFor='checkout-branch'>Branch to check out</Label>
        <Input id='checkout-branch' autoFocus={!softKeyboard()} value={branch} onChange={(event) => setBranch(event.target.value)}
          className='h-10 rounded-lg font-mono pointer-coarse:h-11' autoComplete='off' autoCapitalize='off' autoCorrect='off' spellCheck={false} placeholder='feature/keyboard' />
        <p className='text-xs/relaxed text-muted-foreground'>Git checks this branch out in a separate worktree when you start. If the branch doesn’t exist, Git creates it from the default base.</p>
        {problem && <p role='alert' className='text-destructive'>{problem}</p>}
        <div className='flex justify-between gap-2'>
          <Button type='button' variant='ghost' size='lg' className='pointer-coarse:h-11' onClick={() => setAdding(false)}>Back</Button>
          <Button type='submit' size='lg' className='pointer-coarse:h-11' disabled={!name || !!problem}>Use branch</Button>
        </div>
      </form>
    );
  }

  return (
    <div className='grid min-w-0 gap-3' data-slot='worktree-picker'>
      {repository.worktrees.length > 4 && <Input type='search' aria-label='Find a worktree' autoFocus={!softKeyboard()}
        className='h-10 rounded-lg md:text-sm pointer-coarse:h-11' autoCapitalize='off' autoCorrect='off' placeholder='Find a worktree' value={query}
        onChange={(event) => setQuery(event.target.value)} />}
      <ul aria-label='Worktrees' className='max-h-[min(48dvh,20rem)] min-w-0 overflow-y-auto overscroll-contain'>
        {matches.map((worktree) => {
          const current = worktree.path === selected;
          const threads = worktree.threads.length;
          return (
            <li key={worktree.path} className='min-w-0'>
              <button type='button' aria-current={current ? 'true' : undefined} title={worktree.path}
                className={cn('flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset', current && 'bg-muted')}
                onClick={() => onChoose(worktree.path)}>
                <HugeiconsIcon icon={GitBranchIcon} strokeWidth={1.75} className='size-4 shrink-0 text-icon-muted' aria-hidden />
                <span className='grid min-w-0 flex-1 gap-0.5'>
                  <span className='truncate font-medium'>{worktree.branch ?? 'Detached HEAD'}</span>
                  <span className='truncate text-xs text-muted-foreground'>
                    {[
                      directoryName(worktree.path), worktree.primary && 'primary', worktree.changes && 'changes',
                      threads > 0 && `${threads} ${threads === 1 ? 'thread' : 'threads'}`,
                    ].filter(Boolean).join(' · ')}
                  </span>
                </span>
                {current && <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className='size-4 shrink-0 text-primary' aria-hidden />}
              </button>
            </li>
          );
        })}
      </ul>
      {!matches.length && <p role='status' className='px-2 py-3 text-muted-foreground'>No matching worktree</p>}
      <div className='flex flex-wrap items-center justify-between gap-1 border-t pt-3'>
        <Button type='button' variant='ghost' size='lg' className='pointer-coarse:h-11' onClick={onCancel}>Back</Button>
        <Button type='button' variant='outline' size='lg' className='pointer-coarse:h-11' onClick={() => setAdding(true)}>Check out a branch…</Button>
      </div>
    </div>
  );
}
