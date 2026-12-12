import { useEffect, useMemo, useState } from 'react';
import type { AppActions, NewCheckout, RepositoryListing, WorktreeBases, WorktreeSummary } from '@/app/app-controller';
import { type Base, automaticBranch, baseRequest, branchProblem, initialBase, inside, worktreeSettings } from '@/session/worktree';

type Actions = Pick<AppActions, 'listWorktrees' | 'listWorktreeBases' | 'createWorktree'>;
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Never show a late result under a different Host or directory, even for a render. */
function useRepository(actions: Actions, hostId: string, cwd: string, enabled: boolean, immediate: boolean) {
  const [revision, refresh] = useState(0);
  const lookup = useMemo(() => enabled && cwd.startsWith('/') ? { hostId, path: cwd } : undefined,
    [enabled, hostId, cwd, revision]);
  const [loaded, setLoaded] = useState<{ lookup: typeof lookup; repository?: RepositoryListing; error?: string }>();
  useEffect(() => {
    if (!lookup) return;
    let live = true;
    const read = () => actions.listWorktrees(lookup).then(
      (repository) => { if (live) setLoaded({ lookup, repository }); },
      (error) => { if (live) setLoaded({ lookup, error: describe(error) }); },
    );
    const timer = immediate ? undefined : setTimeout(read, 300);
    if (immediate) void read();
    return () => { live = false; clearTimeout(timer); };
  }, [lookup, immediate]);

  return {
    ...(loaded?.lookup === lookup ? loaded : undefined),
    loading: !!lookup && loaded?.lookup !== lookup,
    retry: () => refresh((n) => n + 1),
  };
}

/** Resolve the checkout only on Start. A second attempt after agent launch failure reuses it. */
export function useWorktreeChoice({ actions, on, hostId, cwd, canWorktree, canListBases, immediate, preferNew, localBase }: {
  actions: Actions;
  on: boolean;
  hostId: string;
  cwd: string;
  canWorktree: boolean;
  canListBases: boolean;
  immediate: boolean;
  preferNew?: boolean;
  localBase?: string;
}) {
  const info = useRepository(actions, hostId, cwd, on && canWorktree, immediate);
  const { repository } = info;
  const [place, setPlace] = useState<string>();
  const [newTree, setNew] = useState(false);
  const [branch, setBranch] = useState('');
  const [automatic, setAutomatic] = useState('');
  const [selectedBase, setSelectedBase] = useState<Base>();
  const [fromOrigin, setFromOrigin] = useState(false);
  const [firstPage, setFirstPage] = useState<{ repository: RepositoryListing; page?: WorktreeBases; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const [created, setCreated] = useState<WorktreeSummary>();
  const [existingBranch, setExistingBranch] = useState<string>();

  useEffect(() => {
    setPlace(undefined);
    setCreated(undefined);
    setExistingBranch(undefined);
    setSelectedBase(localBase ? { name: localBase } : undefined);
    setBranch('');
    setAutomatic(repository ? automaticBranch() : '');
    setFirstPage(undefined);
    const preferences = worktreeSettings();
    setNew(preferNew ?? preferences.useWorktree);
    setFromOrigin(!localBase && preferences.fromOrigin);
  }, [repository, preferNew, localBase]);

  const making = Boolean(repository && newTree);
  const list = canListBases && actions.listWorktreeBases;
  useEffect(() => {
    if (!repository || !making || !list || firstPage?.repository === repository) return;
    let live = true;
    list({ hostId, repo: repository.repo }).then(
      (page) => { if (live) setFirstPage({ repository, page }); },
      (error) => { if (live) setFirstPage({ repository, error: describe(error) }); },
    );
    return () => { live = false; };
  }, [repository, making, !!list, hostId, attempt]);
  const loaded = firstPage?.repository === repository ? firstPage : undefined;
  const page = loaded?.page;
  const base = selectedBase ?? (repository && initialBase(repository));
  const hasOrigin = Boolean(page?.hasOrigin && list);
  const fromRemote = Boolean(hasOrigin && fromOrigin && base && !base.revision && (!base.remote || base.remote === 'origin'));
  const here = repository && inside(repository, cwd);
  const chosen = place ? created?.path === place ? created : repository?.worktrees.find(({ path }) => path === place) : here;
  const name = branch.trim() || automatic;
  const problem = repository && making ? branchProblem(name, repository.worktrees) : undefined;
  const loadingBases = Boolean(making && list && !loaded);
  const branchError = making && list && loaded?.error || undefined;
  const directory = place ?? cwd;
  const checkedOut = repository && created ? { ...repository, worktrees: [...repository.worktrees, created] } : repository;
  const canStart = !info.error && !info.loading && !loadingBases && !branchError && !problem && (!making || !!name);
  const choose = (path: string) => {
    setNew(false);
    setExistingBranch(undefined);
    setPlace(path === here?.path ? undefined : path);
  };

  return {
    ...info,
    repository: checkedOut, chosen, directory, created, making, setNew, choose,
    branch, setBranch, automatic, name, problem, base, page, hasOrigin, fromRemote, setFromOrigin, loadingBases, branchError, canStart,
    existingBranch,
    checkout(branch: string) {
      setExistingBranch(branch);
      setNew(false);
    },
    chooseBase(next: Base, fetch: boolean) {
      setSelectedBase(next);
      setFromOrigin(fetch);
    },
    retryBases() {
      setFirstPage(undefined);
      setAttempt((n) => n + 1);
    },
    async prepare(): Promise<string> {
      if (!canStart) throw new Error('Check the selected worktree before starting.');
      if (!repository || (!making && !existingBranch)) return directory;
      const input: NewCheckout = { hostId, repo: repository.repo, branch: making ? name : existingBranch! };
      if (making && base) Object.assign(input, baseRequest(base, fromRemote));
      const path = await actions.createWorktree(input);
      const made: WorktreeSummary = { path, branch: input.branch, primary: false, changes: false, threads: [] };
      setCreated(made);
      choose(path);
      return path;
    },
  };
}

export type WorktreeChoice = ReturnType<typeof useWorktreeChoice>;
