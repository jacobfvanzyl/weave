import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppActions, NewCheckout, RepositoryListing, WorktreeBases, WorktreeSummary } from '@/app/app-controller';
import { type Base, automaticBranch, baseRequest, branchProblem, fetchTarget, initialBase, inside, worktreeSettings } from '@/session/worktree';

type Actions = Pick<AppActions, 'listWorktrees' | 'createWorktree'>;
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A branch can advance normally. A detached checkout is identified by the exact commit. */
function sameCheckout(left: WorktreeSummary, right: WorktreeSummary) {
  return left.path === right.path && left.branch === right.branch && (left.branch !== undefined || left.head === right.head);
}

/** Never show a late result under a different Host or directory, even for a render. */
function useRepository(actions: Actions, hostId: string, cwd: string, enabled: boolean, immediate: boolean) {
  const [revision, refresh] = useState(0);
  const lookup = useMemo(() => enabled && cwd.startsWith('/') ? { hostId, path: cwd } : undefined,
    [enabled, hostId, cwd, revision]);
  const current = useRef(lookup);
  useLayoutEffect(() => {
    current.current = lookup;
    return () => { current.current = undefined; };
  }, [lookup]);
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
    isCurrent: () => current.current === lookup,
    replace: (repository?: RepositoryListing) => setLoaded({ lookup, repository }),
    retry: () => refresh((n) => n + 1),
  };
}

/** Resolve the checkout only on Start. A second attempt after agent launch failure reuses it. */
export function useWorktreeChoice({ actions, on, projectId, hostId, cwd, canWorktree, list, immediate, preferNew, localBase }: {
  actions: Actions;
  on: boolean;
  projectId?: string;
  hostId: string;
  cwd: string;
  canWorktree: boolean;
  list?: AppActions['listWorktreeBases'];
  immediate: boolean;
  preferNew?: boolean;
  localBase?: string;
}) {
  const info = useRepository(actions, hostId, cwd, on && canWorktree, immediate);
  const { repository } = info;
  const preferences = useMemo(() => worktreeSettings(), [on]);
  const [place, setPlace] = useState<WorktreeSummary & { repo: string }>();
  const [newTree, setNew] = useState<boolean>();
  const [branch, setBranch] = useState('');
  const [suggestion, setSuggestion] = useState('');
  const [selectedBase, setSelectedBase] = useState<Base>();
  const [fromOrigin, setFromOrigin] = useState<boolean>();
  const [firstPage, setFirstPage] = useState<{ lookup: typeof info.lookup; page?: WorktreeBases; here?: Base; blocked?: boolean; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const [created, setCreated] = useState<WorktreeSummary>();
  const [checkout, setCheckout] = useState<{ branch: string; requireLocal: boolean }>();
  const existingBranch = checkout?.branch;
  const [failedBranch, setFailedBranch] = useState<string>();
  const previousProject = useRef<string | undefined>(undefined);

  // A reconnect replaces the listing, not the person's choices. In particular, after
  // creating a checkout, retry the launch there even if the connection was replaced.
  useEffect(() => {
    // A new clone has its own checkouts and refs. The proposed branch and mode
    // still belong to the draft for the same Project.
    const keepDraft = on && !!projectId && previousProject.current === projectId;
    previousProject.current = on ? projectId : undefined;
    setPlace(undefined);
    setCreated(undefined);
    setCheckout(undefined);
    setFailedBranch(undefined);
    setSelectedBase(localBase ? { name: localBase } : undefined);
    if (!keepDraft) {
      setBranch('');
      setNew(preferNew);
    }
    setSuggestion(on && cwd ? automaticBranch() : '');
    setFirstPage(undefined);
    setFromOrigin(localBase ? false : undefined);
  }, [on, projectId, hostId, cwd, preferNew, localBase]);

  const making = Boolean(repository && (newTree ?? preferences.useWorktree));
  const requiresRepository = Boolean(preferNew || newTree || place || existingBranch || selectedBase || branch || firstPage);
  const loaded = firstPage?.lookup === info.lookup ? firstPage : undefined;
  useEffect(() => {
    if (!repository || !making || !list || loaded) return;
    let live = true;
    list({ hostId, repo: repository.repo }).then(
      async (page) => {
        if (!live) return;
        // Check the namespace even when an unchecked "weave" branch sorts
        // beyond page one. Never walk all pages just to generate a name.
        const blocks = (result: WorktreeBases) => result.branches.some((ref) => !ref.remote && ref.name === 'weave');
        let blocked = blocks(page);
        if (!blocked && page.nextCursor !== undefined && !repository.worktrees.some((tree) => tree.branch === 'weave')) {
          const matches = await list({ hostId, repo: repository.repo, query: 'weave' }).catch(() => undefined);
          // On an inconclusive search use the equally valid flat suggestion.
          blocked = !matches || matches.nextCursor !== undefined || blocks(matches);
        }
        // “New worktree from here” supplies just the checked-out branch name.
        // Look up its tracked upstream too, even if it sorts beyond the first page.
        const match = (all: WorktreeBases) => all.branches.find((ref) => !ref.remote && ref.name === localBase);
        let here = localBase ? match(page) : undefined;
        if (localBase && !here && live && page.nextCursor !== undefined) {
          here = await list({ hostId, repo: repository.repo, query: localBase }).then(match, () => undefined);
        }
        if (live) setFirstPage({ lookup: info.lookup, page, blocked, here });
      },
      (error) => { if (live) setFirstPage({ lookup: info.lookup, error: describe(error) }); },
    );
    return () => { live = false; };
  }, [info.lookup, repository, making, !!list, hostId, attempt, localBase]);
  const page = loaded?.page;
  const selected = selectedBase && !selectedBase.remote && !selectedBase.revision && !selectedBase.fetch
    && loaded?.here?.name === selectedBase.name ? loaded.here : selectedBase;
  const base = selected ?? (repository && initialBase(repository, page));
  const hasOrigin = Boolean(page?.hasOrigin && list);
  // Preserve the exact remote and branch shown when the person chose a base.
  // The Host validates the remote again on Start, even after a reconnect.
  const target = selected && fetchTarget(selected);
  const canFetch = !selectedBase ? hasOrigin : !!(list && target && (target.remote !== 'origin' || hasOrigin));
  const fromRemote = canFetch && (fromOrigin ?? preferences.fromOrigin);
  const originDefault = !selectedBase;
  const here = repository && inside(repository, cwd);
  const chosen = place ? repository?.worktrees.find((tree) => place.repo === repository.repo && sameCheckout(tree, place)) : here;
  const missingCheckout = Boolean(place && !making && !existingBranch && !chosen);
  // A branch named "weave" occupies refs/heads/weave, so Git cannot put a new
  // branch beneath it. Flatten the suggestion only, never the person's name.
  const blocked = repository?.worktrees.some((tree) => tree.branch === 'weave') || loaded?.blocked;
  const automatic = blocked ? suggestion.replace('/', '-') : suggestion;
  const name = branch.trim() || automatic;
  const recovered = failedBranch && (making ? failedBranch === name : !existingBranch || failedBranch === existingBranch)
    ? repository?.worktrees.find((tree) => tree.branch === failedBranch)
    : undefined;
  const problem = repository && making ? branchProblem(name, repository.worktrees) : undefined;
  const loadingBases = Boolean(making && list && !loaded);
  const branchError = making && list && loaded?.error || undefined;
  const missingOrigin = making && !loadingBases && !branchError && fromOrigin === true && !canFetch;
  const directory = !place || place.path === here?.path ? cwd : place.path;
  const canStart = !info.error && !info.loading && !loadingBases && !branchError && !problem && !missingCheckout
    && !missingOrigin && !(existingBranch && recovered) && (!requiresRepository || !!repository) && (!making || !!name);
  const choose = (path: string) => {
    const tree = repository?.worktrees.find((tree) => tree.path === path);
    if (!tree || !repository) return;
    setNew(false);
    setFailedBranch(undefined);
    setCheckout(undefined);
    setPlace({ ...tree, repo: repository.repo });
  };

  return {
    ...info,
    chosen, recovered, directory, requiresRepository, missingCheckout, making, setNew, choose,
    created: created && chosen && sameCheckout(created, chosen) ? chosen : undefined,
    branch, setBranch, automatic, name, problem, base, page, hasOrigin, canFetch, originDefault, fromRemote,
    setFromOrigin(value: boolean) {
      if (value && selected && target) setSelectedBase({ ...selected, fetch: target });
      setFromOrigin(value);
    },
    loadingBases, branchError, missingOrigin, canStart, target,
    existingBranch,
    checkout(branch: string, requireLocal: boolean) {
      setCheckout({ branch, requireLocal });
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
    async prepare(active: () => boolean): Promise<string | undefined> {
      if (!canStart) throw new Error('Check the selected worktree before starting.');
      if (!repository) return directory;
      if (!making && !existingBranch) {
        // Recheck the checkout shown on the form, even if the person accepted the
        // preselected one. A branch can change while the form is open or before Retry.
        const expected = place ?? (here && { ...here, repo: repository.repo });
        if (!expected) return directory;
        const latest = await actions.listWorktrees({ hostId, path: cwd });
        if (!active()) return;
        if (!info.isCurrent()) throw new Error('The Host connection changed. Check the selected worktree and try again.');
        info.replace(latest);
        if (latest?.repo !== expected.repo || !latest.worktrees.some((tree) => sameCheckout(tree, expected))) {
          setPlace(expected);
          return;
        }
        // Preserve a subdirectory only if it still belongs to this checkout.
        return expected.path === inside(latest, cwd)?.path ? cwd : expected.path;
      }
      const input: NewCheckout = { hostId, repo: repository.repo, branch: making ? name : existingBranch! };
      if (!making && checkout?.requireLocal) input.requireLocal = true;
      if (making && base) {
        if (fromRemote && selected && target) setSelectedBase({ ...selected, fetch: target });
        setFromOrigin(fromRemote);
        Object.assign(input, baseRequest(fromRemote && originDefault ? undefined : base, fromRemote));
      }
      let path: string;
      try {
        path = await actions.createWorktree(input);
      } catch (error) {
        if (!active()) return;
        // A post-checkout hook can fail after Git has already created the worktree.
        // Offer that checkout only if the Host actually lists it, never from an error path.
        setFailedBranch(input.branch);
        info.retry();
        throw error;
      }
      if (!active()) return;
      const made: WorktreeSummary = { path, branch: input.branch, primary: false, changes: false, threads: [] };
      setFailedBranch(undefined);
      setCreated(made);
      setPlace({ ...made, repo: repository.repo });
      setNew(false);
      setCheckout(undefined);
      if (!info.isCurrent()) {
        info.retry();
        throw new Error('The Host connection changed. Check the created worktree and try again.');
      }
      // The Host verified Git’s checkout after setup hooks. Any reuse must pass
      // the fresh check above, with no synthetic entries in its result.
      info.replace({ ...repository, worktrees: [...repository.worktrees, made] });
      return path;
    },
  };
}

export type WorktreeChoice = ReturnType<typeof useWorktreeChoice>;
