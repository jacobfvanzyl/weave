import type { BranchRef, NewCheckout, RepositoryListing, WorktreeSummary } from '@/app/app-controller';

export type WorktreeSettings = { useWorktree: boolean; fromOrigin: boolean };
const key = 'weave.worktrees';

/** A new Session defaults to the checkout you picked. Starting a separate checkout is opt-in. */
export function worktreeSettings(): WorktreeSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}');
    return { useWorktree: saved?.useWorktree === true, fromOrigin: saved?.fromOrigin !== false };
  } catch {
    return { useWorktree: false, fromOrigin: true };
  }
}

export function saveWorktreeSettings(settings: WorktreeSettings) {
  try {
    localStorage.setItem(key, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

export const inside = (repository: RepositoryListing, cwd: string) =>
  repository.worktrees
    .filter(({ path }) => cwd === path || cwd.startsWith(`${path}/`))
    .sort((left, right) => right.path.length - left.path.length)[0];

export type Base = Pick<BranchRef, 'name' | 'remote'> & { revision?: boolean };

export function initialBase(repository: RepositoryListing): Base {
  const primary = repository.worktrees.find((tree) => tree.primary);
  const name = repository.defaultBranch ?? primary?.branch;
  return name ? { name } : { name: 'HEAD', revision: true };
}

export const baseLabel = (base: Base) => base.remote ? `${base.remote}/${base.name}` : base.name;

/** The Host uses worktrunk's default layout. The returned path, not this preview, is authoritative. */
export const worktreePreview = (repo: string, branch: string) => `${repo}.${branch.replace(/[/\\]/g, '-')}`;

/** Git is the authority for branch names. Catch ordinary typos and conflicts before a fetch. */
export function branchProblem(name: string, worktrees: readonly WorktreeSummary[]): string | undefined {
  if (!name || /^[-/]|[./]$|[ ~^:?*[\]\\\x00-\x1f\x7f]|\.\.|\/\/|@\{|(^|\/)\.|\.lock(\/|$)/.test(name)
    || name === 'HEAD' || name === '@') return 'Choose a valid Git branch name, such as feature/keyboard.';
  if (worktrees.some(({ branch }) => branch === name)) return 'That branch is already checked out. Choose it under Local or use another name.';
  return undefined;
}

/**
 * Automatic names contain no prompt text. A branch name can later leave the Host in a push.
 * A short suffix lets two devices start work on the same task independently.
 */
export function automaticBranch() {
  return `weave/${crypto.randomUUID().slice(0, 10).replace('-', '')}`;
}

export function baseRequest(base: Base, fresh: boolean): Pick<NewCheckout, 'base' | 'startFromOrigin'> {
  if (base.revision) return { base: base.name };
  if (fresh && (!base.remote || base.remote === 'origin')) return { base: base.name, startFromOrigin: true };
  return { base: base.remote ? `refs/remotes/${base.remote}/${base.name}` : `refs/heads/${base.name}` };
}
