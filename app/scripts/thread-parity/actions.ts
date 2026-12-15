import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { samples } from './samples';
import { narration } from './scenes';

// The offline review links these checkpoints back to the cases they exercise.
// Each picture is taken in both input modes. Assertions continue after the picture.
export const checkpoints = [
  { id: 'table', title: 'Copy a table', cases: ['R18'], detail: 'Copy Markdown, CSV, HTML, aligned chat text and spreadsheet cells. Compare the clipboard payloads and check a denied retry.' },
  { id: 'code', title: 'Copy code', cases: ['R21', 'R22'], detail: 'Read the filename, measure syntax contrast and copy the original source. Wrap a long line, toggle back and check the bytes again.' },
  { id: 'preview', title: 'Preview Markdown', cases: ['R23'], detail: 'Open the document alongside or below its source. Copy the complete source, including front matter.' },
  { id: 'diagram', title: 'Inspect a diagram', cases: ['R29', 'R30', 'R31'], detail: 'Switch between source and drawing. Check the SVG and source separately. A syntax error keeps the source available.' },
  { id: 'fullscreen', title: 'Expand a diagram', cases: ['R30', 'N18'], detail: 'Enlarge the diagram and reset the viewport. Check that the drawing fits. Close the dialog and verify keyboard focus.' },
  { id: 'files', title: 'Distinguish file links', cases: ['F01'], detail: 'Identify both app.ts destinations from their directories and line numbers.' },
  { id: 'file', title: 'Inspect a destination', cases: ['F01'], detail: 'Copy the path separately from its line range. Close and return focus without accessing the file.' },
  { id: 'composer', title: 'Focus the empty composer', cases: ['S34', 'S35'], detail: 'Keep the field free of a horizontal scrollbar. Wrap long paths, scroll a multiline draft vertically, then clear it.' },
  { id: 'selection', title: 'Select a passage', cases: ['M03', 'M04'], detail: 'Select backwards in a running turn, copy the passage and open its comment using the selection toolbar.' },
  { id: 'citation', title: 'Comment on a passage', cases: ['M04', 'M05'], detail: 'Type a comment while a draft already contains text. Complete the edit and check that the original draft is unchanged.' },
  { id: 'jump', title: 'Jump into folded work', cases: ['M04', 'N18'], detail: 'Activate the citation after the turn ends. Work expands, focus moves to the source and the selected words are highlighted.' },
  { id: 'replayed-jump', title: 'Jump after replay', cases: ['M04', 'M05', 'N18'], detail: 'Reopen the Thread, jump back to the same words and edit the comment again. Discard it after confirmation and keep the rest of the draft.' },
] as const;

declare global {
  interface Window { copied: string[]; rich: string[]; deny: boolean }
}

/** Isolate clipboard writes before the first action. Never read or overwrite the user's clipboard. */
export async function checkActions(page: Page, out: string, touch: boolean) {
  const main = page.locator('main');
  const name = touch ? 'touch' : 'keyboard';
  const activate = (control: Locator) => touch ? control.tap() : control.press('Enter');
  const button = (name: string) => main.getByRole('button', { name, exact: true });
  const pictures: Record<string, string> = {};
  async function capture(id: typeof checkpoints[number]['id'], target = main) {
    const key = name + '-' + id;
    const png = await target.screenshot({ path: join(out, key + '.png'), animations: 'disabled' });
    pictures[key] = createHash('sha256').update(png).digest('hex');
  }
  const lastWrite = () => page.evaluate(() => window.copied.at(-1));
  const render = async (id: string) => {
    const steps = samples.find((item) => item.id === id)!.steps;
    await page.evaluate(({ id, steps, dark }) => window.draw(id, steps, false, dark, false), { id, steps, dark: !touch });
    await page.evaluate(() => document.fonts.ready);
    return steps.join('');
  };
  await page.evaluate(() => {
    window.copied = [];
    window.rich = [];
    window.deny = false;
    Object.defineProperty(navigator, 'clipboard', { value: {
      async write([item]: ClipboardItem[]) {
        if (window.deny) throw new Error('Clipboard unavailable');
        const html = await (await item.getType('text/html')).text();
        const text = await (await item.getType('text/plain')).text();
        window.rich.push(html);
        window.copied.push(text);
      },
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
  await page.waitForFunction(() => window.copied.length === 3);
  assert.match((await lastWrite())!, /<strong>Ready<\/strong>/);
  const rich = await page.evaluate(() => typeof ClipboardItem !== 'undefined');
  if (rich) assert.equal(await page.evaluate(() => window.rich[0]), await lastWrite());
  await pick('Copy for chat apps');
  await page.waitForFunction(() => window.copied.length === 4);
  const chat = (await lastWrite())!;
  assert.match(chat, /^```\nDevice\s+Outcome\s+Time\n-+  -+  -+\n/);
  assert.match(chat, /iPhone\s+Pending\s+9\.3 s\n +approval\nOffline\n```$/);
  if (rich) assert.equal(await page.evaluate(() => window.rich[1]), '<pre>' + chat.slice(4, -4) + '</pre>');
  await pick('Copy for spreadsheet');
  assert.equal(await lastWrite(), 'Device\tOutcome\tTime\nMac\tReady\t8.2 s\niPad\ta | b\t11.6 s\niPhone\t"Pending\napproval"\t9.3 s\nOffline\t\t');
  await capture('table');
  await page.evaluate(() => { window.deny = true; });
  await pick('Copy as CSV');
  await main.getByText('Couldn’t copy').waitFor();
  assert.equal(await page.evaluate(() => window.copied.length), 5);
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
  // Palette tokens resolve differently in the two engines. Measure the rendered
  // foreground against the actual code surface rather than the authored hex value.
  const contrast = await code.evaluate((pre) => {
    const sample = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const light = (color: string) => {
      sample.fillStyle = color;
      sample.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(sample.getImageData(0, 0, 1, 1).data).map((byte) => {
        const x = byte / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return r * 0.2126 + g * 0.7152 + b * 0.0722;
    };
    const background = light(getComputedStyle(pre.closest('[data-slot="code-frame"]')!).backgroundColor);
    const colors = new Set([...pre.querySelectorAll('code span[style]')].map((token) => getComputedStyle(token).color));
    return [...colors].map((color) => {
      const token = light(color);
      return { color, ratio: (Math.max(token, background) + 0.05) / (Math.min(token, background) + 0.05) };
    });
  });
  console.log(name, 'minimum code contrast', Math.min(...contrast.map(({ ratio }) => ratio)).toFixed(2));
  assert(contrast.length >= 3 && contrast.every(({ ratio }) => ratio >= 4.5), JSON.stringify(contrast));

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

  await render('diagram');
  const image = main.getByRole('img', { name: 'Mermaid chart' });
  await button('Copy diagram as SVG').waitFor();
  await activate(button('Copy diagram as SVG'));
  const svg = (await lastWrite())!;
  assert(svg.startsWith('<svg') && svg.includes('Draft') && !svg.includes('<script'));
  await activate(button('Diagram source'));
  await main.getByLabel('Mermaid source').waitFor();
  assert(await image.isHidden());
  await activate(button('Copy diagram source'));
  assert.match((await lastWrite())!, /^flowchart LR\n  A\[Draft\] --> B/);
  await activate(button('Diagram source'));
  await image.waitFor();
  await capture('diagram');
  await activate(button('View fullscreen'));
  const exit = page.getByRole('button', { name: 'Exit fullscreen' });
  await exit.waitFor();
  const fullscreen = page.getByRole('dialog', { name: 'View fullscreen' });
  await fullscreen.getByRole('img', { name: 'Mermaid chart' }).waitFor();
  const pan = fullscreen.getByRole('application');
  const transform = () => pan.evaluate((el) => el.getAttribute('style'));
  const initial = await transform();
  await activate(fullscreen.getByRole('button', { name: 'Zoom in', exact: true }));
  assert.notEqual(await transform(), initial);
  await activate(fullscreen.getByRole('button', { name: 'Reset zoom and pan' }));
  assert.equal(await transform(), initial);
  await capture('fullscreen', fullscreen);
  const fits = await fullscreen.evaluate((root) => {
    const svg = root.querySelector<SVGSVGElement>('[role="img"] svg')!;
    const drawing = svg.getBoundingClientRect();
    const panel = root.getBoundingClientRect();
    return drawing.left >= panel.left && drawing.right <= panel.right && drawing.width > Math.min(svg.viewBox.baseVal.width, panel.width - 48) * 0.95
      && Math.abs(drawing.y + drawing.height / 2 - panel.y - panel.height / 2) < 2;
  });
  assert(fits, 'The reset drawing fits and is centered in the viewer');
  if (touch) await exit.tap();
  else await page.keyboard.press('Escape');
  await exit.waitFor({ state: 'hidden' });
  if (!touch) await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'View fullscreen');

  await render('broken-diagram');
  await main.getByText("Mermaid couldn't draw this diagram.").waitFor();
  assert(!await button('Copy diagram as SVG').count());
  await activate(button('Copy diagram source'));
  assert.equal(await lastWrite(), 'flowchart LR\n  A[Draft] --> B[');

  await render('paths');
  const base = button('client/app.ts:17');
  const range = button('server/app.ts:38–41');
  const reference = page.getByRole('dialog', { name: 'File reference' });
  const close = async () => {
    if (touch) await reference.getByRole('button', { name: 'Close' }).tap();
    else await page.keyboard.press('Escape');
    await reference.waitFor({ state: 'hidden' });
  };
  await base.waitFor();
  await button('src/lib/parser.ts').waitFor();
  await capture('files');
  await activate(range);
  await reference.getByText('/demo/server/app.ts#L38-L41').waitFor();
  await activate(reference.getByRole('button', { name: 'Copy path' }));
  assert.equal(await lastWrite(), '/demo/server/app.ts');
  await activate(reference.getByRole('button', { name: 'Copy destination' }));
  assert.equal(await lastWrite(), '/demo/server/app.ts#L38-L41');
  await capture('file', reference);
  await close();
  if (!touch) assert(await range.evaluate((node) => document.activeElement === node));
  await activate(button('the overview'));
  await activate(reference.getByRole('button', { name: 'Copy destination' }));
  assert.equal(await lastWrite(), './docs/overview.md');
  await close();

  // Start on the real live journal and select backwards. Run the same draft through
  // completion and a cold replay. The fixture rejects any attempt to send it.
  const thread = (stage: string) => page.evaluate(({ stage, dark }) => window.drawThread('turn', stage, dark, true),
    { stage, dark: !touch });
  await thread('Running');
  const composer = main.getByRole('textbox', { name: 'Message agent' });
  const comment = main.getByRole('textbox', { name: 'Citation comment' });
  await composer.focus();
  await capture('composer', main.locator('[data-slot="composer"]'));
  for (const draft of ['', 'src/' + 'a'.repeat(600), 'One line\n'.repeat(18), '']) {
    await composer.fill(draft);
    const box = await composer.evaluate((element) => {
      const field = element as HTMLTextAreaElement;
      field.scrollTop = field.scrollHeight;
      return {
        x: getComputedStyle(field).overflowX, extra: field.scrollWidth - field.clientWidth,
        y: field.scrollTop, value: field.value,
      };
    });
    assert.equal(box.value, draft);
    assert(['hidden', 'clip'].includes(box.x), 'Horizontal scrollbar enabled on the composer ' + JSON.stringify(box));
    assert(box.extra <= 1, 'Composer text must wrap within its field');
    if (draft.includes('\n')) assert(box.y > 0, 'Tall drafts must still scroll');
  }
  await composer.fill('One more thing.');
  const source = main.getByText(narration.first, { exact: true });
  await source.scrollIntoViewIfNeeded();
  const phrase = 'where it loads its fixtures';
  await source.evaluate((node, text) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      const start = part.textContent!.indexOf(text);
      if (start < 0) continue;
      document.getSelection()!.setBaseAndExtent(part, start + text.length, part, start);
      return;
    }
    throw Error('Missing narrated passage');
  }, phrase);
  const toolbar = main.getByRole('group', { name: 'Selection actions' });
  await toolbar.waitFor();
  await capture('selection');
  if (!touch) {
    await page.keyboard.press('Tab');
    assert(await button('Copy selection as Markdown').evaluate((node) => document.activeElement === node));
  }
  await activate(button('Copy selection as Markdown'));
  await page.waitForFunction((text) => window.copied.at(-1) === text, phrase);
  assert.equal(await lastWrite(), phrase);
  if (touch) await button('Comment on selection').tap();
  else {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert(await button('Comment on selection').evaluate((node) => document.activeElement === node));
    await page.keyboard.press('Enter');
  }
  await comment.waitFor();
  assert(await comment.evaluate((node) => document.activeElement === node), 'Editing a selection focuses the comment');
  await comment.fill('Can we test a missing fixture?');
  await capture('citation');
  if (touch) await button('Done').tap();
  else await comment.press('Enter');
  assert.equal(await composer.inputValue(), 'One more thing.');
  const log = main.getByRole('button', { name: /Worked/ });
  for (const stage of ['Folded', 'Reopened']) {
    await thread(stage);
    await log.waitFor();
    assert.equal(await log.getAttribute('aria-expanded'), 'false');
    await button('Jump to source').waitFor();
    assert.equal(await composer.inputValue(), 'One more thing.');
    await activate(button('Jump to source'));
    await main.locator('[data-citation-current]').waitFor();
    assert.equal(await log.getAttribute('aria-expanded'), 'true');
    assert(await source.evaluate((node) => node.closest('[data-transcript-entry]') === document.activeElement));
    const painted = await page.evaluate(() => {
      if (!CSS.highlights || typeof Highlight === 'undefined') return null;
      return [...(CSS.highlights.get('weave-citation') ?? [])].map((item) => item.toString());
    });
    if (painted) assert.deepEqual(painted, [phrase]);
    await capture(stage === 'Reopened' ? 'replayed-jump' : 'jump');
  }
  await activate(button('Edit comment'));
  assert.equal(await comment.inputValue(), 'Can we test a missing fixture?');
  await activate(button('Remove citation'));
  await activate(page.getByRole('button', { name: 'Discard comment' }));
  await button('Jump to source').waitFor({ state: 'hidden' });
  assert.equal(await composer.inputValue(), 'One more thing.');
  return pictures;
}
