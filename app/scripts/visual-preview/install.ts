/// <reference types="bun" />
// Install the optional local Pi preview helper. No browser download, Node installer or PATH
// lookup at preview time. Uses the same fixed frame as the production bundle.
import { access, chmod, constants, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { visualTemplate } from '../visual-template';

const { values } = parseArgs({ options: {
  home: { type: 'string', default: homedir() },
  browser: { type: 'string' },
  bin: { type: 'string' },
  node: { type: 'string', default: Bun.which('node') ?? '' },
} });
if (values.bin != null && !values.bin.startsWith('/')) {
  throw Error('Provide an absolute path to the pilot bin directory with --bin.');
}
const target = resolve(values.bin ?? join(values.home, '.local/lib/weave'), 'visual-preview');
const node = values.node;
if (!node?.startsWith('/') || /\s/.test(node) || !values.browser?.startsWith('/')) {
  throw Error('Provide --browser /path/to/chromium and an absolute Node executable with --node.');
}
for (const path of [node, values.browser]) await access(path, constants.X_OK);
await mkdir(dirname(target), { recursive: true, mode: 0o700 });
const stage = await mkdtemp(target + '.install-');
try {
  const source = await readFile(join(import.meta.dir, 'preview.cjs'), 'utf8');
  await writeFile(join(stage, 'preview'), '#!' + node + '\n' + source);
  await chmod(join(stage, 'preview'), 0o700);
  await writeFile(join(stage, 'visual.html'), await visualTemplate());
  await writeFile(join(stage, 'browser.json'), JSON.stringify(values.browser));
  await cp(resolve(import.meta.dir, '../../node_modules/playwright-core'),
    join(stage, 'node_modules/playwright-core'), { recursive: true, dereference: true });
  const previous = stage + '.previous';
  const existing = await Bun.file(join(target, 'preview')).exists();
  if (existing) {
    const installed = await readFile(join(target, 'preview'), 'utf8');
    if (!installed.includes('// Weave Visual preview helper')) throw new Error('Unrecognized existing preview helper.');
    await rename(target, previous);
  }
  try {
    await rename(stage, target);
  } catch (error) {
    if (existing) await rename(previous, target);
    throw error;
  }
  if (existing) await rm(previous, { recursive: true });
} finally {
  await rm(stage, { recursive: true, force: true });
}
console.log('Installed', join(target, 'preview'));
