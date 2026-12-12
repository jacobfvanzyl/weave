import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { CloudDownloadIcon, GitBranchIcon, Search01Icon, Tick02Icon } from '@hugeicons/core-free-icons';
import type { AppActions, WorktreeBases } from '@/app/app-controller';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useResultCursor } from '@/components/use-result-cursor';
import { type Base, baseLabel, branchProblem } from '@/session/worktree';
import type { WorktreeChoice } from './use-worktree-choice';

type Result = { id: string; base?: Base; source: string; fetch: boolean; head?: string };

function useBranches(list: AppActions['listWorktreeBases'], hostId: string, repo: string, initial: WorktreeBases | undefined, query: string) {
  const [page, setPage] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const read = async (id: number, cursor?: number) => {
    if (!list) return;
    setLoading(true);
    setError(undefined);
    try {
      const result = await list({ hostId, repo, query, cursor });
      if (request.current !== id) return;
      setPage((previous) => cursor === undefined ? result : { ...result, branches: [...(previous?.branches ?? []), ...result.branches] });
    } catch (cause) {
      if (request.current === id) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request.current === id) setLoading(false);
    }
  };
  useEffect(() => {
    const id = ++request.current;
    setPage(query ? undefined : initial);
    setError(undefined);
    setLoading(!!query && !!list);
    const timer = query && list ? setTimeout(() => void read(id), 180) : undefined;
    return () => { request.current++; clearTimeout(timer); };
  }, [query, initial, hostId, repo, revision]);
  return { page, loading, error, more: () => void read(++request.current, page?.nextCursor), retry: () => setRevision((n) => n + 1) };
}

/** Querying refs only reads the Host's local Git database. Fetch happens on Start. */
export function WorktreeBasePicker({ worktree, hostId, list, onBack }: {
  worktree: WorktreeChoice;
  hostId: string;
  list?: AppActions['listWorktreeBases'];
  onBack(): void;
}) {
  const repository = worktree.repository!;
  const [input, setInput] = useState('');
  const query = input.trim();
  const { page, loading, error, more, retry } = useBranches(list, hostId, repository.repo, worktree.page, query);
  const items = new Map<string, Result>();
  const current = worktree.fromRemote && worktree.originDefault ? undefined
    : worktree.base && (worktree.fromRemote ? `origin/${worktree.base.name}` : baseLabel(worktree.base));
  const add = (base: Base, source: string, fetch: boolean, head?: string) => {
    const id = `${source}/${baseLabel(base)}`;
    items.set(id, { id, base, source, fetch, head });
  };
  if (list) {
    if (worktree.hasOrigin && !query) items.set('default', { id: 'default', source: 'Latest', fetch: true });
    for (const branch of page?.branches ?? []) {
      const latest = branch.remote === 'origin' && worktree.hasOrigin;
      add(branch, latest ? 'Fetch' : branch.remote ? 'Cached' : 'Local', latest, branch.head);
    }
  } else {
    for (const { branch, head } of repository.worktrees) {
      if (branch && branch.toLocaleLowerCase().includes(query.toLocaleLowerCase())) add({ name: branch }, 'Local', false, head);
    }
  }
  // Keep tags, commit IDs and refs not returned by the Host available on every version.
  if (query && !loading && !query.startsWith('-') && !/\s/.test(query) && ![...items.values()].some(({ base }) => base && baseLabel(base) === query)) {
    if (worktree.hasOrigin && query.startsWith('origin/') && !branchProblem(query.slice(7), [])) {
      add({ name: query.slice(7), remote: 'origin' }, 'Fetch', true);
    } else {
      add({ name: query, revision: true }, 'Use ref', false);
    }
  }
  const results = [...items.values()];
  const cursor = useResultCursor(results, (item) => {
    worktree.chooseBase(item.base, item.fetch);
    onBack();
  });

  return (
    <div className='grid min-w-0 gap-3'>
      <div className='relative min-w-0'>
        <HugeiconsIcon icon={Search01Icon} strokeWidth={1.75} className='pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-icon-muted' aria-hidden />
        <Input {...cursor.input} autoFocus={!softKeyboard()} value={input} onChange={(event) => { setInput(event.target.value); cursor.reset(); }}
          className='h-10 rounded-lg pl-9 md:text-sm pointer-coarse:h-11' aria-label='Find a base' placeholder='Branch, tag or commit'
          autoComplete='off' autoCapitalize='off' autoCorrect='off' spellCheck={false} />
      </div>
      <ul id={cursor.listId} role='listbox' aria-label='Base branches' aria-busy={loading}
        className='max-h-[min(45dvh,20rem)] min-w-0 overflow-y-auto overscroll-contain'>
        {results.map((item, index) => {
          const label = item.base ? baseLabel(item.base) : 'Origin default';
          const selected = item.base ? label === current : current === undefined;
          return (
            <li key={item.id} {...cursor.option(item, index)} title={label}
              className='flex min-h-10 min-w-0 cursor-default items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm aria-selected:bg-muted pointer-coarse:min-h-12'>
              <HugeiconsIcon icon={item.fetch ? CloudDownloadIcon : GitBranchIcon} strokeWidth={1.7} className='size-4 shrink-0 text-icon-muted' aria-hidden />
              <span className='min-w-0 flex-1 truncate font-medium'>{label}</span>
              {selected && <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className='size-4 shrink-0 text-primary' aria-hidden />}
              <span className='shrink-0 text-xs text-muted-foreground'>{item.source}</span>
              {!item.fetch && item.head && <code className='hidden shrink-0 text-xs text-icon-muted sm:inline'>{item.head.slice(0, 7)}</code>}
            </li>
          );
        })}
      </ul>
      {loading && <p role='status' className='flex items-center gap-2 px-2 text-muted-foreground'><Spinner />Looking up branches…</p>}
      {error && <div role='alert' className='grid gap-2 text-destructive'>
        <span className='wrap-anywhere'>{error}</span>
        <Button variant='outline' onClick={page?.nextCursor !== undefined ? more : retry}>Try again</Button>
      </div>}
      {!loading && !error && !results.length && <p role='status' className='px-2 text-muted-foreground'>No matching branches</p>}
      {!list && <p className='text-xs/relaxed text-muted-foreground'>This Host lists checked-out branches only. Enter a local ref or commit to use it directly.</p>}
      <div className='flex justify-between gap-1 border-t pt-3'>
        <Button variant='ghost' size='lg' className='pointer-coarse:h-11' onClick={onBack}>Back</Button>
        {!error && page?.nextCursor !== undefined && <Button variant='outline' size='lg' className='pointer-coarse:h-11' disabled={loading} onClick={more}>Show more</Button>}
      </div>
    </div>
  );
}
