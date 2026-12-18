import { pairingKey } from '@/app/pairing-profile';
import type { BranchRef, NewCheckout, ProjectSummary, RepositoryListing, WorktreeBases, WorktreeSummary } from '@/app/app-controller';
import { projectAt } from './sessions';

/** A nested repository may be grouped under an ancestor Project in the sidebar.
 * Only an exact match can supply the directory for a new checkout. */
export function worktreeTarget(projects: readonly ProjectSummary[] | undefined, hostId: string, directory: string, localBase?: string) {
  const project = projectAt(projects ?? [], { hostId, path: directory });
  return { newWorktree: true, hostId, directory, projectId: project?.id, localBase };
}

export type WorktreeSettings = { useWorktree: boolean; fromOrigin: boolean };
const key = pairingKey('weave.worktrees');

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

export type Base = Pick<BranchRef, 'name' | 'remote' | 'fetch'> & { revision?: boolean };

/** The Host lists both copies of its preferred default first. A clone can have only
 * the remote-tracking copy, or a stale remote HEAD that no longer names any ref.
 * An older Host only knows the name. Prefer a verified checkout to inventing a local ref. */
export function initialBase(repository: RepositoryListing, page?: WorktreeBases): Base {
  const primary = repository.worktrees.find((tree) => tree.primary);
  const name = repository.defaultBranch;
  if (name) {
    if (page?.branches.some((ref) => ref.name === name && !ref.remote)
      || repository.worktrees.some((tree) => tree.branch === name)) return { name };
    const cached = page?.branches.find((ref) => ref.name === name && (!page.hasOrigin || ref.remote === 'origin'));
    if (cached) return { name, remote: cached.remote };
  }
  return primary?.branch ? { name: primary.branch } : { name: 'HEAD', revision: true };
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

/** A local branch can track a differently named branch on another remote. */
export function fetchTarget(base: Base) {
  if (base.revision) return;
  return base.fetch ?? (!base.remote || base.remote === 'origin' ? { remote: 'origin', name: base.name } : undefined);
}

export function baseRequest(base: Base | undefined, fresh: boolean): Pick<NewCheckout, 'base' | 'fetchFrom'> {
  // Only an explicit selection pins the name. Origin's current HEAD may differ from
  // the last known default in the local clone.
  if (!base) return fresh ? { fetchFrom: 'origin' } : {};
  if (base.revision) return { base: base.name };
  const target = fresh && fetchTarget(base);
  if (target) return { base: target.name, fetchFrom: target.remote };
  return { base: base.remote ? `refs/remotes/${base.remote}/${base.name}` : `refs/heads/${base.name}` };
}
