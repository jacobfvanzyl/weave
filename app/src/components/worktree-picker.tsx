import { Spinner } from '@/components/ui/spinner';
import { useState, type FormEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { GitBranchIcon, GitBranchPlusIcon, Search01Icon, Tick02Icon } from '@hugeicons/core-free-icons';
import type { AppActions, RepositoryListing, WorktreeSummary } from '@/app/app-controller';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { directoryName } from '@/lib/display-path';
import { branchProblem } from '@/session/worktree';
import { useBranchSearch } from './use-branch-search';
import { useResultCursor } from './use-result-cursor';

type Row = { id: string; name: string; description: string; worktree?: WorktreeSummary };

/** Local means a checkout on the chosen Host. Picking one never switches its branch. */
export function WorktreePicker({ repository, selected, hostId, list, onChoose, onCheckout, onCancel }: {
  repository: RepositoryListing;
  hostId: string;
  list?: AppActions['listWorktreeBases'];
  selected?: string;
  onChoose(path: string): void;
  onCheckout(branch: string, requireLocal: boolean): void;
  onCancel(): void;
}) {
  const [query, setQuery] = useState('');
  const [branch, setBranch] = useState('');
  const [adding, setAdding] = useState(false);
  const search = query.trim();
  const { page, loading, error, retry, more } = useBranchSearch(list, hostId, repository.repo, undefined, search);
  const rows: Row[] = [];
  const checkedOut = new Set(repository.worktrees.map((tree) => tree.branch));
  for (const tree of repository.worktrees) {
    const { path, branch, threads } = tree;
    if (!`${branch ?? ''} ${path}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())) continue;
    const description = [directoryName(path), tree.primary && 'primary', tree.changes && 'changes',
      threads.length > 0 && `${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}`,
    ].filter(Boolean).join(' · ');
    rows.push({ id: path, name: branch ?? 'Detached HEAD', worktree: tree, description });
  }
  for (const { name, remote, head } of page?.branches ?? []) {
    if (remote || checkedOut.has(name)) continue;
    checkedOut.add(name);
    rows.push({ id: `branch:${name}`, name, description: `Check out in a new worktree · ${head.slice(0, 7)}` });
  }
  const cursor = useResultCursor(rows, (row) => row.worktree ? onChoose(row.worktree.path) : onCheckout(row.name, true));
  const name = branch.trim();
  const problem = name && branchProblem(name, repository.worktrees);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name && !problem) onCheckout(name, false);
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
      <div className='relative min-w-0'>
        <HugeiconsIcon icon={Search01Icon} strokeWidth={1.75} className='pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-icon-muted' aria-hidden />
        <Input {...cursor.input} aria-label='Find a worktree' autoFocus={!softKeyboard()}
          className='h-10 rounded-lg pl-9 md:text-sm pointer-coarse:h-11' autoComplete='off' autoCapitalize='off' autoCorrect='off' spellCheck={false}
          placeholder={list ? 'Find a worktree or local branch' : 'Find a worktree'} value={query}
          onChange={(event) => { setQuery(event.target.value); cursor.reset(); }} />
      </div>
      <ul id={cursor.listId} hidden={!rows.length} role='listbox' aria-label='Worktrees' aria-busy={loading}
        className='max-h-[clamp(5rem,calc(var(--app-height)-15rem),20rem)] min-w-0 overflow-y-auto overscroll-contain'>
        {rows.map((row, index) => (
          <li key={row.id} {...cursor.option(row, index)} title={row.worktree?.path ?? row.name}
            className='flex min-h-12 min-w-0 cursor-default items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm aria-selected:bg-muted'>
            <HugeiconsIcon icon={row.worktree ? GitBranchIcon : GitBranchPlusIcon} strokeWidth={1.75} className='size-4 shrink-0 text-icon-muted' aria-hidden />
            <span className='grid min-w-0 flex-1 gap-0.5'>
              <span className='truncate font-medium'>{row.name}</span>
              <span className='truncate text-xs text-muted-foreground'>{row.description}</span>
            </span>
            {row.id === selected && <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className='size-4 shrink-0 text-primary' aria-label='Current worktree' />}
          </li>
        ))}
      </ul>
      {loading && <p role='status' className='flex items-center gap-2 px-2 text-muted-foreground'><Spinner aria-hidden />Looking up local branches…</p>}
      {error && <div role='alert' className='grid gap-2 text-destructive'>
        <span className='wrap-anywhere'>{error}</span>
        <Button variant='outline' onClick={page?.nextCursor !== undefined ? more : retry}>Try again</Button>
      </div>}
      {!loading && !error && !rows.length && <p role='status' className='px-2 text-muted-foreground'>
        {list ? 'No matching worktrees or local branches' : 'No matching worktrees'}
      </p>}
      {!error && page?.nextCursor !== undefined && <Button variant='outline' disabled={loading} onClick={more}>Show more</Button>}
      <div className='flex flex-wrap items-center justify-between gap-1 border-t pt-3'>
        <Button type='button' variant='ghost' size='lg' className='pointer-coarse:h-11' onClick={onCancel}>Back</Button>
        <Button type='button' variant='outline' size='lg' className='pointer-coarse:h-11' onClick={() => setAdding(true)}>Check out a branch…</Button>
      </div>
    </div>
  );
}
