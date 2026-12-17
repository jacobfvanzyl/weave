/// <reference types="bun" />
// Run from app/. Build the actual reply component under the app's production CSP and styles.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, webkit } from 'playwright-core';
import { build } from 'vite';
import { checkReply, equalReplay, inspectReply } from './inspect.js';
import { tickLayouts, tickScale } from './zoom';
import { checkDestinations, destinationCorpus } from './destination-checks';
import { checkVisuals, comparePublication, visualCorpus } from './visual-checks';
import { checkActions } from './actions';
import { checkReading, checkWork } from './reading';
import { layouts, samples } from './samples';
import { actionCorpus, corpus } from './corpus';
import type { draw, drawThread } from './fixture';
import { checkScene, scenes } from './scenes';

declare global { interface Window { draw: typeof draw; drawThread: typeof drawThread } }

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    browser: { type: 'string', default: 'chromium' },
    out: { type: 'string' },
    sample: { type: 'string' },
    actions: { type: 'boolean' },
    destinations: { type: 'boolean' },
    visuals: { type: 'boolean' },
    tick: { type: 'boolean' },
  },
});
const engine = values.browser;
const scale = values.tick ? tickScale : 1;
assert([values.sample, values.actions, values.destinations, values.visuals].filter(Boolean).length <= 1,
  'Choose --actions, --destinations, --visuals or --sample');
assert(values.out, 'Pass --out <directory>');
assert(engine === 'chromium' || engine === 'webkit', 'Choose chromium or webkit.');
const selected = samples.filter((s) => !values.sample || s.id === values.sample);
assert(selected.length > 0, 'Unknown sample.');
const app = resolve(import.meta.dir, '../..');
const revision = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: app }).stdout.toString().trim();
const modified = Bun.spawnSync(['git', 'status', '--porcelain', '--', 'src', 'index.html', 'package.json',
  'bun.lock', 'vite.config.ts'], { cwd: app }).stdout.length > 0;
const suffix = values.visuals ? '-visuals' : values.destinations ? '-destinations' : values.actions ? '-actions' : values.sample ? '-' + values.sample : '';
const out = resolve(values.out, 'weave-' + engine + (values.tick ? '-tick' : '') + suffix);
mkdirSync(out, { recursive: true });
// A failed retry may have overwritten some pictures. Publish the index only on completion.
const indexFile = join(out, 'results.json');
rmSync(indexFile, { force: true });
const destinations = values.destinations ? { corpus: destinationCorpus, pictures: {} } : undefined;
const visuals = values.visuals ? { corpus: visualCorpus, pictures: {} } : undefined;
const fixture = visuals ? 'visual-fixture' : destinations ? 'destinations' : 'fixture';
const actions = values.actions ? { corpus: actionCorpus, pictures: {} } : undefined;
const dist = mkdtempSync(join(tmpdir(), 'weave-reply-'));
const results = [];
const timelines = [];
const failures: string[] = [];
const root = 'https://fixture.invalid/';
try {
  await build({
    root: app,
    logLevel: 'error',
    build: { outDir: dist, minify: false, reportCompressedSize: false },
    plugins: [{
      name: 'synthetic-reply',
      enforce: 'pre',
      transformIndexHtml: {
        order: 'pre',
        handler: (html) => html.replace('/src/main.tsx', '/scripts/thread-parity/' + fixture + '.tsx'),
      },
    }],
  });
  const assets = new Set(new Bun.Glob('assets/**/*').scanSync({ cwd: dist, onlyFiles: true }));
  const browser = await (engine === 'chromium' ? chromium : webkit).launch();
  try {
    for (const { name, width, dark } of values.tick ? tickLayouts : layouts) {
      const viewport = destinations || visuals
        ? { width: Math.round((dark ? 1040 : 390) / scale), height: Math.round((dark ? 820 : 844) / scale) }
        : { width: width + 24, height: 1100 };
      const context = await browser.newContext({
        viewport, deviceScaleFactor: scale, colorScheme: dark ? 'dark' : 'light',
        hasTouch: !!(values.actions || destinations || visuals) && name === 'narrow',
        reducedMotion: 'reduce', serviceWorkers: visuals ? 'allow' : 'block',
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      page.on('pageerror', (error) => failures.push(name + ' ' + error.message));
      await context.route('**/*', (route) => {
        const url = route.request().url();
        // WebKit sends even local object URLs through its network interceptor.
        if (destinations && url.startsWith('blob:' + root)) return route.continue();
        const file = url === root ? 'index.html' : url.slice(root.length);
        if (url.startsWith(root) && (url === root || assets.has(file))) {
          return route.fulfill({ path: join(dist, file) });
        }
        failures.push('Unexpected request outside the fixture ' + url);
        return route.abort();
      });
      await context.routeWebSocket('**/*', (ws) => {
        failures.push('Unexpected WebSocket');
        return ws.close();
      });
      // Two seconds into the recorded turn, for both the interactive and the read-only fixtures.
      await page.clock.setFixedTime(new Date('2026-11-12T11:40:23.867Z'));
      await page.goto(root);
      await page.waitForFunction(entry => typeof window[entry] === 'function',
        visuals ? 'drawVisual' as const : destinations ? 'drawDestinations' as const : 'draw' as const);
      assert(await page.locator('meta[http-equiv="Content-Security-Policy"]').count(), 'Missing production CSP');
      assert(Math.abs(await page.evaluate(() => devicePixelRatio) - scale) < 0.001, 'Unexpected page scale');
      if (visuals) {
        Object.assign(visuals.pictures, await checkVisuals(page, out, name === 'narrow'));
        timelines.push(...await comparePublication(page, out, name, width, dark));
        await context.close();
        continue;
      }
      if (destinations) {
        Object.assign(destinations.pictures, await checkDestinations(page, out, name === 'narrow'));
        await context.close();
        continue;
      }
      if (actions) {
        Object.assign(actions.pictures, await checkActions(page, out, name === 'narrow'));
        await context.close();
        continue;
      }
      const main = page.locator('main');
      for (const sample of selected) {
        const key = name + '-' + sample.id;
        const drawReply = async (id: string, chunks: string[], streaming: boolean) => {
          await page.evaluate(({ id, chunks, streaming, dark, prompt }) => window.draw(id, chunks, streaming, dark, prompt),
            { id, chunks, streaming, dark, prompt: Boolean(sample.user) });
          if (!streaming && sample.id === 'diagram') {
            await main.locator('svg').filter({ hasText: 'Draft' }).first().waitFor({ state: 'attached' });
          }
          if (!streaming && sample.id === 'broken-diagram') {
            await main.locator('[data-slot="mermaid-source"]').waitFor({ state: 'visible' });
          }
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          });
          return main.evaluate(inspectReply);
        };
        const stages = [];
        for (let i = 1; i < sample.steps.length; i++) {
          stages.push(await drawReply(key, sample.steps.slice(0, i), true));
          await main.screenshot({ path: join(out, key + '-step' + i + '.png'), animations: 'disabled' });
        }
        const final = await drawReply(key, sample.steps, false);
        await main.screenshot({ path: join(out, key + '.png'), animations: 'disabled' });
        const cold = await drawReply(key + '-cold', [sample.steps.join('')], false);
        const replay = equalReplay(final, cold);
        await checkReading(main, sample.id);
        if (sample.user) assert.equal(await main.locator('[data-slot="message-response"]').textContent(), sample.steps.join(''));
        const result = { key, stages, final, replay, ...(!replay ? { cold } : {}) };
        results.push(result);
        failures.push(...checkReply(sample.id, result).map((message) => key + ' ' + message));
        if (await page.title() !== 'Weave') failures.push(key + ' page title changed');
      }
      if (!values.sample) for (const { id, stages } of scenes) {
        for (const [index, stage] of stages.entries()) {
          const key = name + '-' + id + '-' + index;
          if (stage === 'Expanded') {
            await main.getByRole('button', { name: /^Worked for/ }).first().press('Enter');
          } else {
            await page.evaluate(({ id, stage, dark }) => window.drawThread(id, stage, dark), { id, stage, dark });
          }
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          });
          const state = await main.evaluate(inspectReply);
          await main.screenshot({ path: join(out, key + '.png'), animations: 'disabled' });
          checkScene(id, stage, state.text);
          if (id === 'turn') await checkWork(main, stage);
          assert(!state.counts.iframe && !state.counts.script && state.overflow <= 1, key);
          timelines.push({ key, state });
        }
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  rmSync(dist, { recursive: true, force: true });
}
await Bun.write(indexFile, JSON.stringify({ revision, modified, corpus, engine, scale, actions, destinations, visuals, results, timelines, failures }, null, 2));
console.log('Weave', engine, visuals ? 'Visuals' : destinations ? 'file, media and review destinations' : values.actions ? 'keyboard and touch actions' : results.length + ' renders and replays', 'in', out);
assert.deepEqual(failures, []);
