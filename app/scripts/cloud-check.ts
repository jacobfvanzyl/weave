// Manual integration check against workerd. Use isolated page storage, fixed
// synthetic replies and the app's browser keys. No saved pairing or live Host.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { webkit, type Browser } from 'playwright-core';
import { githubFixture } from '../../durable/cloud/test/git-fixture.ts';
import { outbound } from '../../durable/cloud/test/outbound.ts';
import { fixture, command, connection, read } from '../../durable/cloud/test/fly-fixture.ts';
import { client } from '../../durable/cloud/test/paired-cli.ts';
import { authorization, callback } from '../../durable/cloud/test/oauth.ts';
import { control } from '../../durable/cloud/test/process.ts';
import { pair as pairedDevice } from '../../durable/cloud/test/client.ts';
import { bootstrap, privateTree } from '../../durable/cloud/test/private.ts';
import { importTree } from '../../durable/scripts/tree-import.ts';
import { withTree } from '../../durable/cloud/test/tree.ts';
import { clean, sprites } from '../../durable/cloud/test/sprites.ts';
import type { Pilot } from '../../durable/cloud/test/runtime.ts';
import type { Reply } from '../../durable/cloud/test/subscription.ts';

const dist = join(import.meta.dirname, '../dist');
const assets = new Set(readdirSync(join(dist, 'assets'), { recursive: true, encoding: 'utf8' }));
const origin = 'https://weave.test';

async function pair(browser: Browser, p: Pilot, device: 'MacBook' | 'iPad') {
  const tablet = device === 'iPad';
  const { url, code } = await p.offer(device);
  assert.equal(url, p.url);
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  const start = origin + (tablet ? '/?idiom=pad' : '/');
  const page = await browser.newPage({
    viewport: tablet ? { width: 820, height: 1180 } : { width: 1320, height: 840 },
    isMobile: tablet, hasTouch: tablet, reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  page.setDefaultTimeout(7_000);
  const failures: string[] = [];
  page.on('pageerror', e => failures.push(e.message));
  await page.context().route(/.*/, route => {
    const address = new URL(route.request().url());
    if (address.href === start) return route.fulfill({ path: join(dist, 'index.html') });
    if (address.origin === origin && address.pathname.startsWith('/assets/') && assets.has(address.pathname.slice(8)))
      return route.fulfill({ path: join(dist, address.pathname) });
    failures.push('Unexpected request');
    return route.abort();
  });

  // In the installed shells Rust opens the two native subprotocols. WebKit
  // here uses a test transport to pass those frames to a loopback-only
  // Node socket. Never relax the Worker's browser origin policy.
  await page.addInitScript(endpoint => {
    const Native = WebSocket;
    window.WebSocket = class extends Native {
      constructor(address: string | URL, subprotocol?: string | string[]) {
        if (address !== endpoint || typeof subprotocol !== 'string') throw Error('Unexpected Dispatcher');
        super('wss://weave.test/' + subprotocol, subprotocol);
      }
    };
  }, url);
  const connections = new Set<WebSocket>();
  let dropExecution = false;
  const dropped: string[] = [];
  await page.context().routeWebSocket(/.*/, async route => {
    const protocol = new URL(route.url()).pathname.slice(1);
    if (!['weave-dispatcher', 'weave-dispatcher-carry'].includes(protocol)) {
      failures.push('Unexpected subprotocol');
      return route.close();
    }
    const socket = new WebSocket(url, protocol);
    connections.add(socket);
    const queued: string[] = [];
    route.onMessage(data => {
      if (typeof data !== 'string') throw Error('Unexpected binary frame');
      if (socket.readyState === WebSocket.CONNECTING) queued.push(data);
      else if (socket.readyState === WebSocket.OPEN) socket.send(data);
    });
    socket.onopen = () => { for (const data of queued.splice(0)) socket.send(data); };
    socket.onmessage = (e) => {
      if (!connections.has(socket)) return;
      if (dropExecution && typeof e.data === 'string') {
        const reply = JSON.parse(e.data);
        if (reply.kind === 'command' && reply.result?.kind === 'execution') {
          dropExecution = false;
          dropped.push(reply.result.info.id);
          socket.close();
          return;
        }
      }
      route.send(e.data);
    };
    socket.onerror = () => failures.push('Loopback transport failed');
    socket.onclose = () => {
      if (connections.delete(socket)) void route.close();
    };
    route.onClose(() => { connections.delete(socket); socket.close(); });
  });
  page.on('close', () => {
    for (const socket of connections) socket.close();
    connections.clear();
  });
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
  const message = page.getByRole('textbox', { name: 'Message Thread' });
  await page.goto(start);
  await page.getByPlaceholder('Pairing link, command or URL').fill(url);
  await page.getByRole('textbox', { name: 'Code', exact: true }).fill(code);
  await page.getByRole('textbox', { name: 'Device name' }).fill(device);
  await button('Pair').click();
  await page.getByRole('form', { name: 'Pair with the Dispatcher' }).waitFor({ state: 'hidden' });
  const search = async (text: string) => {
    const mod = await page.evaluate(() => /Mac|iPhone|iPad/i.test(navigator.platform) ? 'Meta' : 'Control');
    await page.keyboard.press(mod + '+k');
    await page.getByRole('combobox', { name: 'Search work and commands' }).fill(text);
  };
  const capture = async (step: string) => {
    const out = process.env.WEAVE_TEST_CLOUD_SCREENS;
    if (out) await page.screenshot({ path: join(out, device + '-' + step + '.png'), animations: 'disabled' });
  };
  return {
    page,
    button,
    message,
    search,
    capture,
    failures,
    dropped,
    loseReceipt() {
      dropExecution = true;
    },
  };
}

test('the rendered app pairs two devices and turns a waiting Thread into a Bot with no Hosts', { timeout: 60_000 }, async t => {
  const { p, usage, state } = await sprites(t);
  const steps: Reply[] = [
    { call_id: 'edit', name: 'weave_edit', arguments: JSON.stringify({ path: 'src/main.txt', text: 'staged input\n' }) },
    'Saved the staged input.',
    { call_id: 'run', name: 'weave_shell', arguments: JSON.stringify({ command: clean }) },
    'Build published.',
  ];
  usage.reply = () => {
    const next = steps.shift();
    assert.ok(next, 'extra model call');
    return next;
  };
  const browser = await webkit.launch();
  try {
    const mac = await pair(browser, p, 'MacBook');
    await mac.button('New Thread').click();
    await mac.message.fill('Save the staged input.');
    await mac.button('Send').click();
    await mac.button('Allow').waitFor();
    const id = await mac.button('Copy Thread ID').getAttribute('title');
    assert.match(id ?? '', /^Copy wt-d_/);
    const pad = await pair(browser, p, 'iPad');
    await pad.button(/Open Thread Save the staged input/).waitFor();
    await pad.capture('home');
    await pad.button(/Open Thread Save the staged input/).click();
    await pad.button('Allow').waitFor();
    assert.equal(await pad.button('Copy Thread ID').getAttribute('title'), id);
    await pad.button('Thread actions').click();
    await pad.page.getByRole('menuitem', { name: 'Turn into Bot' }).click();
    const dialog = pad.page.getByRole('dialog', { name: 'Turn into Bot' });
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Builder');
    await dialog.getByRole('textbox', { name: /Standing instructions/ }).fill('Inspect the outcome.');
    await pad.capture('promote');
    await pad.button('Turn into Bot').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await pad.button('Copy Thread ID').textContent(), 'Builder');
    assert.equal(steps.length, 3);
    assert.equal(state.calls, 0);
    await mac.search('type:bot Builder');
    const promoted = mac.page.getByRole('option', { name: /Builder.*Approval required/ });
    await promoted.waitFor();
    await mac.capture('search');
    await promoted.click();
    assert.equal(await mac.button('Copy Thread ID').getAttribute('title'), id);
    await pad.button('Allow').click();
    await mac.page.getByText('Saved the staged input.', { exact: true }).waitFor();
    assert.equal(state.calls, 0);
    await pad.message.fill('Run the approved build.');
    await pad.button('Send').click();
    await mac.button('Allow').waitFor();
    const choice = mac.page.getByRole('region', { name: 'Approval required' });
    assert.match(await choice.innerText(), /sprite/i);
    assert.equal(state.calls, 0);
    await mac.capture('shell');
    await mac.button('Allow').click();
    await pad.page.getByText('Build published.', { exact: true }).waitFor();
    await pad.capture('result');
    await pad.button(/^Open command/).click();
    const process = pad.page.getByRole('dialog', { name: 'Command view' });
    await process.getByText('Published revision 3', { exact: true }).waitFor();
    await process.locator('pre').filter({ hasText: 'staged input' }).waitFor();
    await pad.capture('process');
    assert.equal(steps.length, 0);
    assert.deepEqual(state.commands, [clean]);
    assert.equal(state.deletes, 1);
    assert.deepEqual(state.failures, []);
    assert.doesNotMatch(JSON.stringify(usage.requests.slice(0, 2)), /Inspect the outcome/);
    assert.match(JSON.stringify(usage.requests[2]), /Inspect the outcome/);
    assert.deepEqual([...mac.failures, ...pad.failures], []);
  } finally {
    await browser.close();
  }
});


test('Mac and iPad browse past 4096 entries alongside a large binary', {
  skip: process.env.WEAVE_TEST_PRIVATE !== '1', timeout: 180_000,
}, async t => {
  const p = await privateTree(t);
  await p.operator('tree/initialize', bootstrap);
  const dir = mkdtempSync(join(tmpdir(), 'weave-files-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const project = join(dir, 'project');
  const receipts = join(dir, 'receipts');
  mkdirSync(project);
  writeFileSync(join(project, 'archive.bin'), Buffer.alloc((9 << 20) + 107, 0xab));
  for (let i = 1; i <= 4096; i++)
    writeFileSync(join(project, 'note-' + String(i).padStart(4, '0') + '.md'), 'Original note\n');
  const plan = await importTree(project, undefined, receipts, p.operator);
  assert.ok('approval' in plan && plan.approval);
  await importTree(project, plan.approval, receipts, p.operator);
  const browser = await webkit.launch();
  try {
    const mac = await pair(browser, p, 'MacBook');
    const pad = await pair(browser, p, 'iPad');
    for (const client of [mac, pad]) {
      await client.button('Projects & files').click();
      await client.button('Working Tree').click(); await client.page.getByRole('dialog').getByRole('button', {name:'Files',exact:true}).click();
      const large = client.button(/archive.bin.*9.0 MiB.*Too large to edit/);
      await large.waitFor();
      assert.equal(await large.isDisabled(), true);
      await client.capture('large-files');
    }
    await mac.button('Next').click();
    await mac.page.getByText('note-0128.md', { exact: true }).click();
    await mac.page.getByLabel('File contents').fill('Updated note\n');
    await mac.button('Save').click();
    await mac.page.getByText('Saved', { exact: true }).waitFor();
    await mac.button('Back to files').click();
    await mac.page.getByText('129–256', { exact: true }).waitFor();
    await mac.page.getByText('note-0128.md', { exact: true }).click();
    assert.equal(await mac.page.getByLabel('File contents').inputValue(), 'Updated note\n');
    // Another device saved while this client was browsing. Page through
    // the original revision, then explicitly refresh to see that edit.
    for (let i = 1; i <= 32; i++) {
      await pad.button('Next').click();
      await pad.page.getByText('note-' + String(128 * i).padStart(4, '0') + '.md', { exact: true }).waitFor();
      if (i === 1) {
        await pad.page.getByText('note-0128.md', { exact: true }).click();
        assert.equal(await pad.page.getByLabel('File contents').inputValue(), 'Original note\n');
        await pad.button('Back to files').click();
      }
    }
    assert.equal(await pad.button('Next').isDisabled(), true);
    await pad.page.getByText('note-4096.md', { exact: true }).click();
    assert.equal(await pad.page.getByLabel('File contents').inputValue(), 'Original note\n');
    await pad.button('Back to files').click();
    await pad.button('Previous').click();
    await pad.page.getByText('note-3968.md', { exact: true }).waitFor();
    await pad.button('Refresh files').click();
    await pad.button('Next').click();
    await pad.page.getByText('note-0128.md', { exact: true }).click();
    assert.equal(await pad.page.getByLabel('File contents').inputValue(), 'Updated note\n');
    assert.deepEqual([...mac.failures, ...pad.failures, ...p.outbound], []);
  } finally {
    await browser.close();
  }
});

test('a GitHub Project imports in WebKit, changes on the tablet and pushes only after review', {skip:process.env.WEAVE_TEST_PRIVATE!=='1',timeout:120000},async t=>{
  const f=githubFixture(t);
  const original=f.save({'hello.txt':'Original content\n','bin/run':'echo test\n','.env':'private'},'main',['bin/run']);
  const p=await privateTree(t,f.setup);
  await p.operator('tree/initialize',bootstrap);
  const browser=await webkit.launch();
  try{
    const mac=await pair(browser,p,'MacBook');
    mac.page.setDefaultTimeout(10000);
    await mac.button('Projects & files').click();
    await mac.button('New Working Tree').click();
    await mac.page.getByLabel('Working Tree name').fill('Git project');
    await mac.page.getByRole('radio',{name:'GitHub repository'}).check();
    await mac.button('Create Working Tree').click();
    await mac.page.getByPlaceholder('owner/repository').fill(f.repo);
    await mac.button('Preview GitHub').click();
    await mac.page.getByText(original,{exact:true}).waitFor();
    await mac.capture('git-import');
    assert.equal(f.state.blobReads,0);
    await mac.button('Import from GitHub').click();
    await mac.page.getByText('GitHub repository linked',{exact:true}).waitFor();
    const pad=await pair(browser,p,'iPad');
    pad.page.setDefaultTimeout(10000);
    await pad.button('Projects & files').click();
    await pad.button('Git project').click();
    const panel=pad.page.getByRole('dialog',{name:'Git project'});
    await panel.getByRole('button',{name:'Files',exact:true}).click();
    await pad.page.getByText('hello.txt',{exact:true}).click();
    await pad.page.getByLabel('File contents').fill('From the tablet\n');
    await pad.button('Save').click();
    await pad.page.getByText('Saved',{exact:true}).waitFor();
    await mac.button('Git status').click();
    await mac.button(/Replace.*hello.txt/).click();
    await mac.page.getByText('+From the tablet',{exact:false}).waitFor();
    await mac.capture('git-diff');
    await mac.button('Git status').click();
    await mac.button('Commit').click();
    await mac.page.getByLabel('Commit message').fill('Tablet edit');
    await mac.page.getByLabel('Author name').fill('Synthetic');
    await mac.page.getByLabel('Author email').fill('owner@example.invalid');
    await mac.button('Review commit').click();
    await mac.button('Commit locally').click();
    await mac.page.getByText('Committed locally',{exact:true}).waitFor();
    assert.equal(f.tip(),original);
    const observer=await pairedDevice(p);
    const directory=await observer.catalog({kind:'projects'});
    assert.equal(directory.kind,'projects');
    await p.operator('github/authorize',{project:directory.projects[0].id,repository:f.repo,access:'write',token:f.token});
    await pad.page.keyboard.press('Escape');
    await pad.button('Projects & files').click();
    await pad.button('Git project').click();
    await panel.getByRole('button',{name:'Git',exact:true}).click();
    await pad.button('Review push').click();
    await pad.button('Push to GitHub').waitFor();
    await pad.capture('git-push');
    assert.equal(f.tip(),original);
    assert.equal(f.state.uploads,0);
    await pad.button('Push to GitHub').click();
    await pad.page.getByText('Published to GitHub',{exact:true}).waitFor();
    assert.equal(f.text('show','main:hello.txt'),'From the tablet');
    assert.deepEqual([...mac.failures,...pad.failures,...p.outbound],[]);
  }finally{await browser.close();}
});

test('Working Trees can be forked, regrouped and reused without a Project', {skip:process.env.WEAVE_TEST_PRIVATE!=='1',timeout:90000},async t=>{
  const p=await privateTree(t);
  await p.operator('tree/initialize',bootstrap);
  const browser=await webkit.launch();
  try {
    const mac=await pair(browser,p,'MacBook');
    await mac.button('Projects & files').click();
    await mac.button('New Project').click();
    await mac.page.getByLabel('Project name').fill('Studio');
    await mac.button('Create Project').click();
    await mac.button('Add Working Tree to Studio').click();
    await mac.page.getByLabel('Working Tree name').fill('Notes');
    await mac.button('Create Working Tree').click();
    const dialog=mac.page.getByRole('dialog');
    await dialog.getByText('Studio',{exact:true}).waitFor();
    const id=await dialog.getByText(/^p-[0-9a-f]{20}$/).innerText();
    await mac.button('Rename').click();
    await mac.page.getByLabel('Working Tree name').fill('Research');
    await mac.button('Save name').click();
    await mac.page.getByRole('dialog',{name:'Research'}).waitFor();
    await dialog.getByText(id,{exact:true}).waitFor();
    await mac.button('Fork').click();
    await dialog.getByText(/Copy revision 1 /).waitFor();
    await mac.page.getByLabel('Project (optional)').selectOption('');
    await mac.capture('fork');
    assert.equal(await mac.page.getByLabel('Browse Projects',{exact:true}).getAttribute('aria-description'),'1 results');
    assert.equal(await mac.page.getByLabel('Browse Working Trees',{exact:true}).getAttribute('aria-description'),'2 results');
    await mac.button('Create fork').click();
    await mac.page.getByRole('dialog',{name:'Research copy'}).waitFor();
    const fork=await dialog.getByText(/^p-[0-9a-f]{20}$/).innerText();
    assert.notEqual(id,fork);
    const pad=await pair(browser,p,'iPad');
    await pad.button('Projects & files').click();
    await pad.button('Research copy').waitFor();
    await pad.capture('library');
    const width=await pad.page.getByRole('dialog').evaluate(node=>node.scrollWidth-node.clientWidth);
    assert.ok(width<=1, 'Library has horizontal overflow');
    await pad.button('Research copy').click();
    await pad.button('Move').click();
    await pad.page.getByLabel('Project (optional)').selectOption({label:'Studio'});
    await pad.button('Move Working Tree').click();
    const detail=pad.page.getByRole('dialog');
    await detail.getByText('Studio',{exact:true}).waitFor();
    await detail.getByText(fork,{exact:true}).waitFor();
    await pad.button('All Working Trees').click();
    await pad.button('Manage Studio').click();
    await pad.button('Remove Project…').click();
    await pad.button('Remove Project').click();
    await pad.button('Research copy').waitFor();
    await pad.button('Research').waitFor();
    assert.equal(await pad.button('Manage Studio').count(),0);
    await pad.button('Research').click();
    await detail.getByText(id,{exact:true}).waitFor();
    await detail.getByText('No Project',{exact:true}).waitFor();
    await detail.getByRole('button',{name:'New Thread'}).click();
    assert.match(await pad.button('Copy Thread ID').getAttribute('title')??'', /^Copy wt-d_/);
    assert.deepEqual([...mac.failures,...pad.failures,...p.outbound],[]);
  }finally {await browser.close();}
});

test('cloud Projects open the same files and bound Thread on both layouts', {skip: process.env.WEAVE_TEST_PRIVATE!=='1',timeout:60_000},async t=>{
  const p=await privateTree(t);
  await p.operator('tree/initialize',bootstrap);
  const browser=await webkit.launch();
  try {
    const mac=await pair(browser,p,'MacBook');
    await mac.button('Projects & files').click();
    await mac.button('New Working Tree').click();
    await mac.page.getByLabel('Working Tree name').fill('Fieldwork');
    await mac.button('Create Working Tree').click();
    const panel=mac.page.getByRole('dialog',{name:'Fieldwork'});
    await panel.waitFor();
    await mac.capture('project');
    await panel.getByRole('button',{name:'New Thread'}).click();
    const id=await mac.button('Copy Thread ID').getAttribute('title');
    assert.match(id??'', /^Copy wt-d_/);
    const pad=await pair(browser,p,'iPad');
    await pad.button('Projects & files').click();
    await pad.button('Fieldwork').click();
    const detail=pad.page.getByRole('dialog',{name:'Fieldwork'});
    await detail.getByRole('button',{name:/Thread [\w-]+/}).waitFor();
    await pad.capture('project');
    await detail.getByRole('button',{name:'Files',exact:true}).click();
    await pad.button('New file').click();
    await pad.page.getByLabel('File path').fill('home.txt');
    await pad.page.getByLabel('File contents').fill('Stored in a Project.');
    await pad.button('Save').click();
    await pad.page.getByText('Saved',{exact:true}).waitFor();
    await mac.search('Fieldwork');
    await mac.page.getByText('Fieldwork',{exact:true}).last().click();
    await panel.getByRole('button',{name:'Files',exact:true}).click();
    await mac.page.getByText('home.txt',{exact:true}).click();
    assert.equal(await mac.page.getByLabel('File contents').inputValue(),'Stored in a Project.');
    assert.deepEqual([...mac.failures,...pad.failures,...p.outbound],[]);
  } finally {await browser.close();}
});

test('two paired clients edit the same tree with no model, Thread or Computer', {timeout: 60_000}, async t => {
  const liveBundle = process.env.WEAVE_TEST_PRIVATE === '1';
  const {p, usage} = liveBundle ? {p:await privateTree(t), usage:undefined} : await withTree(t);
  if (liveBundle) await p.operator('tree/initialize', bootstrap);
  const browser = await webkit.launch();
  try {
    const mac = await pair(browser, p, 'MacBook');
    const pad = await pair(browser, p, 'iPad');
    if (liveBundle) await pad.page.getByText('ChatGPT is paused. New prompts are blocked.', {exact:true}).first().waitFor();
    if(liveBundle){await mac.button('Projects & files').click();await mac.button('Working Tree').click(); await mac.page.getByRole('dialog').getByRole('button', {name:'Files',exact:true}).click();} else await mac.button('Working Tree files').click();
    await mac.button('New file').click();
    const file = (d: typeof pad) => d.page.getByRole('textbox', {name:'File contents'});
    await mac.page.getByRole('textbox', {name:'File path'}).fill('example.md');
    await file(mac).fill('# Field notes\n\nSaved on the MacBook.\n');
    await mac.button('Save').click();
    await mac.page.getByText('Saved', {exact:true}).waitFor();
    await pad.capture('files-home');
    if(liveBundle){await pad.button('Projects & files').click();await pad.button('Working Tree').click(); await pad.page.getByRole('dialog').getByRole('button', {name:'Files',exact:true}).click();} else await pad.button('Working Tree files').click();
    await pad.page.getByText('example.md',{exact:true}).click();
    assert.match(await file(pad).inputValue(), /MacBook/);
    await file(pad).fill('# Field notes\n\nSaved on the MacBook.\nEdited on the iPad.\n');
    await pad.button('Save').click();
    await pad.page.getByText('Saved', {exact:true}).waitFor();
    await pad.capture('files-editor');
    await file(mac).fill('Keep this draft');
    await mac.button('Save').click();
    await mac.button('Save a copy').waitFor();
    assert.equal(await file(mac).inputValue(),'Keep this draft');
    await mac.capture('files-conflict');
    await mac.button('Reload').click();
    await mac.button('Discard and reload').click();
    await mac.button('Rename').waitFor();
    assert.match(await file(mac).inputValue(),/Edited on the iPad/);
    await mac.button('Back to files').click();
    await mac.button('New file').waitFor();
    await mac.capture('files-list');
    assert.deepEqual([...mac.failures,...pad.failures],[]);
    if (usage) assert.equal(usage.requests.length,0);
    else assert.deepEqual(p.outbound, []);
  } finally {
    await browser.close();
  }
});

test(
  'an iPad runs commands through Computers, reopens on Mac and syncs a Working Tree without a Thread',
  {
    skip: process.env.WEAVE_TEST_PRIVATE !== '1' || !process.env.WEAVE_TEST_TREE_CLI,
    timeout: 90_000,
  },
  async (t) => {
    const project = await fixture(t, true);
    const { p, mac: owner } = project;
    const host = await outbound(t, project, 'workstation');
    await host.manage({ kind: 'register', registration: host.registration });
    host.start();
    await host.ready();
    const browser = await webkit.launch();
    try {
      const ipad = await pair(browser, p, 'iPad');
      const mac = await pair(browser, p, 'MacBook');
      await ipad.button('Open Computers').click();
      await ipad.button(/^workstation /).click();
      const directory = ipad.page.getByRole('combobox', { name: 'Working Tree' });
      assert.equal(await directory.inputValue(), '');
      await ipad.page.getByRole('textbox', { name: 'Command' }).fill('printf computer-only-output');
      await ipad.capture('computer-only');
      ipad.loseReceipt();
      await ipad.button('Run').click();
      await ipad.button('Retry request').click();
      await ipad.page.locator('pre').filter({ hasText: 'computer-only-output' }).waitFor();
      const commands = await owner.catalog({ kind: 'command', action: { kind: 'commands' } });
      assert.ok(commands.kind === 'command' && commands.result.kind === 'commands');
      assert.equal(ipad.dropped.length, 1);
      assert.deepEqual(
        commands.result.commands.map((c) => c.id),
        ipad.dropped,
      );
      await mac.button('Open Computers').click();
      await mac.button(/^workstation /).click();
      await mac.page.getByRole('combobox', { name: 'Working Tree' }).selectOption('working');
      await mac.button('Attach').click();
      await mac.page.getByText(/Attached · Revision 2/).waitFor();
      await mac.page
        .getByRole('textbox', { name: 'Command' })
        .fill('cat project && printf updated > project');
      await mac.capture('attached');
      await mac.button('Run').click();
      await mac.page.getByText('Published revision 3', { exact: true }).waitFor();
      await mac.page.locator('pre').filter({ hasText: 'original' }).waitFor();
      const result = await owner.catalog(read);
      assert.ok(
        result.kind === 'tree' && result.result.kind === 'read' && atob(result.result.data) === 'updated',
      );
      await mac.capture('command');
      await mac.button('Computers').click();
      await mac.page
        .getByRole('dialog')
        .getByRole('button', { name: /Computer only.*Completed/ })
        .click();
      await mac.page.locator('pre').filter({ hasText: 'computer-only-output' }).waitFor();
      assert.deepEqual([...mac.failures, ...ipad.failures], []);
    } finally {
      await browser.close();
    }
  },
);

test('a paired iPad reviews CLI-granted external commands with no Weave Thread', {
  skip: process.env.WEAVE_TEST_PRIVATE !== '1' || !process.env.WEAVE_TEST_TREE_CLI, timeout: 90_000,
}, async t => {
  const { f, p, mac } = await fixture(t, true, true);
  const { dir, json } = await client(t, p);
  const path = join(dir, 'guest.key');
  const { grant } = await json('compute', '--json', 'grants', 'issue', 'Build client', '--computer', 'fly-sprite',
    '--project', 'working', '--credential-out', path, '--permission', 'inspect,run,logs,terminal,control', '--tree-access', 'write',
    '--max-runs', '2',
    '--allow-metered', '--trust-shared');
  await p.operator('compute/authorize', f.grant);
  const key = readFileSync(path, 'utf8').trim();
  const send = connection(p.origin, [key, f.grant.token]);
  async function submit(name: string) {
    const { id, approval } = await send(key, { kind: 'plan', key: name, command });
    const action = { kind: 'start', id, approval };
    assert.deepEqual(await send(key, action), { kind: 'waiting', id });
    return action;
  }
  const first = await submit('reject');
  const browser = await webkit.launch();
  try {
    const pad = await pair(browser, p, 'iPad');
    await pad.button('Open Computers').click();
    const review = pad.button(/Build client .*Working Tree.*Review/);
    await review.click();
    const dialog = pad.page.getByRole('dialog', { name: 'Review external command' });
    assert.equal(await dialog.locator('pre').innerText(), command);
    await dialog.getByText(/Shared monthly limit USD 5/).waitFor();
    await dialog.getByText(/revision 2/).waitFor();
    assert.equal(f.launches, 0);
    await pad.button('Deny').click();
    await pad.page.getByText('Command denied.').waitFor();
    assert.deepEqual(await send(key, first), { kind: 'denied', id: first.id });
    const second = await submit('approve');
    await review.click({ timeout: 15_000 });
    await dialog.getByText(new RegExp(grant.id)).waitFor();
    assert.equal(f.launches, 0);
    await pad.capture('external-review');
    await pad.button('Approve once').click();
    await pad.page.getByText('Command approved.').waitFor();
    const final = await control(mac).until(second.id, info => info.published === 3);
    const inspected = await json('process', 'inspect', second.id, '--json');
    assert.equal(final.exitCode, 7);
    assert.equal(final.threadId, null);
    assert.equal(final.external, 'Build client');
    assert.equal(inspected.id, second.id);
    assert.equal(inspected.published, 3);
    assert.equal(inspected.exitCode, 7);
    assert.equal(f.launches, 1);
    assert.deepEqual(pad.failures, []);
    assert.deepEqual((await json('compute', 'approvals', '--json')).approvals, []);
    assert.equal((await json('compute', 'grants', 'show', grant.id, '--json')).grant.admitted, 1);
    const shell = await send(key, { kind: 'plan', key: 'terminal', shell: 'bash' });
    const action = { kind: 'start', id: shell.id, approval: shell.approval };
    assert.deepEqual(await send(key, action), { kind: 'waiting', id: shell.id });
    await review.click({ timeout: 15_000 });
    const terminal = pad.page.getByRole('dialog', { name: 'Open persistent Terminal' });
    await terminal.getByText(/without further review/).waitFor();
    await terminal.getByText(/revision 3/).waitFor();
    assert.equal(await terminal.locator('pre').innerText(), '/bin/bash');
    assert.equal(f.launches, 1);
    await pad.capture('external-terminal');
    await pad.button('Allow interactive control').click();
    await pad.page.getByText('Command approved.').waitFor();
    const running = await control(mac).until(shell.id, info => info.state === 'running');
    assert.equal(running.controller, 'client:' + grant.id);
    assert.equal(f.launches, 2);
    f.release();
    await control(mac).until(shell.id, info => info.state === 'succeeded');
    assert.deepEqual(pad.failures, []);
  } finally {
    await browser.close();
  }
});

for (const personal of [false, true]) test(personal
  ? 'iPad confirms one personal link and Mac unlinks it after browser sign-in'
  : 'a browser returns OAuth consent only after a paired Mac links the displayed request', {
  skip: process.env.WEAVE_TEST_PRIVATE !== '1' || !process.env.WEAVE_TEST_TREE_CLI, timeout: 45_000,
}, async t => {
  const { p, f } = await fixture(t, true, false, true);
  const { json } = await client(t, p);
  const auth = await authorization(p.origin);
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6_000);
  // Give WebKit a secure browser origin for the __Host- cookie, with
  // only the synthetic consent endpoint routed to the loopback Worker.
  const secure = 'https://consent.weave.test';
  let code: string | null = null;
  let status = 0;
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== secure || url.pathname !== '/authorize') return route.abort();
    const headers = new Headers();
    if (req.method() === 'POST') {
      const received = await req.allHeaders();
      assert.equal(received.origin, secure);
      assert.ok(!received.referer || received.referer === secure + '/');
      // WebKit may intercept this navigation before attaching cookies.
      const [cookie] = await page.context().cookies(secure);
      assert.ok(cookie?.secure && cookie.httpOnly && cookie.name.startsWith('__Host-'));
      assert.equal(cookie.sameSite, 'Lax');
      headers.set('Origin', p.origin);
      headers.set('Cookie', received.cookie ?? cookie.name + '=' + cookie.value);
      headers.set('Content-Type', received['content-type']);
    }
    const res = await fetch(p.origin + url.pathname + url.search, {
      method: req.method(), headers, body: req.postDataBuffer(), redirect: 'manual',
    });
    if (req.method() === 'GET')
      return route.fulfill({ status: res.status, body: await res.text(), headers: Object.fromEntries(res.headers) });
    status = res.status;
    if (status === 303) {
      const location = new URL(res.headers.get('location')!);
      assert.equal(location.origin + location.pathname, callback);
      assert.ok(location.searchParams.get('state') === auth.state);
      code = location.searchParams.get('code');
    }
    return route.fulfill({ body: 'Return to Weave' });
  });
  await page.goto(auth.url.replace(p.origin, secure));
  const linkCode = await page.locator('main > code.request').innerText();
  assert.match(linkCode, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
  assert.equal(await page.locator('client').count(), 0);
  assert.ok((await page.locator('main').innerText()).includes(callback));
  const out = process.env.WEAVE_TEST_CLOUD_SCREENS;
  if (out) await page.screenshot({ path: join(out, 'consent.png'), animations: 'disabled',
    mask: [page.locator('main > code.request')] });
  const pad = personal ? await pair(browser, p, 'iPad') : undefined;
  if (pad) {
    await pad.button('Linked clients').click();
    await pad.page.getByLabel('Sign-in code').fill(linkCode);
    await pad.button('Review link').click();
    await pad.page.getByText('Trust this client?').waitFor();
    assert.deepEqual((await json('compute', 'links', '--json')).grants, []);
    await pad.page.getByLabel('Name in Weave').fill('My T3');
    if (out) await pad.page.screenshot({ path: join(out, 'iPad-trust.png'), animations: 'disabled',
      mask: [pad.page.locator('code.uppercase')] });
    await pad.button('Trust and link').click();
    await pad.page.getByText(/Return to your browser/).waitFor();
    await pad.page.getByText(/Waiting for sign-in/).waitFor();
    assert.deepEqual(pad.failures, []);
  } else {
    await page.locator('summary').click();
    const request = await page.locator('details .request').innerText();
    assert.match(request, /^mc-[\w-]{22}$/);
    await json('compute', '--json', 'grants', 'issue', 'Test browser', '--computer', 'fly-sprite',
      '--project', 'working', '--connect', request);
  }
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.waitForLoadState('domcontentloaded');
  assert.equal(status, 303);
  assert.ok(code);
  const response = await auth.token(code);
  assert.equal(response.status, 200);
  if (pad) {
    await pad.page.getByText('Linked My T3.', { exact: true }).waitFor();
    assert.equal(await pad.page.getByText(/Waiting for sign-in/).count(), 0);
    assert.deepEqual(pad.failures, []);
    const {refresh_token} = await response.json() as {refresh_token: string};
    const mac = await pair(browser, p, 'MacBook');
    await mac.button('Linked clients').click();
    await mac.page.getByText(/All Projects and Computers/).waitFor();
    await mac.capture('linked-clients');
    await mac.button('Unlink').click();
    assert.equal((await json('compute', 'links', '--json')).grants[0].state, 'active');
    await mac.button('Confirm unlink').click();
    await mac.page.getByText('Unlinked My T3.').waitFor();
    assert.equal((await auth.refresh(refresh_token)).status, 400);
    assert.deepEqual(mac.failures, []);
  }
  assert.equal(f.launches, 0);
});
