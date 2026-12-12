// @vitest-environment node
/// <reference types="bun" />
// The app's Host store making, using and removing a git worktree on a real dev Host, reached
// through a dev Dispatcher it joined (`testing/dev-dispatcher.ts`). Skipped unless the debug
// `weave` and fake agent are built.
import { mkdir } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostConnection } from './connection';
import type { HostStore } from './host-store';
import { devStore, startDevDispatcher, type DevDispatcher } from './testing/dev-dispatcher';
import { devHostAvailable, startDevHost, unixConnector, type DevHost } from './testing/dev-host';

const waitFor = async <T,>(find: () => T | undefined, what: string, ms = 15_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(20);
  }
};

/** Git as the person runs it, away from the configuration of whoever runs the tests. */
const git = (dir: string, ...args: string[]) => {
  const run = Bun.spawnSync(['git', '-C', dir, ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (!run.success) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
};

describe.skipIf(!devHostAvailable())('worktrees through the Host store with a dev Host', () => {
  let host: DevHost;
  let local: HostConnection;
  let store: HostStore;
  let repo: string;
  let dispatcher: DevDispatcher;

  beforeAll(async () => {
    [dispatcher, host] = await Promise.all([startDevDispatcher(), startDevHost()]);
    await dispatcher.join(host, 'studio');
    const made = join(dirname(host.cwd), 'code', 'weave');
    await mkdir(made, { recursive: true });
    git(made, 'init', '-q', '-b', 'main');
    await Bun.write(join(made, 'README.md'), 'weave\n');
    git(made, 'add', 'README.md');
    git(made, 'commit', '-q', '-m', 'init');
    // As the Host gives it, symlinks resolved.
    repo = realpathSync(made);

    local = await HostConnection.connect({
      connector: unixConnector(host.socket),
      client: { name: 'weave-app-test', version: '0' },
      credentials: { method: 'local' },
      onEvent: () => {},
    });
    ({ store } = devStore());
    await store.start();
    await store.actions.pairDispatcher({ url: dispatcher.url, code: await dispatcher.offer(), name: 'Test iPad' });
  }, 60_000);

  afterAll(async () => {
    store?.stop();
    local?.close();
    await host?.stop();
    await dispatcher?.stop();
  });

  it('makes a worktree beside the repository, starts a thread in it, and removes it', async () => {
    const [paired] = store.snapshot().hosts;
    expect(paired).toMatchObject({ status: 'connected', canWorktree: true, canListBases: true });
    const hostId = paired.id;
    expect(await store.actions.listWorktrees({ hostId, path: host.cwd })).toBeUndefined();
    const listed = await store.actions.listWorktrees({ hostId, path: repo });
    expect(listed).toEqual({
      repo,
      defaultBranch: 'main',
      worktrees: [{ path: repo, branch: 'main', head: git(repo, 'rev-parse', 'HEAD'), primary: true, changes: false, threads: [] }],
    });

    const path = await store.actions.createWorktree({ hostId, repo, branch: 'feature/auth' });
    expect(path).toBe(`${repo}.feature-auth`);
    await expect(store.actions.createWorktree({ hostId, repo, branch: 'feature/auth' })).rejects.toThrow(/checked out/);
    await store.actions.createThread({ hostId, cwd: path, agentId: 'fake' });
    const thread = await waitFor(
      () => store.snapshot().threads.find((summary) => summary.cwd === path),
      'the thread in the worktree',
    );
    expect(thread.git).toEqual({ repo, worktree: path, branch: 'feature/auth' });

    const removal = await store.actions.removeWorktree({ hostId, path });
    expect(removal).toEqual({ outcome: 'removed', branch: 'feature/auth', branchDeleted: true });
    expect(existsSync(path)).toBe(false);
    expect(git(repo, 'branch', '--list', 'feature/auth')).toBe('');
  });

  it('finds a remote base and starts from its fresh tip while preserving the dirty checkout', async () => {
    const [{ id: hostId }] = store.snapshot().hosts;
    const remote = join(dirname(repo), 'upstream');
    git(repo, 'clone', '-q', repo, remote);
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'fetch', '-q', 'origin');
    const localTip = git(repo, 'rev-parse', 'HEAD');
    await Bun.write(join(remote, 'README.md'), 'new upstream version\n');
    git(remote, 'commit', '-q', '-am', 'upstream only');
    const upstreamTip = git(remote, 'rev-parse', 'HEAD');
    expect(upstreamTip).not.toEqual(localTip);
    const text = 'local edits\n';
    await Bun.write(join(repo, 'README.md'), text);
    const bases = await store.actions.listWorktreeBases?.({ hostId, repo, query: 'origin/main' });
    expect(bases).toMatchObject({ hasOrigin: true, branches: [{ name: 'main', remote: 'origin', head: localTip }] });
    expect(git(repo, 'rev-parse', 'origin/main')).toEqual(localTip);
    const request = { hostId, repo, startFromOrigin: true, branch: 'feature/latest' };
    await expect(store.actions.createWorktree({ ...request, base: 'gone' })).rejects.toThrow(/origin/);
    expect(existsSync(`${repo}.feature-latest`)).toBe(false);
    const path = await store.actions.createWorktree({ ...request, base: 'main' });
    expect(git(path, 'rev-parse', 'HEAD')).toEqual(upstreamTip);
    expect(git(repo, 'rev-parse', 'HEAD')).toEqual(localTip);
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(await Bun.file(join(repo, 'README.md')).text()).toBe(text);
    expect(git(repo, 'for-each-ref', 'refs/weave/worktree-base/')).toBe('');
    const created = await store.actions.createThread({ hostId, cwd: path, agentId: 'fake' });
    expect(created?.sessionKey).toBe(`${hostId}:${path}`);
    await waitFor(() => store.snapshot().threads.some((thread) => thread.cwd === path && thread.git?.branch === request.branch), 'the fresh worktree’s thread');
    expect(await store.actions.removeWorktree({ hostId, path })).toMatchObject({ outcome: 'removed' });
  });
});
