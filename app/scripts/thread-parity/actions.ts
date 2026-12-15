import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { samples } from './samples';

declare global {
  interface Window { copied: string[]; deny: boolean }
}

/** Isolate clipboard writes before the first action. Never read or overwrite the user's clipboard. */
export async function checkActions(page: Page, out: string, touch: boolean) {
  const main = page.locator('main');
  const name = touch ? 'touch' : 'keyboard';
  const activate = (control: Locator) => touch ? control.tap() : control.press('Enter');
  const button = (name: string) => main.getByRole('button', { name, exact: true });
  const capture = (id: string) => main.screenshot({ path: join(out, name + '-' + id + '.png'), animations: 'disabled' });
  const lastWrite = () => page.evaluate(() => window.copied.at(-1));
  const render = async (id: string) => {
    const steps = samples.find((item) => item.id === id)!.steps;
    await page.evaluate(({ id, steps, dark }) => window.draw(id, steps, false, dark, false), { id, steps, dark: !touch });
    await page.evaluate(() => document.fonts.ready);
    return steps.join('');
  };
  await page.evaluate(() => {
    window.copied = [];
    window.deny = false;
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text: string) {
        if (window.deny) throw new Error('Clipboard unavailable');
        window.copied.push(text);
      },
    } });
  });

  const tables = await render('tables');
  const pick = async (name: string) => {
    await activate(button('Copy table'));
    const item = page.getByRole('menuitem', { name, exact: true });
    await item.waitFor();
    await activate(item);
    await item.waitFor({ state: 'hidden' });
  };
  await pick('Copy as Markdown');
  assert.equal(await lastWrite(), tables.slice(tables.indexOf('|')));
  await pick('Copy as CSV');
  assert.equal(await lastWrite(), 'Device,Outcome,Time\r\nMac,Ready,8.2 s\r\niPad,a | b,11.6 s\r\niPhone,"Pending\napproval",9.3 s\r\nOffline,,');
  await pick('Copy as HTML');
  assert.match((await lastWrite())!, /<strong>Ready<\/strong>/);
  await pick('Copy for spreadsheet');
  assert.equal(await lastWrite(), 'Device\tOutcome\tTime\nMac\tReady\t8.2 s\niPad\ta | b\t11.6 s\niPhone\t"Pending\napproval"\t9.3 s\nOffline\t\t');
  await capture('table');
  await page.evaluate(() => { window.deny = true; });
  await pick('Copy as CSV');
  await main.getByText('Couldn’t copy').waitFor();
  assert.equal(await page.evaluate(() => window.copied.length), 4);
  await page.evaluate(() => { window.deny = false; });

  await render('code');
  const first = main.getByRole('group', { name: 'status.ts' });
  const code = first.locator('pre');
  await page.waitForFunction(() => {
    const colors = [...document.querySelectorAll('pre code span[style]')].map((token) => getComputedStyle(token).color);
    return new Set(colors).size >= 3;
  });
  await activate(first.getByRole('button', { name: 'Copy code' }));
  assert.equal(await lastWrite(), 'type Status = "active" | "waiting";\nconst done = (open: number) => open === 0;');
  assert.match((await code.textContent())!, /type Status/);
  await capture('code');

  await render('wide');
  const scroll = main.locator('[data-streamdown="code-block-body"]');
  const overflow = () => scroll.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert(await overflow() <= 1, 'Code wraps to fit its frame by default');
  await activate(button('Wrap lines'));
  if (touch) assert(await overflow() > 40, 'An unwrapped line can scroll within its frame');
  await activate(button('Copy code'));
  assert.equal(await lastWrite(), 'const ready = updates.filter((event) => event.kind === "done").map((event) => event.threadId);');
  await activate(button('Wrap lines'));
  assert(await overflow() <= 1);

  await render('document');
  await activate(button('Preview Markdown'));
  const preview = main.getByRole('region', { name: 'Markdown preview' });
  await preview.getByRole('heading', { name: 'Results' }).waitFor();
  assert.equal(await preview.locator('strong').innerText(), 'Two');
  assert(await main.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await capture('preview');
  await activate(button('Preview Markdown'));
  assert.equal(await preview.count(), 0);
}
