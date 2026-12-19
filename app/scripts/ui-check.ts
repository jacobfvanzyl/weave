/// <reference types="bun" />
// Optional browser check for the production bundle. A fresh context serves only the selected
// fixture and its built assets. No server, pairing, Host, screen capture or browser install.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, webkit, type Page } from 'playwright-core';

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    browser: { type: 'string', default: 'chromium' },
    device: { type: 'string', default: 'all' },
    flow: { type: 'string' },
    dist: { type: 'string', default: 'dist' },
    out: { type: 'string' },
    'video-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
const devices = {
  mac: { width: 1320, height: 840, idiom: '' },
  tablet: { width: 820, height: 1180, idiom: 'pad' },
  phone: { width: 390, height: 844, idiom: 'phone' },
};
const usage = 'bun run ui:check [--browser chromium|webkit] [--device all|mac|tablet|phone] [--flow name] [--dist dir] [--out screenshots-dir] [--video-dir synthetic-frames]';
if (values.help) {
  console.log(usage);
  console.log('Run bun run build first. Requires the chosen Playwright browser to be installed separately.');
  process.exit(0);
}
const { browser, device, out } = values;
if ((browser !== 'chromium' && browser !== 'webkit') || (device !== 'all' && !Object.hasOwn(devices, device))) {
  throw new Error(usage);
}
const dist = resolve(values.dist);
if (!await Bun.file(join(dist, 'index.html')).exists()) throw new Error('Run bun run build first or pass --dist with a built app.');
const assets = new Set(new Bun.Glob('assets/**/*').scanSync({ cwd: dist, onlyFiles: true }));
if (out) mkdirSync(out, { recursive: true });

function controls(page: Page, id: string, idiom: string, mod: string) {
  const role = (kind: Parameters<Page['getByRole']>[0], name: string | RegExp) =>
    page.getByRole(kind, { name, exact: typeof name === 'string' });
  const button = (name: string | RegExp) => role('button', name);
  const capture = async (step: string) => {
    if (out) await page.screenshot({ path: join(out, id + '-' + step + '.png'), animations: 'disabled' });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Page overflows at ' + step);
  };
  return { page, phone: idiom === 'phone', mac: !idiom, mod, role, button, capture };
}

type Flow = { mock: string; run(ui: ReturnType<typeof controls>): Promise<void> };

// Check for visible glyphs at the final layout size, including when a
// takeover changes the footer height after reattaching to a live PTY.
async function terminalDrawn(page: Page) {
  await page.waitForFunction(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-slot="page-terminal"][role="group"] canvas');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !canvas.width || !canvas.height) return false;
    const { width, height } = canvas.getBoundingClientRect();
    if (canvas.width !== Math.round(width * devicePixelRatio) || canvas.height !== Math.round(height * devicePixelRatio)) return false;
    const pixels = ctx.getImageData(0, 0, Math.min(600, canvas.width), Math.min(130, canvas.height)).data;
    let bright = 0;
    for (let i = 1; i < pixels.length; i += 4) if (pixels[i] > 140 && ++bright > 90) return true;
    return false;
  });
}
const flows: Record<string, Flow> = {
  folderSync: {
    mock: 'sync',
    async run({ page, button, capture }) {
      await button('Projects & files').click();
      await button(/Fieldwork/).click();
      await button('Folder sync').click();
      await button('Choose folder').click();
      await button('Start two-way sync').waitFor();
      await capture('review');
      await button('Start two-way sync').click();
      await button('Pause').click();
      await button('Resume sync').click();
      await button('Sync now').click();
      await button('Compare').click();
      await button(/Project.*34 B/).click();
      await page.getByLabel('Changes from Mac to Project').waitFor();
      await capture('compare');
      await button('Keep Project version').click();
      await page.getByText('Up to date', { exact: true }).waitFor();
      await capture('attached');
      await button('Detach').click();
      await button('Confirm detach').click();
      await button('Reattach').click();
      await button('Resume two-way sync').click();
      await button('Pause').waitFor();
    },
  },
  download: {
    mock: 'home',
    async run({ page, phone, role, button, capture }) {
      if (phone) await role('tab', 'Home').click();
      await button('Working Tree files').click();
      const download = button('Save a copy of archive.bin');
      await download.waitFor();
      assert(await button(/archive.bin.*Too large to edit/).isDisabled());
      await capture('download');
      await download.click();
      await role('progressbar', 'Download progress').waitFor();
      assert(await download.isDisabled());
      await page.getByText('4.0 MiB / 9.0 MiB').waitFor();
      await capture('downloading');
      await button('Cancel download').click();
      await role('progressbar', 'Download progress').waitFor({ state: 'hidden' });
      await button(/README.md.*B/).click();
      await role('textbox', 'File contents').waitFor();
    },
  },
  findWork: {
    mock: 'home',
    async run({ page, mod, phone, role, button, capture }) {
      if (phone) await role('tab', 'Home').click();
      const needs = role('region', 'Needs you');
      const decision = needs.getByRole('button', { name: /Open Thread Fix the reconnect test/ });
      await decision.waitFor();
      await needs.getByRole('button', { name: /Open Thread Plan the offline editing test.*Question/ }).waitFor();
      await role('region', 'Recent').getByText('Scout', { exact: true }).waitFor();
      await capture('home');
      await button('Recent notes').click();
      const recent = role('dialog', 'Recent notes');
      await recent.getByText('Private sketch caption', { exact: true }).waitFor();
      await capture('recent');
      await page.keyboard.press('Escape');
      await recent.waitFor({ state: 'hidden' });
      await button('Browse Processes').click();
      const search = role('combobox', 'Search work and commands');
      assert.equal(await search.inputValue(), 'type:process ');
      await role('option', /Check types/).waitFor();
      await capture('processes');
      await search.fill('type:process is:running');
      assert.equal(await role('option', /Preview server/).count(), 1);
      await search.press('Enter');
      await role('region', 'Process').getByText('Preview server', { exact: true }).first().waitFor();
      await page.keyboard.press(mod + '+k');
      await search.fill('type:note');
      await role('option', /Release checklist/).waitFor();
      assert.equal(await page.getByText(/Private sketch caption/).count(), 0);
      await capture('notes');
      await search.fill('type:note Private sketch caption');
      await page.getByText('No matching notes on this device.').waitFor();
      await search.fill('Release checklist');
      await search.press('Enter');
      await role('textbox', 'Note title').waitFor();
      assert.equal(await role('textbox', 'Note title').inputValue(), 'Release checklist');
      await button('Done').click();
      await role('dialog', 'Note').waitFor({ state: 'hidden' });
      await page.keyboard.press(mod + '+k');
      await search.fill('type:bot');
      assert.equal(await role('option', /Scout/).count(), 1);
      await search.fill('type:thread is:waiting');
      await role('option', /Question/).click();
      await role('region', 'Question').getByText('Which device should go offline first?').waitFor();
      await page.keyboard.press(mod + '+k');
      await search.fill('type:thread is:waiting reconnect test');
      await role('option', /Approval required/).click();
      await role('region', 'Approval required').waitFor();
      await capture('original');
    },
  },
  processBlock: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone, mod }) {
      if (!mac && !phone) await button(/^Show Sessions/).click();
      await button('New Session on build').click();
      await role('form', 'New Session').getByLabel('Start with').selectOption({ label: 'Thread' });
      await button('Start').click();
      await role('textbox', 'Message Thread').waitFor();
      // The new Session is visible under the closing sheet. Global
      // accelerators stay suppressed until the dialog has unmounted.
      await page.locator('[role="dialog"], [role="alertdialog"]').first().waitFor({ state: 'detached' });
      await page.keyboard.press(mod + '+k');
      await role('combobox', 'Search work and commands').fill('>open a process');
      await role('option', /Open a Process/).click();
      await button('New Process').click();
      await role('textbox', 'Command').fill('bun run check');
      await role('textbox', 'Name').fill('Project checks');
      await button('Review placement').click();
      await button('Approve and start').click();
      await role('heading', 'Project checks').waitFor();
      await button(/^Close Process /).click();
      // Closing a split can focus the first Block in the fixture. The
      // phone shows only the selected Block, so return to the native one.
      if (phone) await role('tab', /^Thread /).click();
      await role('textbox', 'Message Thread').waitFor();
      const add = async () => {
        await button('New tab').click();
        await role('menuitem', 'Open a Process…').click();
        await button(/^Preview server/).click();
        await role('group', 'Terminal Preview server').locator('canvas').waitFor();
        await button('Take over').waitFor();
        await terminalDrawn(page);
      };
      await add();
      await capture('attached');
      await button(/^Close Process /).click();
      await role('textbox', 'Message Thread').waitFor();
      await add();
      await button('Take over').click();
      await page.getByText('You have input', { exact: true }).waitFor();
      await terminalDrawn(page);
      await capture('reopened');
    },
  },
  processes: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone }) {
      if (!mac && !phone) await button(/^Show Sessions/).click();
      await button('Processes').click();
      await button(/^Preview server/).waitFor();
      await button(/T3 · Weave.*Review/).waitFor();
      await capture('list');
      await button(/T3 · Weave.*Review/).click();
      await page.getByText(/Shared monthly limit USD 5/).waitFor();
      await button('Approve once').waitFor();
      await capture('external-command');
      await button('Deny').click();
      await page.getByText('Command denied.').waitFor();
      await button('New Process').click();
      if (await button('Command').getAttribute('aria-pressed') !== 'true')
        throw new Error('A new Process should default to a fresh command');
      await role('textbox', 'Command').fill('bun run check');
      await role('textbox', 'Name').fill('Check the app');
      await role('combobox', 'Computer').selectOption({ label: 'Homelab' });
      await capture('resources');
      await button('Review placement').click();
      await page.getByText(/Check the app · Homelab · weave/).waitFor();
      await button('Approve and start').waitFor();
      await capture('plan');
      await button('Back').click();
      await button('Back').click();
      await button(/^Preview server/).click();
      const terminal = role('group', 'Terminal Preview server');
      await terminal.locator('canvas').waitFor();
      await button('Take over').waitFor();
      await terminalDrawn(page);
      await capture('running');
      await terminal.locator('canvas').click();
      await page.keyboard.type('work');
      await button('Give Pi input').click();
      await button('Hand over').click();
      await button('Take over').waitFor();
      await button('Extend').click();
      await capture('extend');
      await button('Extend once').click();
      await button('Details').click();
      await page.getByText('0.042', { exact: true }).waitFor();
      await button('Close').first().click();
      await button('Stop').click();
      await button('Stop Process').click();
      await page.getByText('Published revision 43').waitFor();
      await terminalDrawn(page);
      await capture('stopped');
    },
  },
  nativeSession: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone }) {
      if (!mac && !phone) await button(/^Show Sessions/).click();
      await button('New Session on build').click();
      const start = role('form', 'New Session').getByLabel('Start with');
      await start.selectOption({ label: 'Thread' });
      assert.deepEqual(await start.getByRole('option').allTextContents(), ['Thread']);
      await capture('start');
      await button('Start').click();
      await role('textbox', 'Message Thread').waitFor();
      await page.getByText('No home', { exact: true }).first().waitFor();
      await capture('view');
    },
  },
  promote: {
    mock: 'home',
    async run({ page, mod, phone, role, button, capture }) {
      if (phone) await role('tab', 'Home').click();
      const needs = role('region', 'Needs you');
      await needs.getByRole('button', { name: /Open Thread Fix the reconnect test/ }).click();
      const approval = role('region', 'Approval required');
      await approval.waitFor();
      const draft = role('textbox', 'Message Thread');
      await draft.fill('Check the first connection as well.');
      await button('Thread actions').click();
      const action = role('menuitem', 'Turn into Bot');
      await action.waitFor();
      await capture('menu');
      await action.click();
      const dialog = role('dialog', 'Turn into Bot');
      await dialog.waitFor();
      await role('textbox', 'Name').fill('Watchtower');
      await role('textbox', 'Standing instructions (optional)').fill('Check reconnect behavior on both devices. Flag any gaps in replay.');
      await capture('name');
      assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
      await button('Turn into Bot').click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await button('Copy Thread ID').textContent(), 'Watchtower');
      assert.equal(await draft.inputValue(), 'Check the first connection as well.');
      await approval.getByText('Edit src/host/reconnect.test.ts on a').waitFor();
      await capture('unchanged');
      await page.keyboard.press(mod + '+k');
      await role('combobox', 'Search work and commands').fill('type:bot Watchtower');
      const result = role('option', /Watchtower/);
      await result.waitFor();
      assert.equal(await result.count(), 1);
      await capture('search');
      await result.click();
      await button('Allow').waitFor();
      await button('Thread actions').click();
      await role('menuitem', 'Close Thread').waitFor();
      assert.equal(await action.count(), 0);
    },
  },
  named: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone }) {
      if (!mac && !phone) await button(/^Show Sessions/).click();
      await button('New Bot').click();
      await role('textbox', 'Name').fill('Keeper');
      await role('textbox', 'Standing instructions (optional)').fill('Review the weekly release notes and flag missing tests.');
      await capture('create');
      await button('Create Bot').click();
      await page.getByText('Message Keeper', { exact: true }).waitFor();
      await role('textbox', 'Message Thread').fill('Review the reconnect fix');
      await button('Send').click();
      await page.locator('[data-slot="message-response"]').filter({ hasText: 'Review the reconnect fix' }).waitFor();
      await capture('thread');
      await button('Thread schedules').click();
      await button('New schedule').click();
      await role('textbox', 'Schedule name').fill('Release review');
      await role('textbox', 'Message').fill('Review the release notes and flag missing tests.');
      await button('Create schedule').click();
      await page.getByText('Release review', { exact: true }).first().waitFor();
      await capture('schedule');
    },
  },
  rich: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone, mod }) {
      if (!mac && !phone) await button(/^Show Sessions/).click();
      await button('Fix the reconnect test').click();
      await button('Allow').click();
      await page.getByText('Allowed', { exact: true }).waitFor();
      await role('textbox', 'Message Thread').fill('Compare reconnect times and show the fix.');
      await button('Send').click();
      const panel = role('figure', 'Time to reconnect');
      const frame = panel.locator('iframe').contentFrame();
      const change = frame.getByRole('button', { name: 'Show difference' });
      await change.waitFor();
      if (mac) await change.press('Enter');
      else await change.tap();
      await frame.getByText('Saved 620 ms').waitFor();
      await capture('reply');
      const picker = role('combobox', 'Revision of Time to reconnect');
      await picker.selectOption('1');
      await frame.getByText('650 ms').waitFor();
      await picker.selectOption('2');
      await frame.getByText('480 ms').waitFor();
      await button('Expand Time to reconnect').click();
      await button('Zoom in').click();
      await button('Reset zoom').getByText('125%').waitFor();
      await capture('expanded');
      const dismiss = async () => {
        await page.keyboard.press('Escape');
        await page.locator('[role="dialog"]').first().waitFor({ state: 'detached' });
      };
      await dismiss();
      await button(/Show .*png/).click();
      await role('dialog', /.*png/).waitFor();
      await dismiss();
      await button(/^timeout\.ts/).first().click();
      await role('dialog', 'timeout.ts').getByText('480', { exact: false }).first().waitFor();
      await capture('file');
      await dismiss();
      await button('Review changes').click();
      await role('textbox', 'Filter paths').or(role('searchbox', 'Filter paths')).fill('timeout');
      await page.getByText(/1100/).first().waitFor();
      await capture('edit');
      await button('Working Tree').click();
      await role('combobox', 'Compare Working Tree revisions').waitFor();
      await page.getByText(/timeout\.ts/).last().waitFor();
      await dismiss();
      await button('Thread actions').click();
      await role('menuitem', 'Conversation outline').click();
      await page.getByLabel('Search prompts', { exact: true }).fill('Compare');
      await role('option', /Compare reconnect times/).waitFor();
      await dismiss();
      await page.keyboard.press(mod + '+f');
      await page.getByPlaceholder('Find in messages').fill('Reconnects are faster');
      await capture('search');
      await page.keyboard.press('Escape');
      const related = async () => {
        await button('Thread actions').click();
        await role('menuitem', 'Related Threads').click();
      };
      await related();
      await button(/^Started here/).click();
      await page.getByText('The follow-up passed.').waitFor();
      await related();
      await button(/^Started by/).click();
      await frame.getByText('480 ms').waitFor();
    },
  },
  paired: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone, mod }) {
      const settings = role('dialog', 'Settings');
      const route = async (enabled: boolean) => {
        await page.keyboard.press(mod + '+,');
        await settings.getByRole('tab', { name: 'Connections' }).click();
        const toggle = settings.getByRole('checkbox', { name: 'AG-UI for Threads' });
        if (await toggle.isChecked() !== enabled) await toggle.click();
        assert.equal(await toggle.isChecked(), enabled);
        if (enabled) await capture('preference');
        await page.keyboard.press('Escape');
        await settings.waitFor({ state: 'hidden' });
      };
      const conversation = role('region', 'Thread conversation');
      for (const path of ['native', 'ag-ui']) {
        await route(path === 'ag-ui');
        // A fresh page recreates the same synthetic journal.
        await page.reload();
        // The phone restores the previously selected view after reload.
        if (!mac && !phone) await button(/^Show Sessions/).click();
        const thread = button('Fix the reconnect test');
        if (phone) await thread.or(conversation).first().waitFor();
        if (!phone || !await conversation.isVisible()) await thread.click();
        await button('Allow').waitFor();
        assert.equal(await conversation.getAttribute('data-interaction'), path);
        await capture(path);
        await button('Allow').click();
        await page.getByText('Allowed', { exact: true }).waitFor();
        await role('textbox', 'Message Thread').fill('Check the other device');
        await button('Send').click();
        await conversation.locator('[data-slot="message-response"]').filter({ hasText: /^Check the other device$/ }).waitFor();
        await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[aria-label="Message Thread"]')?.value === '');
        await capture(path + '-sent');
      }
    },
  },
  native: {
    mock: 'native',
    async run({ button, role, capture, page, mac, phone }) {
      if (!mac && !phone) await button(/^Show Sessions/).click();
      await button('Fix the reconnect test').click();
      await button('Allow').waitFor();
      await capture('approval');
      const draft = role('textbox', 'Message Thread');
      await draft.fill('Keep this draft across a switch.');
      await button('Thread resources').click();
      await role('combobox', 'Environment').selectOption({ label: 'Files only' });
      if (await role('combobox', 'Computer').count()) throw Error('A files-only tree must not offer a Computer');
      await capture('files-only');
      await role('combobox', 'Environment').selectOption({ label: 'build · personal' });
      await role('combobox', 'Computer').selectOption({ label: 'Homelab' });
      await capture('resources');
      await button('Apply to Thread').click();
      await page.getByTitle('Weave · build · Homelab', { exact: true }).waitFor();
      if (await draft.inputValue() !== 'Keep this draft across a switch.') throw Error('Changing a selection lost the draft.');
      await draft.fill('');
      await button('Thread resources').click();
      await button('Use Session defaults').click();
      await button('Apply to Thread').click();
      await page.getByTitle('Weave · web · Automatic', { exact: true }).waitFor();
      await button('Change home Session').click();
      await role('textbox', 'Session ID').fill('b');
      await button('Set home').click();
      await page.getByText('Home · b').waitFor();
      await page.getByText('Edit src/host/reconnect.test.ts on a').last().waitFor();
      await capture('moved');
      await button('Allow').click();
      await page.getByText('Allowed', { exact: true }).waitFor();
      await button('Thread actions').click();
      await role('menuitem', 'Close Thread').click();
      await button('Close permanently').click();
      await page.getByText('Closed', { exact: true }).waitFor();
      await capture('closed');
    },
  },
  inbox: {
    mock: 'inbox',
    async run({ page, phone, role, button, mod, capture }) {
      if (phone) await role('tab', 'Home').click();
      const needs = role('region', 'Needs you');
      const row = (name: RegExp) => needs.getByRole('button', { name });
      await row(/Permission 2.*New.*Expires/).waitFor();
      await row(/Scout.*Seen/).waitFor();
      await capture('home');
      await page.keyboard.press(mod + '+,');
      const settings = role('dialog', 'Settings');
      await settings.getByRole('tab', { name: 'Notifications' }).click();
      await settings.getByText('Request alerts').scrollIntoViewIfNeeded();
      await capture('alerts');
      await settings.getByRole('button', { name: 'Enable' }).click();
      await settings.getByText(/Notifications allowed/).waitFor();
      await settings.getByRole('combobox', { name: 'Questions', exact: true }).selectOption('inbox');
      await capture('notifications');
      await settings.getByRole('tab', { name: 'Connections' }).click();
      await settings.getByRole('region', { name: 'Public Edge' }).getByText(/3 queued/).waitFor();
      await settings.getByText('Rate limited', { exact: true }).waitFor();
      await settings.getByText('2 pending', { exact: true }).waitFor();
      await settings.getByText('Nightly build', { exact: true }).waitFor();
      await capture('connections');
      await page.keyboard.press('Escape');
      await row(/Review requested/).click();
      const review = role('dialog', 'Review requested');
      await review.getByText(/Please review the new tab order/).waitFor();
      await capture('review');
      await review.getByRole('button', { name: 'Close', exact: true }).click();
      await row(/Review requested.*Seen/).click();
      await review.getByRole('button', { name: 'Dismiss' }).click();
      await row(/Review requested/).waitFor({ state: 'hidden' });
      await row(/Offline/).click();
      await role('dialog', 'Request offline').waitFor();
      await button('Close').click();
      await row(/Nightly report/).click();
      const report = role('dialog', 'Question');
      await report.getByText('Which results should the report include?').waitFor();
      await report.getByText(/^Expires /).waitFor();
      await capture('question');
      await report.getByRole('button', { name: 'Close', exact: true }).click();
      await row(/Nightly report.*Seen/).click();
      await report.getByRole('button', { name: 'Submit', exact: true }).click();
      const ended = role('dialog', 'No longer waiting');
      await ended.waitFor();
      await capture('resolved');
      await ended.getByRole('button', { name: 'Close', exact: true }).click();
      await row(/Nightly report/).waitFor({ state: 'detached' });
      await row(/Permission 2/).click();
      const focused = (id: string) => page.waitForFunction((id) => document.activeElement?.getAttribute('data-request-id') === id, id);
      await focused('focus-permission');
      await capture('second');
      await page.keyboard.press(mod + '+k');
      await role('option', /Permission 2.*Seen/).waitFor();
      await role('option', /Permission 1/).click();
      await focused('desk-permission');
      assert.equal(await page.locator('[data-request-id]').count(), 2);
    },
  },
  home: {
    mock: 'list',
    async run({ page, mod, phone, role, button, capture }) {
      if (phone) await role('tab', 'Home').click();
      const needs = role('region', 'Needs you');
      await needs.getByText(/Fix the flaky reconnect test/).first().waitFor();
      if (phone) await page.setViewportSize({ width: 320, height: 568 });
      await page.keyboard.press(mod + '+k');
      const search = role('combobox', 'Search work and commands');
      const filters = ['type:bot is:waiting', 'type:thread is:pinned'];
      for (const query of filters) {
        await search.fill(query);
        await button('Filter results').click();
        await role('menuitem', 'Pin search to Home').click();
        await page.getByText('Search pinned to Home', { exact: true }).waitFor();
      }
      await button('Close search').click();
      await button(/Open search Threads.*Pinned, 0 results/).waitFor();
      if (phone) {
        assert.equal(await page.locator('#root').evaluate((node) => node.getBoundingClientRect().top), 0, 'Closing filters shifted the phone app');
        await capture('compact');
        await page.setViewportSize({ width: devices.phone.width, height: devices.phone.height });
      }
      await button('Pin Bring Alpha back').click();
      const saved = button(/Open search Threads.*Pinned, 1 result$/);
      await saved.waitFor();
      const pinned = role('region', 'Pinned').getByRole('button', { name: 'Unpin Bring Alpha back' });
      await pinned.waitFor();
      await capture('pinned');
      await page.reload();
      await saved.click();
      assert.equal(await search.inputValue(), filters[1]);
      await role('option', /Bring Alpha back/).waitFor();
      await button('Close search').click();
      await button(/Unpin search Threads/).click();
      await saved.waitFor({ state: 'hidden' });
      await pinned.click();
      await button('Pin Bring Alpha back').waitFor();
      await page.keyboard.press(mod + '+Shift+u');
      await needs.waitFor({ state: 'hidden' });
      await page.getByText('Permission required', { exact: true }).first().waitFor();
    },
  },
  actions: {
    mock: 'desk',
    async run({ page, mod, role, button, capture }) {
      await page.keyboard.press(mod + '+k');
      const search = role('combobox', 'Search work and commands');
      const query = 'type:thread is:waiting flaky';
      await search.fill(query);
      await role('option', /flaky reconnect/).waitFor();
      await search.press(mod + '+Enter');
      await role('option', 'Pin to Home').click();
      await role('option', 'Unpin from Home').waitFor();
      await capture('selected');
      await page.keyboard.press('Escape');
      assert.equal(await search.inputValue(), query);
      await search.fill('type:thread is:pinned');
      await role('option', /flaky reconnect/).waitFor();
      await search.press(mod + '+Enter');
      await role('option', /New worktree from here/).click();
      assert.match(await button('Start from').innerText(), /fix-reconnect/);
    },
  },
  commands: {
    mock: 'desktop',
    async run({ page, mod, role, capture }) {
      await page.keyboard.press(mod + '+k');
      const search = role('combobox', 'Search work and commands');
      const top = () => search.evaluate((node) => node.getBoundingClientRect().top);
      await role('dialog', 'Commands').evaluate(async (node) => {
        await Promise.all(node.getAnimations().map((animation) => animation.finished));
      });
      // WebKit exposes the guards beside the dialog to VoiceOver. The whole
      // page must have no unnamed buttons, and tabbing must still wrap.
      assert.equal(await role('button', '').count(), 0, 'Unnamed button at the edge of the palette');
      await search.press('Shift+Tab');
      await page.waitForFunction(() => document.activeElement?.matches('[role="dialog"] button'));
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search work and commands');
      const anchored = await top();
      for (const [query, title] of [
        ['>new session', 'New Session'], ['>ns', 'New Session'], ['>wait', 'Next Waiting Request'],
        ['>vd', 'Open Virtual Desktop'], ['>wt', 'New Worktree'],
      ]) {
        await search.fill(query);
        await page.getByRole('option', { selected: true }).filter({ hasText: title }).waitFor();
        assert(Math.abs(await top() - anchored) < 1, 'Search moved when the result count changed');
      }
      await capture('worktree');
      await search.press('Enter');
      assert.equal(await role('tab', 'New worktree').getAttribute('aria-selected'), 'true');
    },
  },
  focus: {
    mock: 'desk',
    async run({ page, phone, mac, mod, role, button }) {
      const composer = (id: string) => page.locator('[data-block-id="' + id + '"]').getByRole('textbox', { name: 'Message agent' });
      const draft = 'Keep this draft on the left.';
      await composer('review').fill(draft);
      if (phone) await role('tab', /Keep focus after/).click();
      else await page.keyboard.press(mod + '+Alt+ArrowRight');
      const other = composer('focus');
      await other.waitFor();
      if (!phone) {
        await page.waitForFunction(() => document.activeElement?.closest('[data-block-id="focus"]'));
        const touch = await page.evaluate(() => navigator.maxTouchPoints > 0 && !matchMedia('(hover: hover)').matches);
        assert.equal(await other.evaluate((node) => node === document.activeElement), !touch);
        if (!touch) {
          const reply = 'Send to the selected thread.';
          await page.keyboard.type(reply);
          await page.keyboard.press('Enter');
          await page.locator('[data-block-id="focus"]').getByText(reply, { exact: true }).waitFor();
        }
      }
      if (phone) await role('tab', /Keep closed threads/).click();
      else await page.keyboard.press(mod + '+Alt+ArrowLeft');
      assert.equal(await composer('review').inputValue(), draft);
      if (!mac && !phone) {
        assert(await composer('review').evaluate((node) => node.clientWidth > 300), 'iPad split composer is too narrow');
        await button(/^Show Sessions/).click();
        const sidebar = role('dialog', 'Sidebar');
        await sidebar.waitFor();
        await page.keyboard.press('Escape');
        await sidebar.waitFor({ state: 'hidden' });
        assert.equal(await composer('review').inputValue(), draft);
      }
    },
  },
  rails: {
    mock: 'desk',
    async run({ page, phone, role, capture }) {
      const rail = (id: string) => page.locator((phone ? '' : '[data-block="' + id + '"] ') + '[data-slot="block-rail"]');
      const draft = 'Keep the left draft.';
      const left = page.locator('[data-block-id="review"]');
      const composer = left.getByRole('textbox', { name: 'Message agent' });
      await composer.fill(draft);
      await capture('threads');
      if (phone) await role('tab', /Keep focus after/).click();
      const right = rail('focus');
      const find = right.getByRole('button', { name: 'Find in Block' });
      if (await find.isVisible()) await find.click();
      else {
        await right.getByTitle('More', { exact: true }).click();
        await role('menuitem', 'Find in thread…').click();
      }
      const field = page.locator('[data-block-id="focus"]').getByRole('textbox', { name: 'Find in thread' });
      await field.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Find in thread');
      await field.fill('keyboard');
      await field.press('Escape');
      if (phone) await role('tab', /Keep closed threads/).click();
      assert.equal(await composer.inputValue(), draft);
      await rail('review').getByRole('button', { name: 'Review thread changes' }).click();
      const changes = role('dialog', /Thread changes/);
      await changes.getByText('src/recent.ts', { exact: true }).filter({ visible: true }).first().waitFor();
      await page.keyboard.press('Escape');
      await changes.waitFor({ state: 'hidden' });
      assert.equal(await composer.inputValue(), draft);
    },
  },
  tabs: {
    mock: 'session',
    async run({ page, phone, role, button, capture }) {
      const picker = page.locator('[data-slot="tab-picker"]');
      const active = phone ? picker.locator(':scope > div').first()
        : role('tablist', 'Tabs').getByRole('tab', { selected: true });
      const highlighted = () => active.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.backgroundColor, style.borderTopColor].map((color) =>
          color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)');
      });
      await active.waitFor();
      assert.deepEqual(await highlighted(), [true, true], 'Selected tab should stand out among multiple tabs');
      await capture('multiple');
      if (phone) {
        await picker.getByRole('button').click();
        await role('menuitem', 'Notes').click();
        await picker.getByRole('button').click();
        await role('menuitem', 'Close tab').click();
      } else {
        await button('Close tab Notes').click();
      }
      await button('Close tab').click();
      if (phone) await button(/^Tab .*1 of 1/).waitFor();
      else await role('tab', 'Notes').waitFor({ state: 'hidden' });
      await capture('single');
      assert.deepEqual(await highlighted(), [false, false], 'A sole tab should have no inset fill or outline');
      await button('New tab').click();
      await role('menuitem', 'New terminal').click();
      if (phone) await button(/^Tab .*2 of 2/).waitFor();
      else await role('tablist', 'Tabs').getByRole('tab').nth(1).waitFor();
      await capture('added');
      assert.deepEqual(await highlighted(), [true, true], 'Adding a second tab should restore the selected fill and outline');
    },
  },
  remoteThread: {
    mock: 'session',
    async run({ phone, role, button, capture }) {
      if (phone) return;
      await button('New tab').click();
      await role('menuitem', 'Thread on another Host').hover();
      await role('menuitem', /Diagnose upload failures.*build/).click();
      const remote = 'build · Diagnose upload failures';
      await role('group', 'Block, ' + remote).waitFor();
      await button(remote + ' actions').click();
      await role('menuitem', 'Close thread…').click();
      const confirm = role('alertdialog', 'Close thread on build?');
      await confirm.waitFor();
      await capture('close');
      await confirm.getByRole('button', { name: 'Keep it open' }).click();
      await button('Close ' + remote).click();
      await role('group', 'Block, ' + remote).waitFor({ state: 'hidden' });
      await button('New tab').click();
      await role('menuitem', 'Thread on another Host').hover();
      await role('menuitem', /Diagnose upload failures.*build/).waitFor();
    },
  },
  split: {
    mock: 'desktop',
    async run({ page, phone, mod, role }) {
      // Cancelling restores the opener. Choosing a terminal must leave the new
      // Block selected after the menu has completed its focus restoration.
      if (phone) await role('tab', /Virtual Desktop/).click();
      else {
        // The thread has extra tools, but its layout buttons must line up with the Screen's.
        const rails = await page.locator('[data-slot="block-rail"]').evaluateAll((rows) => rows.map((row) => {
          const right = row.getBoundingClientRect().right;
          const actions = [...row.querySelectorAll<HTMLButtonElement>('[data-slot="block-actions"] button')];
          return actions.map((button) => [button.title, Math.round(right - button.getBoundingClientRect().right)]);
        }));
        assert.equal(rails.length, 2);
        assert.deepEqual(rails[0].map(([label]) => label), ['Split Right', 'Split Down', 'Float', 'Zoom', 'More', 'Close']);
        assert.deepEqual(rails[0], rails[1]);
      }
      const original = role('button', 'Open desktop');
      await original.focus();
      const menu = role('menu', 'New Block');
      await page.keyboard.press(mod + '+o');
      await menu.waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.textContent === 'Open desktop');
      await page.keyboard.press(mod + '+o');
      const directory = role('menuitem', 'From this directory');
      await directory.press('ArrowRight');
      await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]')?.getAttribute('aria-label') === 'From this directory');
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(() => document.activeElement?.textContent === 'From this directory');
      await page.keyboard.press('ArrowRight');
      await role('menuitem', /nvim protocol/).click();
      // A hidden submenu may still have to run its focus cleanup.
      await page.waitForFunction(() => !document.querySelector('[role="menu"]'));
      const terminal = phone ? role('tab', /nvim protocol/) : role('group', 'Block, nvim protocol/src/terminals.rs');
      await terminal.waitFor();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(await terminal.getAttribute(phone ? 'aria-selected' : 'data-focused'), 'true');
    },
  },
  worktree: {
    mock: 'desk',
    async run({ page, mod, role, button, capture }) {
      await page.keyboard.press(mod + '+Alt+n');
      const base = button('Start from');
      assert.match(await base.innerText(), /origin\/main/);
      const branch = role('textbox', 'New branch');
      await branch.fill('feature/desktop');
      await base.click();
      await role('combobox', 'Find a base').fill('origin/unknown');
      await role('option', /origin\/unknown/).click();
      await button('Create and start').click();
      await page.getByText(/Couldn.t fetch origin\/unknown/).waitFor();
      assert.equal(await branch.inputValue(), 'feature/desktop');
      await capture('retry');
      await base.click();
      await role('option', /^feature\/terminal-tabs/).click();
      await button('Add a first message').click();
      const message = 'Keep keyboard focus on the selected tab.';
      await role('textbox', 'First message').fill(message);
      await button('Start and send').click();
      await role('dialog', 'New Session').waitFor({ state: 'hidden' });
      await page.getByText(message, { exact: true }).first().waitFor();
    },
  },
  thread: {
    mock: 'review',
    async run({ page, mod, role, button, capture }) {
      // The scroller adjusts this sibling in a ResizeObserver, before paint.
      // Even a 0.01ms height transition can leave WebKit one frame behind.
      const instant = await page.locator('[data-message-scroller-spacer]').first().evaluate((element) => {
        const style = getComputedStyle(element);
        return style.transitionProperty === 'none' || style.transitionDuration.split(',').every((time) => parseFloat(time) === 0);
      });
      assert(instant, 'Reduce Motion must leave the transcript spacer unanimated');
      await page.keyboard.press(mod + '+f');
      const find = role('textbox', 'Find in thread');
      await find.fill('recent');
      await button('Next match').click();
      await role('search', 'Find in thread').getByText(/^2 of /).waitFor();
      await find.press('Escape');
      const message = role('textbox', 'Message agent');
      await message.fill('Keep my draft.');
      await button('Quote in reply').last().click();
      assert.match(await message.inputValue(), /^Keep my draft\.\n\n> Closed threads now disappear/);
      await capture('quote');
    },
  },
  navigation: {
    mock: 'running',
    async run({ page, role, button, capture }) {
      await button(/^Jump to next request/).click();
      await page.getByText('Request 2 of 4').waitFor();
      const requests = role('group', 'Pending requests');
      const latest = button('Jump to latest message');
      await latest.waitFor();
      const transcript = page.locator('[data-slot="message-scroller-viewport"]');
      const [view, next, end] = await Promise.all([transcript.boundingBox(), requests.boundingBox(), latest.boundingBox()]);
      assert(view && next && end && Math.min(next.y, end.y) >= view.y + view.height - 1, 'Navigation covers the request');
      await capture('request');
      await latest.click();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-slot="message-scroller-viewport"]');
        return el && el.scrollHeight - el.clientHeight - el.scrollTop < 8;
      });
      await latest.waitFor({ state: 'hidden' });
      await button(/^Jump to previous request/).waitFor();
      await checkWaveform(page);
    },
  },
  bot: {
    mock: 'list',
    async run({ page, role, button, capture }) {
      const bots = role('group', 'Bots');
      if (!await bots.isVisible()) await button(/Show Sessions|Show sidebar/).first().click();
      await bots.getByRole('button', { name: /Gardener/ }).click();
      await button(/^Gardener, .*: about this Bot/).click();
      await page.getByText(/Waits up to 30 minutes/).scrollIntoViewIfNeeded();
      await capture('policy');
      await role('tab', 'Schedules').click();
      await button('History for weekly-prune').click();
      const runs = role('list', 'Recent runs of weekly-prune');
      await runs.getByText('Completed').waitFor();
      await runs.getByText('Skipped').waitFor();
      await capture('history');
      await button('Pause weekly-prune').click();
      await button('Resume weekly-prune').click();
      await button('Pause weekly-prune').waitFor();
    },
  },
  appWindows: {
    mock: 'apps',
    async run({ page, phone, mac, mod, role, button, capture }) {
      // These two windows have the same app, bundle and PID. One is already in another worktree.
      const picker = async () => {
        await page.keyboard.press(mod + '+Shift+a');
        await role('option', /Release notes.*Go to fix-reconnect/).waitFor();
      };
      await picker();
      await role('option', /weave — docs.*Keep here/).waitFor();
      await role('region', 'Windows in use').getByText('Project brief.pdf').waitFor();
      const destination = page.getByText('Go to fix-reconnect', { exact: true });
      assert(await destination.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'Session destination was clipped');
      await capture('picker');
      const filter = role('combobox', 'Filter windows');
      await filter.fill('Project brief');
      await page.keyboard.press('Enter');
      assert.equal(await role('option', /Project brief/).count(), 0);
      await role('region', 'Windows in use').getByText(/Return it from the Virtual Desktop/).waitFor();
      await filter.fill('');
      await role('option', /weave — docs/).click();
      if (phone) await role('tab', 'weave — docs · Safari').waitFor();
      else await role('group', 'Block, weave — docs · Safari').waitFor();
      await button('Control').click();
      await button(/^(Stop controlling|Stop$)/).first().waitFor();
      await capture('control');
      await page.keyboard.press('Escape');
      await page.keyboard.press(mod + '+k');
      await role('combobox', 'Search work and commands').fill('type:app');
      await role('option', /Release notes/).waitFor();
      assert.equal(await page.getByRole('option').count(), 2);
      await capture('search');
      await role('option', /Release notes/).click();
      await button('Open window').waitFor();
      assert.equal(await button('Disconnect screen').count(), 0);
      await capture('other');
      await picker();
      await role('option', /weave — docs.*Go to main/).waitFor();
      await capture('assigned');
      await role('option', /weave — docs/).click();
      const control = await button('Control').elementHandle();
      assert(control);
      await control.waitForElementState('enabled');
      assert.equal(await control.getAttribute('aria-pressed'), 'false');
      await capture('return');
      if (!phone) {
        // Zoom temporarily unmounts the adjacent Block. Moving back to it
        // must restore keyboard focus there without reconnecting the window.
        const app = role('group', 'Block, weave — docs · Safari');
        const thread = page.locator('[data-block="review"]');
        const viewer = app.locator('canvas').first();
        const canvas = await viewer.elementHandle();
        await button('Control').focus();
        await page.keyboard.press(mod + '+Shift+Enter');
        await thread.waitFor({ state: 'hidden' });
        await page.keyboard.press(mod + '+Shift+Enter');
        await thread.waitFor();
        // The portrait tablet puts the window below the Thread.
        await page.keyboard.press(mod + (mac ? '+Alt+ArrowLeft' : '+Alt+ArrowUp'));
        await page.waitForFunction(() => document.querySelector('[data-block="review"][data-focused]'));
        await page.keyboard.press(mod + (mac ? '+Alt+ArrowRight' : '+Alt+ArrowDown'));
        await page.waitForFunction(() => document.querySelector('[data-focused] [data-block-id] canvas'));
        assert.equal(await app.getAttribute('data-focused'), 'true');
        assert(await viewer.evaluate((node, before) => node === before, canvas), 'Changing focus reconnected the App');
      }
      await page.keyboard.press(mod + '+w');
      await button('Disconnect screen').waitFor({ state: 'hidden' });
      await picker();
      await role('option', /weave — docs.*Keep here/).waitFor();
      await page.keyboard.press('Escape');
    },
  },
  apps: {
    mock: 'desktop',
    async run({ page, phone, role, button, capture }) {
      if (phone) await role('tab', /Virtual Desktop/).click();
      await button('Open desktop').click();
      await button('Zoom view').waitFor();
      await button('Bring a window here').click();
      await button('Open an app…').click();
      const query = role('combobox', 'Filter apps');
      await role('option', /TextEdit/).waitFor();
      await capture('picker');
      await query.fill('Preview');
      await query.press('Enter');
      await button('Open app').waitFor();
      await capture('confirm');
      assert(await button('Back').evaluate((node) => node === document.activeElement));
      await button('Back').click();
      assert.equal(await query.inputValue(), 'Preview');
      await role('option', /Preview/).click();
      await button('Open app').click();
      await page.getByText(/Preview started without/).waitFor();
      await capture('no-window');
      await button('Refresh apps').click();
      assert.equal(await query.inputValue(), 'Preview');
      await query.fill('TextEdit');
      await role('option', /TextEdit/).click();
      await button('Open app').click();
      await page.getByText('1 window', { exact: true }).waitFor();
      await button('Restore windows').click();
      await button('Bring a window here').click();
      await role('option', /TextEdit/).waitFor();
      await button('Open an app…').click();
      await role('option', /Preview/).waitFor();
      assert.equal(await role('option', /TextEdit/).count(), 0);
      await button('Choose a window').click();
      await role('option', /TextEdit/).waitFor();
      await page.keyboard.press('Escape');
      await button('Disconnect screen').click();
      await button('Open desktop').waitFor();
    },
  },
  desktop: {
    mock: 'desktop',
    async run({ page, phone, mac, role, button, capture }) {
      if (phone) await role('tab', /Virtual Desktop/).click();
      await button('Open desktop').click();
      for (const app of [/Notes/, /Calculator/]) {
        await button('Bring a window here').click();
        await role('option', app).click();
        await role('dialog', 'Bring a window here').waitFor({ state: 'hidden' });
      }
      await button('Manage windows').click();
      await role('menuitem', 'Tile windows').click();
      const desktop = role('group', 'Virtual Desktop');
      const canvas = desktop.locator('canvas');
      await canvas.waitFor();
      const fit = await canvas.evaluate((element) => element.clientWidth);
      const original = await canvas.elementHandle();
      assert(original);
      if (mac) {
        // Replacing a viewer here would also release the Host's last display lease.
        for (const [operation, next] of [['Zoom', 'Unzoom'], ['Unzoom', 'Zoom'], ['Float', 'Dock'], ['Dock', 'Float']]) {
          await button(operation + ' Virtual Desktop').click();
          await button(next + ' Virtual Desktop').waitFor();
          await button('Manage windows').waitFor();
          await original.waitForElementState('visible');
        }
      }
      const waitForWidth = (width: number) => page.waitForFunction((expected) => {
        const canvas = document.querySelector('[data-slot="screen-canvas"]');
        return canvas && Math.abs(canvas.clientWidth - expected) <= 1;
      }, width);
      await waitForWidth(fit);
      await button('Zoom view').click();
      await role('menuitemradio', '200%').click();
      await waitForWidth(fit * 2);
      await button('Zoom view, 200%').waitFor();
      await desktop.press('Escape');
      await waitForWidth(fit);
      await button('Control').click();
      const view = role('application', 'Virtual Desktop');
      await view.waitFor();
      await capture('tiled');
      await button('Type text').click();
      const field = role('textbox', 'Text to type on the Mac');
      const backspace = button('Press Backspace on the Mac');
      assert(await backspace.isDisabled());
      const picture = page.locator('[data-slot="screen-canvas"]');
      const bounds = await picture.boundingBox();
      assert(bounds);
      const landscape = bounds.width > bounds.height;
      await picture.click({ position: {
        x: bounds.width * (landscape ? 0.75 : 0.5),
        y: bounds.height * (landscape ? 0.5 : 0.75),
      } });
      await field.fill('192');
      assert(await backspace.isDisabled());
      await button('Type').click();
      assert.equal(await field.inputValue(), '');
      await backspace.click();
      await button('Press Left Arrow on the Mac').click();
      await button('Press Esc on the Mac').click();
      assert.equal(await button('Stop controlling').getAttribute('aria-pressed'), 'true');
      assert.equal(await field.evaluate((node) => document.activeElement === node), true);
      await capture('keys');
      await page.keyboard.press('Escape');
      await view.waitFor({ state: 'hidden' });
      assert.equal(await button('Control').getAttribute('aria-pressed'), 'false');
      await button('Manage windows').click();
      await role('menuitem', 'Return all windows').click();
      await role('group', 'Screen controls').getByText('View only').waitFor();
      await button('Disconnect screen').click();
      await button('Open desktop').waitFor();
      assert.equal(await original.evaluate((node) => node.isConnected), false);
    },
  },
};

// Exercise both motion preferences on the actual running Thread. A CSS regression can
// otherwise leave the right SVG markup but eight solid, unchanging bars.
async function checkWaveform(page: Page) {
  const wave = page.locator('[data-slot="thread-activity"][data-state="running"] [data-slot="spinner"]:visible').first();
  await wave.waitFor();
  const bars = wave.locator('rect');
  const still = await bars.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).transform));
  assert.equal(still.length, 8);
  assert(new Set(still).size >= 4, 'Reduce Motion should leave a shaped wave');
  assert.equal(await wave.evaluate((svg) => svg.getAnimations({ subtree: true }).length), 0);
  const box = await wave.boundingBox();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const phases = await bars.evaluateAll((nodes) => nodes.map((node) => node.getAnimations()[0]?.effect?.getTiming().delay));
  assert(!phases.includes(undefined) && new Set(phases).size === 8, 'The eight bars must be in different phases');
  assert.deepEqual(await wave.boundingBox(), box, 'Animation moved the activity indicator');
}

/** Compile the production decoder and player in a separate, offline test page. */
async function checkVideo(page: Page, directory: string) {
  const fixtures = ['h264.bin', 'hevc.bin'];
  for (const file of fixtures) {
    if (!await Bun.file(join(directory, file)).exists()) throw new Error('Missing ' + file + '. Generate both streams as described in screen/AGENTS.md.');
  }
  const script = await Bun.build({ entrypoints: [join(import.meta.dir, 'ui-video.ts')], target: 'browser' });
  if (!script.success) throw new Error(script.logs.join('\n'));
  const source = await script.outputs[0].text();
  const origin = 'https://weave.test';
  const moduleUrl = origin + '/ui-video.js';
  await page.route(/.*/, (route) => {
    const url = route.request().url();
    if (url === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Screen video</title>' });
    if (url === moduleUrl) return route.fulfill({ contentType: 'text/javascript', body: source });
    for (const file of fixtures) {
      if (url === origin + '/' + file) return route.fulfill({ path: join(directory, file) });
    }
    return route.abort();
  });
  await page.goto(origin);
  const results = await page.evaluate(async (url) => {
    const video: typeof import('./ui-video') = await import(url);
    return video.checkVideo();
  }, moduleUrl);
  assert(results.length, 'No supported video codecs');
  for (const { codec, pixels, corners, retries } of results) {
    assert.deepEqual(pixels.map(([w, h]) => [w, h]), [[640, 480], [640, 480], [480, 640], [480, 640]]);
    for (const [index, [, , r, g, b, a]] of pixels.entries()) {
      // Neutral chroma and limited-range luma 70 and 130 produce gray 63 and 133.
      const expected = index < 2 ? 63 : 133;
      assert(a === 255 && [r, g, b].every((value) => Math.abs(value - expected) <= 10), 'Wrong pixels for ' + codec);
      // Red and green above blue and yellow. Allow conversion and compression
      // differences, but catch flipped axes, lost chroma and swapped channels.
      const markers = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
      for (const [corner, rgb] of markers.entries()) {
        const actual = corners[index][corner];
        assert(actual[3] === 255 && rgb.every((value, channel) => Math.abs(actual[channel] - value) <= 40),
          `Wrong corner ${corner} for ${codec} frame ${index} (${actual})`);
      }
    }
    console.log('PASS', browser + '-video-' + codec, { frames: pixels.length, keyframesRequested: retries });
  }
}

const engine = await (browser === 'webkit' ? webkit : chromium).launch();
try {
  if (values['video-dir']) {
    const page = await engine.newPage({ serviceWorkers: 'block', offline: browser === 'chromium' });
    try {
      await checkVideo(page, resolve(values['video-dir']));
    } finally {
      await page.close();
    }
  }
  for (const [name, { width, height, idiom }] of Object.entries(devices)) {
    if (device !== 'all' && device !== name) continue;
    if (values.flow) assert(Object.hasOwn(flows, values.flow), 'Unknown flow ' + values.flow);
    for (const [flow, { mock, run }] of Object.entries(flows)) {
      if (values.flow && values.flow !== flow) continue;
      if (flow === 'folderSync' && name !== 'mac') continue;
      const id = [browser, name, flow].join('-');
      const page = await engine.newPage({
        viewport: { width, height }, isMobile: !!idiom, hasTouch: !!idiom, reducedMotion: 'reduce',
        // WebKit rejects even locally fulfilled navigations in offline mode.
        // Playwright's block shim tries to read navigator.serviceWorker
        // even in an opaque sandbox. Keep the sandbox and route guard intact.
        serviceWorkers: flow === 'rich' ? 'allow' : 'block', offline: browser === 'chromium',
      });
      const errors: string[] = [];
      page.setDefaultTimeout(6_000);
      page.on('pageerror', (error) => errors.push(error.message));
      const origin = 'https://weave.test';
      const start = origin + '/?mock=' + mock + (idiom ? '&idiom=' + idiom : '');
      try {
        await page.context().routeWebSocket(/.*/, (socket) => {
          errors.push('Unexpected WebSocket');
          return socket.close();
        });
        await page.context().route(/.*/, (route) => {
          const url = new URL(route.request().url());
          const asset = url.pathname.slice(1);
          if (url.protocol === 'blob:' && url.origin === origin) return route.continue();
          if (url.href === start) return route.fulfill({ path: join(dist, 'index.html') });
          if (url.origin === origin && assets.has(asset)) return route.fulfill({ path: join(dist, asset) });
          errors.push('Blocked request to ' + url.origin);
          return route.abort();
        });
        // The iOS simulator may support decoding but lack a video encoder. The
        // sample desktop should still present a picture and accept input.
        if (flow === 'desktop') {
          await page.addInitScript(() => Object.defineProperty(globalThis, 'VideoEncoder', { value: undefined, configurable: true }));
        }
        await page.goto(start);
        await page.locator('#root > *').first().waitFor({ state: 'attached' });
        await page.evaluate(async () => { await document.fonts.ready; });
        const mod = await page.evaluate(() => /Mac|iPhone|iPad/i.test(navigator.platform) ? 'Meta' : 'Control');
        await run(controls(page, id, idiom, mod));
        assert.equal(errors.length, 0, 'Unexpected page errors or network requests');
        console.log('PASS', id);
      } catch (error) {
        process.exitCode = 1;
        console.error('FAIL', id, errors, error);
        if (out) await page.screenshot({ path: join(out, id + '-failure.png'), timeout: 2_000 }).catch(() => {});
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await engine.close();
}
