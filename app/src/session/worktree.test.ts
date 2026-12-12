import { beforeEach, describe, expect, it } from 'vitest';
import { automaticBranch, baseRequest, branchProblem, initialBase, inside, saveWorktreeSettings, worktreePreview, worktreeSettings } from './worktree';

const project = {
  repo: '/code/loom',
  worktrees: [
    { path: '/code/loom', primary: true, branch: 'main', changes: true, threads: [] },
    { path: '/code/loom/build', primary: false, branch: 'old', changes: false, threads: [] },
  ],
};

describe('Git worktree choices', () => {
  beforeEach(() => localStorage.clear());

  it('starts locally by default and stores origin and checkout choices independently of branch names', () => {
    expect(worktreeSettings()).toEqual({ useWorktree: false, fromOrigin: true });
    saveWorktreeSettings({ useWorktree: true, fromOrigin: false });
    expect(worktreeSettings()).toEqual({ useWorktree: true, fromOrigin: false });
    localStorage.setItem('weave.worktrees', '{');
    expect(worktreeSettings()).toEqual({ useWorktree: false, fromOrigin: true });
  });

  it('uses the deepest containing checkout, never a directory with a similar name', () => {
    expect(inside(project, '/code/loom/build/subdir')?.branch).toBe('old');
    expect(inside(project, '/code/loom/building')?.branch).toBe('main');
    expect(inside(project, '/code/loom2')).toBeUndefined();
  });

  it('uses the advertised default, falling back to the primary branch or HEAD', () => {
    const trunk = { ...project, defaultBranch: 'trunk' };
    expect(initialBase(trunk, { hasOrigin: true, branches: [{ name: 'trunk', head: '1234567' }] })).toEqual({ name: 'trunk' });
    expect(initialBase(trunk, { hasOrigin: true, branches: [{ name: 'trunk', head: '1234567', remote: 'origin' }] }))
      .toEqual({ name: 'trunk', remote: 'origin' });
    expect(initialBase(trunk)).toEqual({ name: 'main' });
    expect(initialBase(project)).toEqual({ name: 'main' });
    expect(initialBase({ repo: project.repo, worktrees: [] })).toEqual({ name: 'HEAD', revision: true });
  });

  it('distinguishes an explicit fetch, the local branch, a cached remote, and a revision', () => {
    expect(baseRequest({ name: 'main' }, true)).toEqual({ base: 'main', startFromOrigin: true });
    expect(baseRequest({ name: 'feature/theme' }, false)).toEqual({ base: 'refs/heads/feature/theme' });
    expect(baseRequest({ name: 'main', remote: 'origin' }, false)).toEqual({ base: 'refs/remotes/origin/main' });
    expect(baseRequest({ name: 'main', remote: 'upstream' }, true)).toEqual({ base: 'refs/remotes/upstream/main' });
    expect(baseRequest({ name: 'f202fdf', revision: true }, true)).toEqual({ base: 'f202fdf' });
  });

  it('generates distinct names without exposing a prompt and previews the Host’s worktrunk layout', () => {
    const names = Array.from({ length: 10 }, automaticBranch);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^weave\/[a-f0-9]+$/);
      expect(branchProblem(name, [])).toBeUndefined();
    }
    expect(worktreePreview('/code/loom', 'feat/keyboard/nav')).toBe('/code/loom.feat-keyboard-nav');
    expect(branchProblem('feature/écran', project.worktrees)).toBeUndefined();
    expect(branchProblem('main', project.worktrees)).toMatch(/already checked out/);
  });

  it.each(['', 'a b', '/', '-a', 'a/', 'a..b', 'a//b', '.a', 'a/.b', 'a.lock', 'a.lock/b', 'a.', 'a\\b', 'a[', 'a:b', 'a?b', 'a*b', 'a~b', 'a^', 'HEAD', 'a@{b'])('rejects %j as a branch', (name) => {
    expect(branchProblem(name, [])).toBeDefined();
  });
});
