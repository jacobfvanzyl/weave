/// <reference types="bun" />
// Optional. Supply a disposable, pinned T3 checkout with its own frozen dependencies.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { reference, nightly } from './reference';
import { checkReply } from './inspect.js';
import { tickLayouts, tickScale } from './zoom';
import { layouts, samples } from './samples';
import { corpus, type Reply, type Timeline } from './corpus';
import { scenes } from './scenes';

const { web, out: root, env, suite, tick } = reference();
assert(!suite, 'Use suites.ts for --suite');
const scale = tick ? tickScale : 1;
const out = join(root, tick ? 't3-chromium-tick' : 't3-chromium');
const vp = join(web, 'node_modules/.bin/vp');
assert(await Bun.file(vp).exists(), 'Install the reference checkout dependencies first');
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(web, 'src/weave-probe-'));
const name = 'replies.browser.test.tsx';
const chat = join(web, 'src/components/chat');
const probe = basename(dir) + '.browser.test.tsx';
const config = join(web, basename(dir) + '.config.ts');
let configured = false;
let created = false;
try {
  for (const file of ['inspect.js', 'samples.ts', 'scenes.ts', 't3-fixture.tsx']) {
    copyFileSync(join(import.meta.dir, file), join(dir, file === 't3-fixture.tsx' ? name : file));
  }
  if (tick) {
    // Keep the upstream configuration and fixtures intact. The temporary sibling
    // config shares its directory so that imports and paths resolve as in T3.
    const upstream = readFileSync(join(web, 'vite.config.ts'), 'utf8');
    const provider = 'provider: playwright()';
    assert.equal(upstream.split(provider).length, 2, 'Unexpected T3 browser provider');
    writeFileSync(config, upstream.replace(provider,
      'provider: playwright({ contextOptions: { deviceScaleFactor: ' + scale + ' } })'), { flag: 'wx' });
    configured = true;
    copyFileSync(join(dir, 'samples.ts'), join(dir, 'inputs.ts'));
    writeFileSync(join(dir, 'samples.ts'), "export { samples } from './inputs';\nexport const layouts = " + JSON.stringify(tickLayouts) + ' as const;\n');
  }
  const timeline = readFileSync(join(chat, 'MessagesTimeline.browser.test.tsx'), 'utf8');
  const start = timeline.indexOf('it("opens Edit on the first destination prompt');
  assert(start > 0 && start < timeline.length / 2, 'Unexpected timeline fixture');
  const setup = timeline.slice(0, start);
  const sceneTests = readFileSync(join(import.meta.dir, 't3-scenes.tsx'), 'utf8');
  writeFileSync(join(chat, probe), setup + sceneTests.replaceAll('/PROBE/', '/' + basename(dir) + '/'), { flag: 'wx' });
  created = true;
  const child = Bun.spawn([vp, 'test', 'run', ...(tick ? ['--config', config] : []), 'src/' + basename(dir) + '/' + name, 'src/components/chat/' + probe,
    '--maxWorkers=1',
    '--browser.connectTimeout=300000', '--reporter=verbose', '--no-color'], {
    cwd: web, env, stdout: 'pipe', stderr: 'inherit',
  });
  const log = await new Response(child.stdout).text();
  const code = await child.exited;
  const results: Reply[] = [];
  const timelines: Timeline[] = [];
  const images = new Set<string>();
  for (const line of log.split('\n')) {
    const image = line.match(/PARITY_PNG ([a-z0-9-]+) ([a-zA-Z0-9+/=]+)/);
    const row = line.match(/PARITY_JSON (\{.+\})/);
    const scene = line.match(/PARITY_SCENE (\{.+\})/);
    if (image) {
      const png = Buffer.from(image[2], 'base64');
      assert.equal(png.subarray(1, 4).toString(), 'PNG');
      const layout = layouts.find((item) => image[1].startsWith(item.name + '-'));
      assert(layout && Math.abs(png.readUInt32BE(16) - layout.width - 24) <= (tick ? 1 : 0),
        'Unexpected width for ' + image[1] + ' at ' + scale + ' (' + png.readUInt32BE(16) + ' px)');
      await Bun.write(join(out, image[1] + '.png'), png);
      images.add(image[1]);
    } else if (row) results.push(JSON.parse(row[1]));
    else if (scene) timelines.push(JSON.parse(scene[1]));
    else if (line.trim() && !line.startsWith('stdout | src/')) console.log(line.slice(0, 400));
  }
  assert.equal(code, 0, 'T3 browser test failed');
  const failures: string[] = [];
  for (const layout of layouts) for (const sample of samples) {
    const key = layout.name + '-' + sample.id;
    const result = results.find((r) => r.key === key);
    assert(result && images.has(key), 'No reference capture for ' + key);
    assert.equal(result.stages.length, sample.steps.length - 1);
    for (let i = 1; i < sample.steps.length; i++) assert(images.has(key + '-step' + i));
    failures.push(...checkReply(sample.id, result).map((message) => key + ' ' + message));
  }
  assert.equal(results.length, layouts.length * samples.length);
  for (const layout of layouts) for (const scene of scenes) for (const index of scene.stages.keys()) {
    const key = layout.name + '-' + scene.id + '-' + index;
    assert(images.has(key) && timelines.some((row) => row.key === key), 'Missing scene ' + key);
  }
  await Bun.write(join(out, 'results.json'), JSON.stringify({ nightly, corpus, engine: 'chromium', scale, results, timelines, failures }, null, 2));
  console.log('T3', results.length, 'renders and replays in', out);
  assert.deepEqual(failures, []);
} finally {
  if (configured) rmSync(config);
  if (created) rmSync(join(chat, probe), { force: true });
  rmSync(dir, { recursive: true, force: true });
}
