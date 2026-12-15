import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import type { calls, drawDestinations, Stage } from './destinations';

declare global {
  interface Window { calls: typeof calls; drawDestinations: typeof drawDestinations }
}

export const destinationCorpus = ['destination-checks.ts', 'destinations.tsx', 'media/sample.webm', '../../src/chat/acp-showcase.ts']
  .reduce((hash, file) => hash.update(readFileSync(join(import.meta.dir, file))), createHash('sha256')).digest('hex');

// These checkpoints use the real Thread view with an isolated controller. The
// linked cases describe the whole upstream exercise, including unsupported parts.
export const destinationCheckpoints = [
  { id: 'reply', title: 'Read a reply with images', cases: ['F02', 'F09', 'F13'], detail: 'Find a link with a range, two uncropped charts and the text that follows. Neither files nor Git have been requested.' },
  { id: 'find', title: 'Keep a match while history loads', cases: ['N02', 'N03', 'N04'], detail: 'Search across formatting and spaces. Advance to the second occurrence. When an earlier message arrives the same passage becomes match three.' },
  { id: 'relationships', title: 'Follow a related Thread', cases: ['S24'], detail: 'Read the originating title on another Host. Check that activation asks for its full Thread key.' },
  { id: 'permission', title: 'Confirm one outside file', cases: ['F04', 'F17'], detail: 'Inspect the resolved path and Host. The first request has returned metadata only. Consent applies to this file.' },
  { id: 'file-range', title: 'Follow a line range', cases: ['F02', 'F03'], detail: 'Open a relative Markdown link on the Thread’s Host. Check which lines are selected in the source.' },
  { id: 'document', title: 'Read a rendered file', cases: ['F15', 'F17', 'M21'], detail: 'Switch from source to rendered Markdown. A remote image inside the document must never cause a request.' },
  { id: 'file-search', title: 'Find text in the source', cases: ['F15', 'M21'], detail: 'Search the source, inspect a matching line and return to numbered lines to quote the original.' },
  { id: 'file-comment', title: 'Comment on file lines', cases: ['M19', 'M21'], detail: 'Add a comment to a range. The comment takes focus, and the draft keeps the existing message.' },
  { id: 'gallery', title: 'Zoom and save an original', cases: ['F09', 'F10', 'F12'], detail: 'Go to the next chart, zoom in and compare the saved PNG with the original bytes. Reset and return to the first chart.' },
  { id: 'markup', title: 'Mark a copy', cases: ['F11'], detail: 'Place a label using the keyboard or a tap. Add the marked copy as a new attachment.' },
  { id: 'marked-copy', title: 'Return to the draft', cases: ['F11'], detail: 'Check focus and the new attachment, compare the original chart with its previous bytes, then remove only the copy.' },
  { id: 'reported', title: 'Inspect reported edits', cases: ['M13', 'M14', 'M20'], detail: 'Open the changes an agent reported. Confirm that the Thread has made no Git request.' },
  { id: 'comparison', title: 'Change diff presentation', cases: ['M14', 'M17'], detail: 'Choose split, whitespace and blue and amber. Wide views pair lines. Narrow views stay unified.' },
  { id: 'git', title: 'Search a working tree change', cases: ['M16', 'M18'], detail: 'Request Git, select a changed path and search for the condition that filters closed threads.' },
  { id: 'git-file', title: 'Open the current file from Git', cases: ['F02', 'M21'], detail: 'Check the absolute path sent to the Host. Close the file and verify that the same comparison and search are still open.' },
  { id: 'commit', title: 'Switch from a branch to a commit', cases: ['M16'], detail: 'Select main, then a recent commit. Check the requested source and path for both comparisons.' },
  { id: 'comment-range', title: 'Choose the after side', cases: ['M19'], detail: 'Select two lines on the after side of the commit. Comment on the exact lines.' },
  { id: 'comments', title: 'Keep two review comments', cases: ['M19', 'M20'], detail: 'Verify that the new Git quote, previous file quote and original message coexist. Keep line numbers and side readable.' },
  { id: 'git-image', title: 'Mark up a binary Git change', cases: ['F11', 'M15', 'M21'], detail: 'Open the current PNG, annotate it and check that all three dialogs close. Return to the draft with both comments.' },
  { id: 'replay', title: 'Reopen a quoted comparison', cases: ['M19', 'M20'], detail: 'Remount the Thread and recover the draft without reading any files. Jump to the quoted lines of the original commit.' },
  { id: 'replaced', title: 'Detect a replaced file', cases: ['F17', 'M20', 'M21'], detail: 'Reopen a quote after the revision changes. Do not highlight different source as the original.' },
  { id: 'offline', title: 'Identify an offline destination', cases: ['F04', 'F16'], detail: 'Disconnect the owning Host and open the file again. Keep its destination visible and make no request.' },
  { id: 'stale', title: 'Confirm stale quotes', cases: ['M19', 'M20'], detail: 'Block sending until the person decides. Inspect the outgoing text for both original revisions, comments and message.' },
  { id: 'media', title: 'Play inline media', cases: ['F12'], detail: 'Play embedded audio and video, scroll away, and check that both pause before the end. Save an unsupported binary and verify every byte.' },
] as const;

export async function checkDestinations(page: Page, out: string, touch: boolean) {
  const mode = touch ? 'touch' : 'keyboard';
  const pictures: Record<string, string> = {};
  const activate = async (target: Locator) => {
    await target.waitFor({ state: 'visible' });
    await target.scrollIntoViewIfNeeded();
    if (touch) await target.tap();
    else await target.press('Enter');
  };
  const button = (name: string, scope: Locator | Page = page) => scope.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const draw = async (stage: Stage) => {
    await page.evaluate(({ stage, dark }) => window.drawDestinations(stage, dark), { stage, dark: !touch });
    await page.evaluate(() => document.fonts.ready);
  };
  const action = async (name: string) => {
    await activate(button('Thread actions'));
    await activate(page.getByRole('menuitem', { name, exact: true }));
  };
  const close = async () => {
    if (touch) await activate(button('Close', dialog));
    else await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  };
  const capture = async (id: typeof destinationCheckpoints[number]['id']) => {
    const key = mode + '-' + id;
    const png = await page.screenshot({ path: join(out, key + '.png'), animations: 'disabled' });
    const bounds = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll<HTMLElement>('[role=dialog], [data-slot=thread-view]')]
      .map((el) => [el.clientWidth, el.scrollWidth]));
    assert(bounds.every(([width, full]) => full <= width + 1), key + ' overflowed ' + JSON.stringify(bounds));
    pictures[key] = createHash('sha256').update(png).digest('hex');
    console.log(key);
  };
  const composer = page.getByRole('textbox', { name: 'Message agent', exact: true });
  const log = () => page.evaluate(() => window.calls);
  const download = async (link: Locator, filename: string, bytes: Buffer) => {
    const [saved] = await Promise.all([page.waitForEvent('download'), activate(link)]);
    assert.equal(saved.suggestedFilename(), filename);
    assert(readFileSync(await saved.path()).equals(bytes), 'Changed download ' + filename);
    await saved.delete();
  };
  const commit = async (text: string) => {
    const comment = page.getByRole('textbox', { name: 'Citation comment' });
    await dialog.waitFor({ state: 'detached' });
    await comment.waitFor();
    assert(await comment.evaluate((field) => document.activeElement === field), 'Expected focus on new comment: ' + text);
    await comment.fill(text);
    assert.equal(await comment.inputValue(), text);
    if (touch) await activate(button('Done'));
    else await comment.press('Enter');
    await comment.waitFor({ state: 'hidden' });
    assert(await page.getByText(text, { exact: true }).isVisible(), 'Comment was lost: ' + text);
  };
  try {
    await draw('live');
    const answer = page.locator('[data-transcript-entry="final-reply"]');
    const file = answer.locator('[data-file-path="docs/release.md"]');
    const outside = answer.locator('[data-file-path="../private/notes.txt"]');
    await file.waitFor();
    await answer.locator('button img').first().waitFor();
    assert(await answer.locator('button img').evaluateAll((images) =>
      images.length === 2 && images.every((image) => getComputedStyle(image).objectFit === 'contain')));
    assert.deepEqual((await log()).reviews, []);
    assert.deepEqual((await log()).previews, []);
    await composer.fill('Keep my original draft.');
    await capture('reply');

    await action('Find in thread…');
    const find = page.getByRole('textbox', { name: 'Find in thread' });
    await find.fill('release checklist');
    await page.getByText('1 of 2', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-find-current="text"]'));
    assert.match(await page.evaluate(() => [...CSS.highlights.get('weave-find')!][0].toString()), /release\s+checklist/i);
    if (touch) await activate(button('Next match'));
    else await find.press('Enter');
    await draw('prepend');
    await page.getByText('3 of 3', { exact: true }).waitFor();
    assert.equal(await answer.getAttribute('data-find-current'), 'text');
    await capture('find');
    await activate(button('Close find'));
    await draw('live');

    await action('Related threads…');
    await dialog.getByText('Review navigation', { exact: true }).waitFor();
    await capture('relationships');
    await activate(dialog.getByRole('button', { name: /Review navigation/ }));
    assert.deepEqual((await log()).opened, ['mac/design']);
    await activate(outside);
    await button('Open this file once').waitFor();
    assert.deepEqual((await log()).previews, ['inspect ../private/notes.txt']);
    await capture('permission');
    await activate(button('Open this file once'));
    await dialog.getByText('The notes on this Host are read-only.').waitFor();
    await close();
    await activate(file);
    const lines = dialog.getByRole('region', { name: 'File contents' });
    await lines.waitFor();
    assert(await lines.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'Source should start wrapped');
    assert.deepEqual(await lines.locator('[data-selected]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-line'))), ['3', '4', '5']);
    await capture('file-range');
    await activate(button('Wrap lines', dialog));
    if (touch) assert(await lines.evaluate((el) => el.scrollWidth > el.clientWidth), 'Unwrapped lines should pan locally');
    await activate(button('Wrap lines', dialog));
    await activate(button('Rendered'));
    await dialog.getByRole('heading', { name: 'Release checklist' }).waitFor();
    assert.equal(await dialog.locator('img').count(), 0);
    await capture('document');
    await activate(button('Source'));
    const fileFind = page.getByRole('searchbox', { name: 'Find in file' });
    await fileFind.fill('recent');
    await lines.locator('mark').first().waitFor();
    await capture('file-search');
    await fileFind.clear();
    await activate(button('Select file line 5'));
    await activate(button('Select file line 3'));
    await activate(button('Add comment'));
    await commit('Keep the reconnect example.');
    assert.equal(await composer.inputValue(), 'Keep my original draft.');
    await activate(button('Jump to source'));
    await lines.waitFor();
    assert.equal(await lines.locator('[data-selected]').count(), 3);
    await close();
    await capture('file-comment');
    const photos = answer.locator('button:has(img)');
    assert.equal(await photos.count(), 2);
    const original = await photos.first().locator('img').getAttribute('src');
    await activate(photos.first());
    await activate(button('Next image', dialog));
    await activate(button('Zoom in', dialog));
    assert.equal(await button('Reset zoom', dialog).textContent(), '125%');
    await capture('gallery');
    const second = await photos.last().locator('img').getAttribute('src');
    await download(dialog.getByRole('link', { name: 'Save copy' }), 'Image.png', Buffer.from(second!.split(',')[1], 'base64'));
    await activate(button('Reset zoom', dialog));
    if (touch) await activate(button('Previous image', dialog));
    else await page.keyboard.press('ArrowLeft');
    await activate(button('Mark up', dialog));
    await dialog.getByRole('textbox', { name: 'Label' }).fill('Check');
    const canvas = dialog.locator('canvas');
    if (touch) await canvas.tap();
    else await canvas.press('Enter');
    await button('Add to draft').waitFor();
    await capture('markup');
    await activate(button('Add to draft'));
    await dialog.waitFor({ state: 'hidden' });
    const remove = page.getByRole('button', { name: /Remove .*marked\.png/ });
    await remove.waitFor();
    assert(await composer.evaluate((el) => document.activeElement === el), 'Return from markup to the draft');
    assert.equal(await photos.first().locator('img').getAttribute('src'), original);
    await capture('marked-copy');
    await activate(remove);

    await action('Review changes…');
    const diff = dialog.locator('[data-slot="reported-edit"]');
    await diff.first().waitFor();
    assert.deepEqual((await log()).reviews, []);
    await capture('reported');
    await activate(button('Diff display'));
    for (const name of ['Side by side on wide screens', 'Show whitespace', 'Blue and amber']) {
      const choice = page.getByRole('menuitemcheckbox', { name });
      if (touch) await choice.tap();
      else await choice.press('Space');
    }
    await page.keyboard.press('Escape');
    assert.equal(await dialog.locator('[data-split-row]').count() > 0, !touch);
    await capture('comparison');
    await activate(button('Git', dialog));
    const picker = dialog.getByRole('combobox', { name: 'Compare Git changes' });
    const chooseFile = () => activate(dialog.getByRole('button', { name: /src\/recent\.ts/ }));
    await chooseFile();
    await diff.first().waitFor();
    const search = dialog.getByRole('searchbox', { name: 'Find in changes' });
    await search.fill('closed');
    await diff.locator('mark').first().waitFor();
    await capture('git');
    await activate(button('Open current file'));
    const fromGit = page.getByRole('dialog', { name: 'recent.ts' });
    await fromGit.getByText(/filter\(\(thread\)/).first().waitFor();
    assert.equal((await log()).previews.at(-1), 'read /workspace/weave/src/recent.ts');
    await capture('git-file');
    if (touch) await activate(button('Close', fromGit));
    else await page.keyboard.press('Escape');
    await fromGit.waitFor({ state: 'hidden' });
    assert.equal(await search.inputValue(), 'closed');
    await search.clear();
    await picker.selectOption({ label: 'Branch · main' });
    await chooseFile();
    await diff.first().waitFor();
    assert((await log()).reviews.includes('branch:src/recent.ts'));
    await picker.selectOption({ label: 'Commit · 3d2317ef Keep recent results stable' });
    await chooseFile();
    await diff.first().waitFor();
    assert((await log()).reviews.includes('commit:src/recent.ts'));
    await capture('commit');
    await activate(button('Select after line 2'));
    await activate(button('Select after line 3'));
    await capture('comment-range');
    await activate(button('Add comment'));
    await commit('Does this include suspended threads?');
    await capture('comments');

    await action('Review changes…');
    await activate(button('Git', dialog));
    await activate(dialog.getByRole('button', { name: /output\.png/ }));
    await dialog.getByText('Binary file or unsupported encoding.').waitFor();
    await activate(button('Open current file'));
    await activate(button('Show output.png'));
    await activate(button('Mark up'));
    await page.getByRole('textbox', { name: 'Label' }).fill('Compare');
    const chart = page.locator('[role="dialog"] canvas').last();
    if (touch) await chart.tap();
    else await chart.press('Enter');
    await activate(button('Add to draft'));
    await page.locator('[role="dialog"]').first().waitFor({ state: 'detached' });
    await remove.waitFor();
    assert(await composer.evaluate((el) => document.activeElement === el), 'Return from nested markup to the draft');
    await capture('git-image');
    await activate(remove);

    const beforeReplay = await log();
    await draw('replay');
    assert.equal(await composer.inputValue(), 'Keep my original draft.');
    const jump = button('Jump to source');
    assert.equal(await jump.count(), 2);
    for (const [index, label] of ['L3–5', 'after L2–3'].entries()) {
      const location = jump.nth(index).getByText(new RegExp(label + '$')).last();
      assert(await location.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'Clipped citation ' + label);
    }
    assert.deepEqual(await log(), beforeReplay);
    await activate(jump.last());
    await dialog.locator('[data-quoted]').first().waitFor();
    await capture('replay');
    await close();
    await draw('replaced');
    await activate(jump.first());
    await dialog.getByRole('alert').waitFor();
    assert.equal(await lines.count(), 0);
    await capture('replaced');
    await close();
    await draw('offline');
    const disconnected = await log();
    await activate(file);
    await dialog.waitFor();
    await capture('offline');
    assert.deepEqual(await log(), disconnected);
    await close();
    await draw('replaced');
    await activate(button('Send message'));
    await button('Send saved quotes').waitFor();
    assert.equal((await log()).sends.length, 0);
    await capture('stale');
    await activate(button('Send saved quotes'));
    await page.waitForFunction(() => window.calls.sends.length === 1);
    const [sent] = (await log()).sends;
    for (const part of ['release.md', 'recent.ts', '42ea5572', '930cf3ec', 'Keep the reconnect example.', 'Does this include suspended threads?', 'Keep my original draft.']) {
      assert(sent.includes(part), 'Missing cited source or user text: ' + part);
    }
    assert(!sent.includes('66771340') && !sent.includes('00441177'));

    const beforeMedia = await log();
    await draw('media');
    const player = answer.locator('audio');
    const clip = answer.locator('video');
    await page.waitForFunction(() => document.querySelector('audio')?.duration === 6);
    for (const item of [player, clip]) {
      await item.scrollIntoViewIfNeeded();
      assert(await item.evaluate((el: HTMLMediaElement) => el.src.startsWith('blob:') && el.controls && el.paused && !el.autoplay));
      await item.evaluate(async (el: HTMLMediaElement) => { el.muted = true; await el.play(); });
      assert(await item.evaluate((el: HTMLMediaElement) => !el.paused));
    }
    await page.waitForFunction(() => ['audio', 'video'].every((tag) => {
      const media = document.querySelector<HTMLMediaElement>(tag)!;
      const bounds = media.getBoundingClientRect();
      return !media.paused && media.currentTime > 0 && bounds.top >= 0 && bounds.bottom <= innerHeight;
    }));
    await capture('media');
    await answer.getByText('Playback note 1.', { exact: true }).scrollIntoViewIfNeeded();
    await page.waitForFunction(() => ['audio', 'video'].every((tag) => {
      const media = document.querySelector<HTMLMediaElement>(tag)!;
      return media.paused && !media.ended;
    }));
    await download(answer.locator('a[download="archive.bin"]'), 'archive.bin', Buffer.from([65, 0, 66]));
    assert.deepEqual(await log(), beforeMedia);

  } catch (error) {
    await page.screenshot({ path: join(out, mode + '-failed.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(-850));
    throw error;
  }
  return pictures;
}
