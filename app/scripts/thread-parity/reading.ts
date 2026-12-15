import assert from 'node:assert/strict';
import type { Locator } from 'playwright-core';

/** Geometry only a layout engine can check. Exercise both narrow and wide Blocks. */
export async function checkReading(root: Locator, sample: string) {
  if (sample === 'prose') {
    const layout = await root.evaluate((view) => {
      const box = (el: Element) => el.getBoundingClientRect();
      const h2 = view.querySelector('h2')!;
      const [first, next] = view.querySelectorAll('p');
      return { before: box(h2).top - box(first).bottom, after: box(next).top - box(h2).bottom,
        body: parseFloat(getComputedStyle(first).fontSize), title: parseFloat(getComputedStyle(h2).fontSize) };
    });
    assert(layout.before > layout.after && layout.after > 0 && layout.title > layout.body,
      'A heading belongs to the paragraph that follows it');
  }
  if (sample === 'tables') {
    const shape = await root.locator('table').evaluate((table) => {
      const text = table.closest('[data-slot="message-response"]')!;
      const box = (node: Element) => node.getBoundingClientRect();
      return { gap: box(text).width - box(table).width, leading: box(table).left - box(text).left,
        headers: [...table.querySelectorAll('th')].map((th) => getComputedStyle(th).textAlign),
        row: box(table.querySelector('tbody tr')!).height };
    });
    assert(Math.abs(shape.gap) <= 1 && Math.abs(shape.leading) <= 1, 'Table aligns with both edges of the prose');
    assert.deepEqual(shape.headers, ['left', 'center', 'right']);
    assert(shape.row >= 36, 'Allow vertical space between table values');
  }
  if (sample === 'bidi') {
    const arabic = root.locator('p').filter({ hasText: 'افتح' });
    assert.equal(await arabic.evaluate((p) => getComputedStyle(p).direction), 'rtl');
    assert.equal(await arabic.locator('code').evaluate((code) => getComputedStyle(code).direction), 'ltr');
    assert.equal(await root.locator('strong').innerText(), '已返回总部工作。');
  }
  if (sample === 'notes') {
    const page = root.page();
    const url = page.url();
    await root.getByRole('link', { name: 'the second result' }).press('Enter');
    assert(await root.getByRole('heading', { name: 'Result' }).nth(1).evaluate((el) => el === document.activeElement));
    const ref = root.locator('[data-footnote-ref]').nth(1);
    await ref.press('Enter');
    const back = root.locator('[data-footnote-backref]').nth(1);
    assert(await back.evaluate((el) => el.closest('li') === document.activeElement));
    await back.press('Enter');
    assert(await ref.evaluate((el) => el === document.activeElement));
    assert.equal(page.url(), url);
  }
  if (sample === 'gutter') {
    const rows = await root.locator('ol > li').evaluateAll((items) => items.map((item) => {
      const range = document.createRange();
      range.selectNodeContents(item.firstChild!);
      const x = range.getBoundingClientRect().left;
      const list = item.parentElement!;
      return { x, gutter: x - list.getBoundingClientRect().left, style: getComputedStyle(item).listStylePosition };
    }));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].style, 'outside', 'Hanging markers leave continuation lines aligned');
    assert(rows[0].gutter >= 36 && Math.abs(rows[0].x - rows[1].x) < 1, 'Allow space for the 1000. marker');
    assert.equal(await root.locator('blockquote').evaluate((quote) => getComputedStyle(quote).fontStyle), 'normal');
  }
}

export async function checkWork(root: Locator, stage: string) {
  const log = root.locator('[data-slot="work-log"]').first();
  const toggle = log.locator(':scope > button');
  const open = stage === 'Expanded';
  assert.equal(await toggle.getAttribute('aria-expanded'), String(open));
  const reduced = await log.evaluate((row) => row.getAnimations({ subtree: true }).length);
  assert.equal(reduced, 0, 'Work stays still with Reduce Motion');
  if (stage === 'Running') {
    assert.match(await toggle.innerText(), /Search\s+fixtures/);
    assert(await toggle.locator('[data-slot="work-log-timer"]').isVisible());
  }
  if (!open) return;
  const commentary = log.getByRole('article').first();
  const next = await commentary.evaluate((message) => {
    const text = message.querySelector('[data-slot="message-response"]')!;
    return message.parentElement!.nextElementSibling!.getBoundingClientRect().top - text.getBoundingClientRect().bottom;
  });
  assert(next <= 18, 'Keep the tool close to its commentary, including the buttons on touch');
  const before = await log.boundingBox();
  await commentary.getByRole('button', { name: 'Copy message' }).focus();
  assert.equal(await commentary.locator('[data-slot="message-footer"]').evaluate((el) => getComputedStyle(el).opacity), '1');
  assert.deepEqual(await log.boundingBox(), before, 'Focusing actions does not move the log');
}
