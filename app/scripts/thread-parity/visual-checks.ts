import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { chart, checkScene } from './scenes';
import { inspectReply } from './inspect.js';
import type { drawVisual, Stage } from './visual-fixture';

declare global {
  interface Window { drawVisual: typeof drawVisual; reads: number[] }
}

export const visualCorpus = ['visual-checks.ts', 'visual-fixture.tsx', 'scenes.ts']
  .reduce((hash, file) => hash.update(readFileSync(join(import.meta.dir, file))), createHash('sha256')).digest('hex');

export const publication = { id: 'published', title: 'A Thread publication in both apps', stages: ['Folded', 'Expanded'] };

/** Reuse the pinned T3 observation. The original Weave control proves that a
 * similar-looking ACP result has no publishing authority. */
export async function comparePublication(page: Page, out: string, name: string, width: number, dark: boolean) {
  await page.setViewportSize({ width: width + 24, height: 650 });
  await page.evaluate(dark => window.drawVisual('paired', dark), dark);
  const main = page.locator('body > main');
  const frame = main.locator('iframe');
  await frame.contentFrame().getByText('18 min').waitFor();
  const pairs = [];
  for (const [index, stage] of publication.stages.entries()) {
    if (stage === 'Expanded') await main.getByRole('button', { name: /^Worked for/ }).first().press('Enter');
    const key = name + '-published-' + index;
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    });
    const state = await main.evaluate(inspectReply);
    checkScene('visual', stage, state.text);
    assert.equal(state.text.split(chart.answer).length, 2, 'The final conclusion must be readable exactly once');
    assert.equal(state.counts.iframe, 1);
    assert(!state.counts.script && state.overflow <= 1, key);
    assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
    assert((await frame.boundingBox())!.height > chart.reference.height);
    const png = await main.screenshot({ path: join(out, key + '.png'), animations: 'disabled' });
    pairs.push({ key, state, digest: createHash('sha256').update(png).digest('hex') });
  }
  return pairs;
}

// Each still comes from the checks below. A still only documents the named
// observation. The linked reference cases can cover more than one scenario.
export const visualCheckpoints = [
  { id: 'visual-running', title: 'Publish during a turn', cases: ['V12', 'V13'], detail: 'Show a typed publication while its tool is still running. Check the title, conclusion and three rows.' },
  { id: 'visual-original', title: 'Fold around a Visual', cases: ['T09', 'V13'], detail: 'Keep one summary above the original comparison and leave the Visual at its original position.' },
  { id: 'visual-expanded-work', title: 'Reveal the work around a page', cases: ['T09', 'V13'], detail: 'Expand the summary. Find the steps before and after the chart in their original order.' },
  { id: 'visual-revised', title: 'Update in place', cases: ['V11', 'V19'], detail: 'Change C to 21 minutes. The selector reads Latest · v2. Check the revised conclusion and the second control.' },
  { id: 'visual-previous', title: 'Read an earlier revision', cases: ['V19'], detail: 'Use the selector to return to v1. The page and conclusion must agree. B took 18 minutes.' },
  { id: 'visual-changed', title: 'Convert units and grow the page', cases: ['V14', 'V15', 'V18'], detail: 'Convert to seconds and open Source. The frame grows to fit the additional text.' },
  { id: 'visual-consent', title: 'Ask before leaving', cases: ['V09', 'V18'], detail: 'Request Method by keyboard or touch. Check the destination, dismiss the prompt and make no network request.' },
  { id: 'visual-cached', title: 'Lose the link and change theme', cases: ['V10', 'V16', 'V20'], detail: 'Keep the previous verified copy and its local interaction state through a theme switch and reconnect.' },
  { id: 'visual-zoom', title: 'Enlarge the page', cases: ['V17'], detail: 'Check 125%, reach both zoom limits, interact at 200%, reset and dismiss. Retain the original inline state.' },
  { id: 'visual-resized', title: 'Fit a new width', cases: ['V14', 'V15', 'V20'], detail: 'Exercise the phone landscape viewport and nine desktop widths. Measure the fitted frame and keep the seconds control.' },
  { id: 'visual-replay', title: 'Reopen the journal', cases: ['V16', 'V19'], detail: 'Remount the thread from a replay. Read the latest publication again without persisting transient interactions.' },
  { id: 'visual-unavailable', title: 'Keep the answer after a read failure', cases: ['V19', 'V20'], detail: 'Withhold the requested bytes. Offer retry while connected and show no frame for an earlier page.' },
  { id: 'visual-text', title: 'Read the text alternative', cases: ['V12', 'V20'], detail: 'Open without a viewer. Read the latest values and units with no dead expand action.' },
];

export async function checkVisuals(page: Page, out: string, touch: boolean) {
  const key = touch ? 'touch' : 'keyboard';
  const pictures: Record<string, string> = {};
  const figure = page.locator('figure[data-slot="visual"]');
  const slot = figure.locator('iframe');
  const frame = slot.contentFrame();
  const open = figure.getByRole('button', { name: 'Expand ' + chart.reference.title });
  const dialog = page.getByRole('dialog');
  const picker = figure.getByRole('combobox');
  const work = page.locator('[data-slot="work-log"] > button');
  const viewport = page.viewportSize()!;
  async function settle() {
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    });
  }
  async function draw(stage: Stage, dark = !touch) {
    console.log(key, stage);
    await page.evaluate(({ stage, dark }) => window.drawVisual(stage, dark), { stage, dark });
    await figure.waitFor();
    await settle();
  }
  const press = async (locator: Locator) => touch ? locator.tap() : locator.press('Enter');
  const capture = async (id: string) => {
    await settle();
    const name = key + '-visual-' + id;
    const overflow = await page.evaluate(() => Math.max(...[document.documentElement,
      ...document.querySelectorAll<HTMLElement>('[data-slot=visual], [role=dialog]')].map(e => e.scrollWidth - e.clientWidth)));
    assert(overflow <= 1, name + ' overflow ' + overflow);
    const png = await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
    pictures[name] = createHash('sha256').update(png).digest('hex');
  };
  await draw('running');
  await frame.getByText('18 min', { exact: false }).first().waitFor();
  await capture('running');
  await draw('original');
  assert.equal(await figure.count(), 1);
  assert.equal(await slot.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await slot.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await slot.getAttribute('src'), './assets/visual.html');
  assert((await figure.innerText()).includes(chart.answer));
  assert.equal(await frame.getByRole('heading', { name: chart.reference.title }).count(), 0,
    'A leading heading that exactly matches the caption appears twice');
  await capture('original');
  assert.equal(await work.count(), 1);
  assert.equal(await page.locator('[data-slot="work-log-steps"]').count(), 0);
  for (const toggle of await work.all()) {
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await press(toggle);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  }
  assert.deepEqual(await page.locator('[data-slot="work-log"], [data-slot="visual"]')
    .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-slot'))), ['work-log', 'visual', 'work-log']);
  await capture('expanded-work');
  for (const toggle of await work.all()) await press(toggle);
  await draw('revised');
  await frame.getByText('21 min', { exact: true }).waitFor();
  await capture('revised');
  assert.equal(await picker.inputValue(), '2');
  await picker.selectOption('1');
  await frame.getByText('18 min', { exact: false }).first().waitFor();
  await figure.getByText(chart.answer).waitFor();
  await capture('previous');
  await picker.selectOption('2');
  const seconds = frame.getByRole('button', { name: 'Seconds' });
  await press(seconds);
  await frame.getByText('1260 s', { exact: true }).waitFor();
  const before = await slot.boundingBox();
  const summary = frame.locator('summary');
  await press(summary);
  const link = frame.getByRole('link', { name: 'Method' });
  await link.waitFor();
  await settle();
  assert((await slot.boundingBox())!.height > before!.height, 'frame did not grow');
  await capture('changed');
  await press(link);
  await page.getByRole('alertdialog').getByText(/https:\/\/example\.invalid\/sample/).waitFor();
  await capture('consent');
  await press(page.getByRole('button', { name: "Don't open" }));
  await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  await press(summary);
  const bootCount = () => page.evaluate(() => performance.getEntriesByName(new URL('./assets/visual.html', location.href).href).length);
  const count = await bootCount();
  const ink = () => frame.locator('body').evaluate(el => getComputedStyle(el).color);
  const initialInk = await ink();
  await draw('cached', touch);
  await figure.getByText('Offline copy').waitFor();
  await frame.getByText('1260 s').waitFor();
  assert.notEqual(await ink(), initialInk);
  await capture('cached');
  await draw('revised');
  await figure.getByText('Offline copy').waitFor({ state: 'detached' });
  await frame.getByText('1260 s').waitFor();
  assert.equal(await bootCount(), count, 'reloaded on reconnect');
  await press(open);
  const large = dialog.locator('iframe').contentFrame();
  await large.getByText('21 min', { exact: true }).waitFor();
  const plus = dialog.getByRole('button', { name: 'Zoom in' });
  const minus = dialog.getByRole('button', { name: 'Zoom out' });
  const reset = dialog.getByRole('button', { name: 'Reset zoom' });
  const height = async () => {
    await settle();
    const fitted = await dialog.locator('iframe').boundingBox();
    const last = await large.getByText('21 min', { exact: true }).boundingBox();
    assert(fitted && last && last.x + last.width <= fitted.x + fitted.width + 2, 'Last label outside the page');
    assert(fitted.x >= 0 && fitted.x + fitted.width <= viewport.width + 1, 'Page wider than dialog');
    return fitted.height;
  };
  const size = await height();
  await press(plus);
  assert.equal(await reset.innerText(), '125%');
  assert(await height() > 1.18 * size, 'Zoom must actually enlarge the chart');
  await capture('zoom');
  for (let i = 0; i < 3; i++) await press(plus);
  assert(await plus.isDisabled());
  assert.equal(await reset.innerText(), '200%');
  assert(await height() >= 1.9 * size);
  await press(large.getByRole('button', { name: 'Seconds' }));
  await large.getByText('1260 s', { exact: true }).waitFor();
  await press(large.getByRole('button', { name: 'Minutes' }));
  for (let i = 0; i < 6; i++) await press(minus);
  assert(await minus.isDisabled());
  assert.equal(await reset.innerText(), '50%');
  assert(await height() < 0.6 * size);
  await press(reset);
  assert.equal(await reset.innerText(), '100%');
  assert(Math.abs(await height() - size) <= 2);
  if (touch) await dialog.getByRole('button', { name: /close/i }).tap();
  else await large.getByRole('button', { name: 'Seconds' }).press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  if (!touch) await page.waitForFunction(() => document.activeElement?.getAttribute('title') === 'Expand Visual');
  await frame.getByText('1260 s').waitFor();
  for (const width of touch ? [844, 390] : [320, 375, 430, 520, 640, 728, 860, 1000, 1144]) {
    await page.setViewportSize({ width, height: touch && width === 844 ? 390 : 820 });
    await settle();
    const content = await frame.locator('body').evaluate(el => ({
      width: el.scrollWidth, available: innerWidth, height: el.scrollHeight, fitted: innerHeight,
    }));
    assert(content.width <= content.available + 1 && Math.abs(content.height - content.fitted) <= 2,
      key + ' ' + width + ' ' + JSON.stringify(content));
    await frame.getByText('1260 s').waitFor();
    if (width === 844 || width === 320) await capture('resized');
  }
  await page.setViewportSize(viewport);
  await draw('replay');
  await frame.getByText('21 min', { exact: true }).waitFor();
  await capture('replay');
  await draw('unavailable');
  await figure.getByText('Visual unavailable').waitFor();
  await figure.getByText(/C now takes 21/).waitFor();
  assert.equal(await slot.count(), 0);
  await capture('unavailable');
  const requests = await page.evaluate(() => window.reads.length);
  await press(figure.getByRole('button', { name: 'Retry Visual' }));
  await frame.getByText('21 min', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(n => window.reads.slice(n), requests), [2]);
  assert.equal(await figure.getByText('Visual unavailable').count(), 0);
  await draw('legacy');
  await figure.getByText(/C now takes 21/).waitFor();
  assert.equal(await slot.count(), 0);
  assert.equal(await open.count(), 0);
  await capture('text');
  assert.deepEqual(Object.keys(pictures), visualCheckpoints.map(step => key + '-' + step.id));
  return pictures;
}
