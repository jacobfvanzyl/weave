/// <reference types="bun" />
// Check the actual offline artifact. No Weave or T3 profile, live endpoint or server.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, webkit } from 'playwright-core';
import { layouts, samples } from './samples';
import { scenes } from './scenes';
import { checkpoints } from './actions';
import { destinationCheckpoints } from './destination-checks';
import { publication, visualCheckpoints } from './visual-checks';

const dir = Bun.argv[2];
assert(dir, 'Pass the directory containing review.html');
const url = pathToFileURL(resolve(dir, 'review.html')).href;
const expectDestinations = Bun.argv.includes('--destinations');
const expectVisuals = Bun.argv.includes('--visuals');
const expectActions = Bun.argv.includes('--actions') || expectDestinations || expectVisuals;
const scratch = mkdtempSync(join(tmpdir(), 'parity-review-'));
try {
  for (const [engine, width, height, colorScheme] of [[chromium, 1280, 920, 'dark'], [webkit, 375, 800, 'light']] as const) {
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ viewport:{ width, height }, colorScheme, serviceWorkers:'block' });
      // WebKit's offline emulation can reject the initial file: navigation itself.
      await context.route(/^https?:/, (route) => route.abort());
      const page = await context.newPage();
      const failures: string[] = [];
      page.on('pageerror', (e) => failures.push(e.message));
      page.on('request', (r) => {
        if (!r.url().startsWith('file:') && !r.url().startsWith('data:')) failures.push('Unexpected request');
      });
      const button = (name: string) => page.getByRole('button', { name, exact:true }).first();
      const fits = async (name: string) => {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert(overflow <= 1, name + ' overflows ' + width + ' by ' + overflow);
        assert.deepEqual(failures, []);
        if (process.env.PARITY_SCREENSHOTS) await page.screenshot({
          path: join(process.env.PARITY_SCREENSHOTS, width + '-' + name + '.png'), fullPage:true,
        });
      };
      page.setDefaultTimeout(15_000);
      await page.goto(url);
      await page.locator('.bar').first().waitFor();
      await fits('overview');
      const actions = button('Reply actions');
      if (expectActions) assert.equal(await actions.count(), 1, 'Missing Weave action evidence');
      if (await actions.count()) {
        await actions.click();
        const picker = page.getByLabel('Reply action', { exact: true });
        const options = await picker.locator('option').allTextContents();
        const expanded = expectDestinations || options.includes(destinationCheckpoints[0].title);
        const visuals = expectVisuals || options.includes(visualCheckpoints[0].title);
        const expected = [...checkpoints, ...(expanded ? destinationCheckpoints : []),
          ...(visuals ? visualCheckpoints : [])];
        assert.deepEqual(options, expected.map(({ title }) => title));
        assert.deepEqual(await picker.locator('option').evaluateAll((items) =>
          (items as HTMLOptionElement[]).map((item) => item.value)), expected.map(({ id }) => id));
        const zoom = page.getByLabel('Zoom', { exact: true });
        for (const scale of await zoom.count() ? ['0', '1'] : ['0']) {
          if (await zoom.count()) await zoom.selectOption(scale);
          for (const renderer of ['Chromium', 'WebKit']) {
            await page.getByLabel('Weave engine').selectOption({ label: renderer });
            for (const label of options) {
              await picker.selectOption({ label });
              const names = await page.locator('figure img').evaluateAll(async (images) =>
                Promise.all((images as HTMLImageElement[]).map(async (img) => { await img.decode(); return img.alt; })));
              assert.deepEqual(names, ['Keyboard', 'Touch'].map((device) =>
                [device, renderer, scale === '1' ? '+1 zoom' : 'Actual size', label].join(' · ')));
            }
          }
        }
        await picker.selectOption('replayed-jump');
        await fits('actions');
        await button('M04').click();
        await button('Action · Jump after replay').click();
        assert.equal(await picker.inputValue(), 'replayed-jump');
        if (expanded) {
          await picker.selectOption('git-file');
          await fits('destinations');
          await button('M21').click();
          await button('Action · Open the current file from Git').click();
          assert.equal(await picker.inputValue(), 'git-file');
          await page.waitForURL('**#actions/git-file');
          // Phase 3 archives predate Pi and describe their actual Host permission.
          if (visuals) {
            await picker.selectOption('permission');
            assert.equal(await page.getByText(/current Working Tree grant/).count(), 1);
          }
        }
        if (visuals) {
          await picker.selectOption('visual-revised');
          await fits('visuals');
          await button('V19').click();
          await button('Action · Read an earlier revision').click();
          assert.equal(await picker.inputValue(), 'visual-previous');
          await page.waitForURL('**#actions/visual-previous');
        }
        await button('Overview').click();
      }
      await page.getByText('Recommended delivery order', { exact:true }).click();
      await button('Review 13 cases').click();
      await page.getByLabel('Search ID, behavior or file').fill('S34');
      assert.equal(await page.locator('article').count(), 1);
      await page.getByLabel('Search ID, behavior or file').fill('P01');
      assert.equal(await page.locator('article').count(), 0);
      await button('Clear').click();
      await button('Compare').click();
      await fits('compare');
      const widthPicker = page.getByLabel('Width and theme');
      assert.equal(await widthPicker.inputValue(), width < 760 ? 'narrow' : 'wide');
      // Decode every capture through the actual selectors, including intermediate stream
      // states and WebKit output. The index width check alone cannot detect a damaged PNG.
      const scalePicker = page.getByLabel('Zoom', { exact: true });
      const extra = expectVisuals || await page.locator('option[value="published"]').count() ? [publication] : [];
      const scales = await scalePicker.count() ? ['0', '1'] : ['0'];
      for (const scale of scales) for (const layout of layouts) for (const engine of ['1','2']) {
        if (scales.length > 1) await scalePicker.selectOption(scale);
        await widthPicker.selectOption(layout.name);
        await page.getByLabel('Weave engine').selectOption(engine);
        for (const item of [...scenes,...extra,...samples]) {
          await page.getByLabel('Example', { exact:true }).selectOption(item.id);
          assert.deepEqual(failures, [], item.id);
          if (item.id === 'published') assert.equal(await page.getByText(/scripted revision read/).count(), 1);
          const stages = 'stages' in item ? item.stages :
            item.steps.map((_, i) => i + 1 === item.steps.length ? 'Complete' : 'Chunk ' + (i + 1));
          for (const stage of stages) {
            if (stages.length > 1) await button(stage).click();
            const valid = await page.locator('figure img').evaluateAll(async (imgs, expected) => {
              const images = imgs as HTMLImageElement[];
              await Promise.all(images.map((img) => img.decode()));
              return images.length === 2 && images.every((img) =>
                Math.abs(img.naturalWidth - expected.width) <= (expected.tick ? 1 : 0)
                && img.alt.includes(' · +1 zoom') === expected.tick && img.alt.endsWith(' · ' + expected.stage));
            }, { width:layout.width + 24, stage, tick: scale === '1' });
            assert(valid, [item.id, stage, layout.name, engine, scale].join(' '));
          }
        }
      }
      await page.getByLabel('Example', { exact:true }).selectOption('turn');
      await button('Expanded').click();
      await fits('turn');
      await page.locator('.shot').first().click();
      await page.getByRole('dialog').waitFor();
      await button('Close').click();
      await button('T09').click();
      assert.equal(await page.locator('article').count(), 1);
      await page.getByText('Review · Unchecked', { exact: true }).click();
      await page.getByLabel('Result for T09').selectOption('Blocked');
      await page.locator('textarea').fill('A local <example> & proof');
      await page.getByText(/pinned references$/).first().click();
      assert(await page.locator('article a[href^="https://github.com/"]').count() >= 2);
      await fits('cases');
      await page.locator('summary').first().click();
      await page.getByLabel(/^Weave build, .*settings$/).fill('Synthetic review');
      const downloading = page.waitForEvent('download');
      await button('Export JSON').click();
      const file = join(scratch, 'export.json');
      await (await downloading).saveAs(file);
      const exported = await Bun.file(file).json();
      assert.equal(exported.entries.T09.verdict, 'Blocked');
      assert.equal(exported.entries.T09.note, 'A local <example> & proof');
      assert.match(exported.candidate, /^[a-f0-9]{40}$/);
      await page.reload();
      await page.getByText('Review · Blocked', { exact: true }).waitFor();
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      const picker = page.locator('input[type=file]');
      await picker.setInputFiles({
        name:'elsewhere.json', mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({ ...exported, candidate:'different build' })),
      });
      await page.getByText(/different baseline/).waitFor({ state:'attached' });
      await page.getByText('Review · Unchecked', { exact:true }).waitFor();
      await picker.setInputFiles(file);
      await page.getByText('Review · Blocked', { exact: true }).waitFor();
      await button('Clear').click();
      await page.getByLabel('Assessment').selectOption('Gap');
      await page.getByLabel('Search ID, behavior or file').fill('quota-absent-word');
      assert.equal(await page.locator('article').count(), 0);
      await button('Agent trials').click();
      assert.equal(await page.locator('article').count(), 9);
      await page.getByText('Review · Unchecked', { exact:true }).first().click();
      await page.getByLabel('Result for Eval 1', { exact:true }).selectOption('Intentional');
      await page.reload();
      await page.getByText('Review · Intentional', { exact:true }).waitFor();
      await fits('trials');
      await button('Test runs').click();
      await page.getByText(/cited T3 test files/).waitFor();
      await page.getByText(/cited Weave test files/).waitFor();
      await fits('runs');
      console.log(engine.name(), width, 'offline inspection and review round-trip passed');
    } finally {
      await browser.close();
    }
  }
} finally {
  rmSync(scratch, { recursive:true, force:true });
}
