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
  const preferences = useMemo(() => worktreeSettings(), [on]);
  const [place, setPlace] = useState<WorktreeSummary>();
  const [newTree, setNew] = useState<boolean>();
  const [branch, setBranch] = useState('');
  const [suggestion, setSuggestion] = useState('');
  const [selectedBase, setSelectedBase] = useState<Base>();
  const [fromOrigin, setFromOrigin] = useState<boolean>();
  const [firstPage, setFirstPage] = useState<{ lookup: typeof info.lookup; page?: WorktreeBases; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const [created, setCreated] = useState<{ tree: WorktreeSummary; lookup: typeof info.lookup }>();
  const [existingBranch, setExistingBranch] = useState<string>();
  const [failedBranch, setFailedBranch] = useState<string>();

  // A reconnect replaces the listing, not the person's choices. In particular, after
  // creating a checkout, retry the launch there even if the connection was replaced.
  useEffect(() => {
    setPlace(undefined);
    setCreated(undefined);
    setExistingBranch(undefined);
    setFailedBranch(undefined);
    setSelectedBase(localBase ? { name: localBase } : undefined);
    setBranch('');
    setSuggestion(on && cwd ? automaticBranch() : '');
    setFirstPage(undefined);
    setNew(preferNew);
    setFromOrigin(localBase ? false : undefined);
  }, [on, hostId, cwd, preferNew, localBase]);

  const making = Boolean(repository && (newTree ?? preferences.useWorktree));
  const requiresRepository = Boolean(preferNew || newTree || place || existingBranch || selectedBase || branch || firstPage);
  const list = canListBases && actions.listWorktreeBases;
  const loaded = firstPage?.lookup === info.lookup ? firstPage : undefined;
  useEffect(() => {
    if (!repository || !making || !list || loaded) return;
    let live = true;
    list({ hostId, repo: repository.repo }).then(
      (page) => { if (live) setFirstPage({ lookup: info.lookup, page }); },
      (error) => { if (live) setFirstPage({ lookup: info.lookup, error: describe(error) }); },
    );
    return () => { live = false; };
  }, [info.lookup, repository, making, !!list, hostId, attempt]);
  const page = loaded?.page;
  const base = selectedBase ?? (repository && initialBase(repository, page));
  const hasOrigin = Boolean(page?.hasOrigin && list);
  const canFetch = hasOrigin && (!selectedBase || (!selectedBase.revision && (!selectedBase.remote || selectedBase.remote === 'origin')));
  const fromRemote = canFetch && (fromOrigin ?? preferences.fromOrigin);
  const originDefault = !selectedBase;
  // Add the newly created checkout to the original listing only. The next listing
  // must confirm it still exists and still has the same branch before we start there.
  const checkedOut = repository && created && created.lookup === info.lookup
    ? { ...repository, worktrees: [...repository.worktrees, created.tree] }
    : repository;
  const here = checkedOut && inside(checkedOut, cwd);
  const chosen = place ? checkedOut?.worktrees.find((tree) => tree.path === place.path && tree.branch === place.branch) : here;
  const missingCheckout = Boolean(place && !making && !existingBranch && !chosen);
  // A branch named "weave" occupies refs/heads/weave, so Git cannot put a new
  // branch beneath it. Flatten the suggestion only, never the person's name.
  const blocked = checkedOut?.worktrees.some((tree) => tree.branch === 'weave')
    || page?.branches.some((ref) => !ref.remote && ref.name === 'weave');
  const automatic = blocked ? suggestion.replace('/', '-') : suggestion;
  const name = branch.trim() || automatic;
  const recovered = failedBranch && (making ? failedBranch === name : !existingBranch || failedBranch === existingBranch)
    ? checkedOut?.worktrees.find((tree) => tree.branch === failedBranch)
    : undefined;
  const problem = checkedOut && making ? branchProblem(name, checkedOut.worktrees) : undefined;
  const loadingBases = Boolean(making && list && !loaded);
  const branchError = making && list && loaded?.error || undefined;
  const missingOrigin = making && !loadingBases && !branchError && fromOrigin === true && !canFetch;
  const directory = !place || place.path === here?.path ? cwd : place.path;
  const canStart = !info.error && !info.loading && !loadingBases && !branchError && !problem && !missingCheckout
    && !missingOrigin && !(existingBranch && recovered) && (!requiresRepository || !!repository) && (!making || !!name);
  const choose = (path: string) => {
    const tree = checkedOut?.worktrees.find((tree) => tree.path === path);
    if (!tree) return;
    setNew(false);
    setFailedBranch(undefined);
    setExistingBranch(undefined);
    setPlace(tree);
  };

  return {
    ...info,
    repository: checkedOut, chosen, recovered, directory, requiresRepository, missingCheckout, making, setNew, choose,
    created: created && created.tree.path === chosen?.path && created.tree.branch === chosen.branch ? chosen : undefined,
    branch, setBranch, automatic, name, problem, base, page, hasOrigin, canFetch, originDefault, fromRemote, setFromOrigin,
    loadingBases, branchError, missingOrigin, canStart,
    existingBranch,
    checkout(branch: string) {
      setExistingBranch(branch);
      setNew(false);
    },
    chooseBase(next: Base | undefined, fetch: boolean) {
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
      if (making && base) {
        setFromOrigin(fromRemote);
        Object.assign(input, baseRequest(fromRemote && originDefault ? undefined : base, fromRemote));
      }
      let path: string;
      try {
        path = await actions.createWorktree(input);
      } catch (error) {
        // A post-checkout hook can fail after Git has already created the worktree.
        // Offer that checkout only if the Host actually lists it, never from an error path.
        setFailedBranch(input.branch);
        info.retry();
        throw error;
      }
      const made: WorktreeSummary = { path, branch: input.branch, primary: false, changes: false, threads: [] };
      setFailedBranch(undefined);
      setCreated({ tree: made, lookup: info.lookup });
      setPlace(made);
      setNew(false);
      setExistingBranch(undefined);
      return path;
    },
  };
}

export type WorktreeChoice = ReturnType<typeof useWorktreeChoice>;
