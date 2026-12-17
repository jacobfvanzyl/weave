import { useEffect, useMemo, useState } from 'react';
import type { ThreadActions, ThreadGit } from '@/app/app-controller';
import { CopyPath, EditView, OpenCurrentFile } from '@/chat/edit-view';
import { NativeSelect } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ChangeKind, FileComparison, ReviewResponse, ReviewSource } from '@/chat/transcript-types';
import { cn } from '@/lib/utils';
import { useChangeFind, type ChangeHit } from './change-find';
import type { Origin } from './annotation';

export type Repository = ThreadGit & {
  read?: ThreadActions['reviewChanges'];
  host: string;
  online: boolean;
};

const status: Record<ChangeKind, string> = {
  added: 'Added', deleted: 'Deleted', modified: 'Modified', typeChanged: 'Type changed',
  conflict: 'Conflict', renamed: 'Renamed', untracked: 'Untracked',
};

const unavailable = {
  tooLarge: 'This file is too large to compare.',
  binary: 'Binary file or unsupported encoding.',
  conflict: 'This file has unresolved merge conflicts.',
  unavailable: 'This change has no regular file to compare.',
};

const notice = (error: unknown) => error instanceof Error ? error.message : 'Couldn’t load Git changes.';
const short = (oid?: string | null) => oid?.slice(0, 8) ?? 'Empty tree';

function Comparison({ file, path, deleted, hit, origin }: { file: FileComparison; path: string; deleted: boolean; hit?: ChangeHit; origin: Origin }) {
  return (
    <div className="min-w-0 overflow-hidden">
      {file.state === 'ready'
        ? <EditView diff={{ path: file.path, oldText: file.before, newText: file.after ?? '' }} hit={hit} origin={origin} />
        : <p className="rounded-lg border bg-muted/30 p-3 text-sm">{unavailable[file.state]}</p>}
      <div className="flex flex-wrap items-center justify-end gap-1 pt-1 text-xs">
        <CopyPath path={path} />
        {!deleted && <OpenCurrentFile path={path} />}
      </div>
    </div>
  );
}

function FileList({ repo, source, list, refresh }: {
  repo: Repository; source: ReviewSource; list: ReviewResponse; refresh(): void;
}) {
  const [path, select] = useState<string>();
  const [filter, setFilter] = useState('');
  const [comparison, show] = useState<FileComparison>();
  const [loaded, setLoaded] = useState<FileComparison[]>([]);
  const [error, fail] = useState<string>();
  const { read } = repo;
  const selected = list.files.find((file) => file.path === path);

  useEffect(() => {
    if (!path || !read || !selected) return;
    fail(undefined);
    let disposed = false;
    const check = async () => {
      try {
        const { repo, worktree, head, base, files, comparison } = await read(source, path);
        if (disposed) return;
        const entry = files.find((file) => file.path === path);
        if (repo !== list.repo || worktree !== list.worktree || head !== list.head || base !== list.base
          || entry?.kind !== selected.kind || entry.previousPath !== selected.previousPath || comparison?.path !== path) {
          throw new Error('The comparison changed. Refresh to load the new version.');
        }
        show(comparison);
        setLoaded((items) => {
          const index = items.findIndex((item) => item.path === comparison.path);
          if (index === -1) return [...items.slice(-7), comparison];
          if (items[index].revision === comparison.revision) return items;
          return items.map((item, i) => i === index ? comparison : item);
        });
      } catch (err) {
        if (!disposed) fail(notice(err));
      }
    };
    void check();
    return () => { disposed = true; };
  }, [path, source, list, read, selected]);

  const query = filter.trim().toLowerCase();
  const searchable = useMemo(() => loaded.flatMap(({ path, before, after, state }) => state === 'ready' && path.toLowerCase().includes(query)
    ? [{ id: path, diff: { path, oldText: before, newText: after ?? '' } }] : []), [loaded, query]);
  const find = useChangeFind(searchable, select);
  const files = list.files.filter(({ path, previousPath }) => path.toLowerCase().includes(query) || previousPath?.toLowerCase().includes(query));
  const choose = (name: string) => {
    find.clear();
    if (name === path) return;
    show(undefined); fail(undefined); select(name);
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono text-xs tabular-nums select-text" title={[list.base, list.head].filter(Boolean).join(' → ')}>
          {short(list.base)} → {source.kind === 'working' ? 'Working tree' : short(list.head)}
        </span>
        <span className="text-xs text-muted-foreground" role="status">{files.length}{list.truncated ? '+' : ''} {files.length === 1 ? 'file' : 'files'}</span>
        <Button className="ml-auto" size="sm" variant="ghost" onClick={refresh}>Refresh</Button>
      </div>
      {list.truncated && <p className="text-xs text-muted-foreground">Some paths were omitted. This review shows up to 1,000 files.</p>}
      {!!loaded.length && <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">Last {loaded.length} opened</span>{find.field}
      </div>}
      {!list.files.length ? <p className="py-4 text-sm text-muted-foreground">No changes in this comparison.</p> : (
        <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] gap-3 @3xl/git:grid-cols-[minmax(13rem,26%)_minmax(0,1fr)] @3xl/git:grid-rows-1">
          <div className="flex min-h-0 min-w-0 flex-col gap-1">
            <PathFilter value={filter} onChange={setFilter} />
            <div className={cn('min-h-0 overflow-y-auto overscroll-contain @3xl/git:max-h-none', path ? 'max-h-[18dvh]' : 'max-h-[42dvh]')}
              aria-label="Changed files" role="group">
              {files.map((file) => (
                <button type="button" key={file.path} aria-pressed={file.path === path} onClick={() => choose(file.path)}
                  className="flex w-full min-w-0 items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-xs leading-relaxed hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-sidebar-selected pointer-coarse:py-3">
                  <span dir="ltr" className="min-w-0 flex-1 font-mono wrap-anywhere">
                    {file.previousPath && <span className="text-muted-foreground">{file.previousPath} → </span>}{file.path}
                  </span>
                  <span className={cn('shrink-0 text-muted-foreground', (file.kind === 'added' || file.kind === 'untracked') && 'text-success',
                    (file.kind === 'deleted' || file.kind === 'conflict') && 'text-destructive')}>{status[file.kind]}</span>
                </button>
              ))}
              {!files.length && <p className="p-2 text-sm text-muted-foreground">No matching paths.</p>}
            </div>
          </div>
          <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
            {error ? <p role="alert" className="p-2 text-sm wrap-anywhere">{error}</p>
              : comparison && selected && comparison.path === path ? <Comparison key={comparison.revision} file={comparison}
                  origin={{ kind: 'git', repo: list.repo, worktree: list.worktree, source, base: list.base ?? undefined, head: list.head ?? undefined,
                    path: comparison.path, revision: comparison.revision }}
                  hit={find.active?.id === path ? find.active : undefined}
                  path={repo.worktree.replace(/\/$/, '') + '/' + comparison.path} deleted={selected.kind === 'deleted'} />
              : <p role="status" className="py-4 text-center text-sm text-muted-foreground">
                  {path ? 'Reading change…' : 'Choose a file to compare.'}
                </p>}
          </div>
        </div>
      )}
    </div>
  );
}

export function PathFilter({ value, onChange }: { value: string; onChange(value: string): void }) {
  return <Input type="search" aria-label="Filter paths" placeholder="Filter paths" value={value}
    onChange={(event) => onChange(event.target.value)} className="h-9 w-full" />;
}

export function GitReview({ repo }: { repo: Repository }) {
  const { read, online, host, worktree, branch } = repo;
  const folder = repo.repo.startsWith('pando:');
  const [source, setSource] = useState<ReviewSource>({ kind: 'working' });
  const [data, setData] = useState<ReviewResponse>();
  const [error, fail] = useState<string>();
  const [generation, retry] = useState(0);
  const reload = () => { fail(undefined); setData(undefined); retry((n) => n + 1); };
  useEffect(() => {
    if (!online || !read) { setData(undefined); return; }
    let disposed = false;
    void read(source).then((list) => {
      if (disposed) return;
      if (list.repo !== repo.repo || list.worktree !== worktree) fail('The Thread’s repository changed. Reopen the Thread.');
      else setData(list);
    }, (error) => { if (!disposed) fail(notice(error)); });
    return () => { disposed = true; };
  }, [source, read, online, generation, repo.repo, worktree]);

  if (!online || !read) return <p className="p-5 text-sm" role="status">{!online
    ? host + (folder ? ' is offline. Reconnect to inspect changes.' : ' is offline. Reconnect to inspect Git changes.')
    : 'Update ' + host + ' to review Git changes.'}</p>;
  const choice = source.kind === 'working' ? 'working' : source.kind === 'branch' ? 'branch:' + source.name : 'commit:' + source.oid;
  return (
    <div className="@container/git flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden px-3 pt-3 pb-3 sm:px-5">
      <p className="truncate text-xs text-muted-foreground" title={host + ' · ' + worktree}>
        {host} · {folder ? 'Shared folder' : branch || 'Detached HEAD'} · <span dir="ltr" className="font-mono select-text">{worktree}</span>
      </p>
      <NativeSelect value={choice} aria-label={folder ? 'Compare Working Tree revisions' : 'Compare Git changes'} onChange={(event) => {
        const value = event.target.value;
        reload();
        setSource(value === 'working' ? { kind: 'working' } : value.startsWith('branch:')
          ? { kind: 'branch', name: value.slice(7) } : { kind: 'commit', oid: value.slice(7) });
      }}>
        <option value="working">{folder ? 'Changes since import' : 'Working tree'}</option>
        {data?.branches.map((name) => <option key={name} value={'branch:' + name}>Branch · {name}</option>)}
        {data?.commits.map(({ oid, subject }) => <option key={oid} value={'commit:' + oid}>{folder ? subject + ' · ' + short(oid) : 'Commit · ' + short(oid) + ' ' + subject}</option>)}
        {!data && source.kind !== 'working' && <option value={choice}>{source.kind === 'branch' ? source.name : short(source.oid)}</option>}
      </NativeSelect>
      {error ? <div className="flex flex-wrap items-center gap-1"><p className="flex-1 text-sm wrap-anywhere" role="alert">{error}</p>
        <Button variant="outline" onClick={reload}>Retry</Button></div>
        : data ? <FileList repo={repo} list={data} source={source} refresh={reload} />
        : <p role="status" className="p-3 text-sm text-muted-foreground">{folder ? 'Reading changes…' : 'Reading Git changes…'}</p>}
    </div>
  );
}
