/// <reference types="bun" />
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const nightly = '5637ac704f4a8fd40232386e75d41b4171fc63e8';

// Only run upstream code in a dedicated checkout. No installed T3 process or profile is required.
export function reference() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { checkout: { type: 'string' }, out: { type: 'string' }, suite: { type: 'string' }, tick: { type: 'boolean' } },
  });
  assert(values.checkout && values.out, 'Pass --checkout <disposable T3 repo> and --out <directory>');
  const repo = resolve(values.checkout);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: repo });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString().trim();
  };
  assert.equal(git('rev-parse', 'HEAD'), nightly, 'Unexpected T3 revision');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Use an unmodified T3 checkout');
  const { T3CODE_PORT, VITE_HTTP_URL, VITE_WS_URL, ...env } = process.env;
  return { repo, out: resolve(values.out), suite: values.suite, tick: values.tick, git, env, web: join(repo, 'apps/web') };
}
