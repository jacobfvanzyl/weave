import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { launch } from './bridge.mjs';

const { values } = parseArgs({ options: {
  cloud: { type: 'boolean' }, check: { type: 'boolean' }, reference: { type: 'boolean' },
  binary: { type: 'string' }, stock: { type: 'boolean' },
} });
const root = import.meta.dirname;
const reference = [process.execPath, resolve(root, 'reference.mjs')];
const binary = values.reference ? reference : [resolve(values.binary ?? resolve(root, 'target/debug/rex-rust-zero'))];
accessSync(binary[0], constants.X_OK);
console.log(values.reference ? 'WVE-383 TypeScript reference only' : 'Rust Zero', binary[0]);

const rex = (...args) => execFileSync('rex', ['--autostart=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const read = (...args) => JSON.parse(rex(...args));
const project = 'Rust Zero ' + randomUUID().slice(0, 10);
const label = 'Weave · ' + project;
const shell = ['--env', 'HISTFILE=/dev/null', '--shell=none', '--json', '--', '/bin/bash', '--noprofile', '--norc', '-i'];
const created = read('new', label, '--window', 'Mac', ...shell);
const session = created.session_id;
assert.ok(session?.startsWith('session:'));
const local = created.initial_windows[0];
const windows = new Map([[local.block_ids[0], local.window_id]]);
const blocks = new Set(local.block_ids);
const tabs = new Map([['Mac', local.block_ids[0]]]);
console.log('Disposable Session', label, session);

function clean() {
  const current = read('ls', '--json').sessions?.find(s => s.session_id === session);
  if (!current) return;
  const all = read('api', 'call', 'session.list_blocks', JSON.stringify({ session_id: session })).blocks;
  if (current.label !== label || !all?.every(b => blocks.has(b.block_id))) {
    throw new Error('Session changed. Preserving ' + session);
  }
  rex('session', 'kill', session);
  assert.ok(!read('ls', '--json').sessions?.some(s => s.session_id === session));
  console.log('Removed', session);
}
process.once('exit', clean);
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

async function until(probe, what) {
  const end = Date.now() + 15000;
  do {
    const result = await probe();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + what);
}

async function viewer(program, headless) {
  const { context, page } = await launch(project, session, blocks, headless, program);
  page.setDefaultTimeout(15000);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const ready = () => page.getByText('Live', { exact: true }).waitFor();
  const canvas = page.locator('.surface canvas').first();
  const type = async text => { await canvas.click(); await page.keyboard.type(text); };
  const enter = () => page.keyboard.press('Enter');
  const line = async text => { await type(text); await enter(); };
  const once = async text => {
    const search = page.getByRole('searchbox');
    await search.fill(text);
    await page.locator('output').getByText('1', { exact: true }).waitFor();
    await search.fill('');
  };
  const open = async tab => {
    await click(tab);
    await page.locator('.tab:has(.block[aria-current=true]) > button:first-child').filter({ hasText: tab }).waitFor();
    await ready();
  };
  return { context, page, click, ready, canvas, type, enter, line, once, open };
}

function stockPeer() {
  const clients = read('client', 'ls', '--json').clients.filter(c => c.connection_state === 'connected'
    && c.info?.name === 'Rex' && c.info.platform === 'macos' && c.info.kind === 'app');
  assert.equal(clients.length, 1, 'Open one stock Rex.app on this Mac');
  const [{ client_id, info }] = clients;
  const actions = read('-C', client_id, 'actions', '--json').actions;
  for (const name of ['session.select', 'pane.send_key']) assert.ok(actions.some(a => a.name === name));
  console.log('Stock Rex.app', info.version);
  const perform = (block, action, args) => {
    assert.ok(blocks.has(block) && windows.get(block));
    read('api', 'call', 'client.perform', JSON.stringify({
      client_id, session_id: session, block_id: block, action, args,
    }));
  };
  return { client_id, take: async block => {
    const other = [...blocks].find(id => id !== block);
    for (const id of [other, block]) {
      perform(id, 'session.select', { session_id: session, window_id: windows.get(id) });
      await until(() => read('block', 'call', '-b', id, 'size', '{}').owner === client_id, 'stock ownership');
    }
    assert.ok(read('client', 'ls', '-s', session, '--json').clients.some(c => c.client_id === client_id));
    perform(block, 'pane.send_key', { key: 'x' });
  }};
}

async function check(view, peer, tab, block) {
  console.log('Checking', tab, block);
  const size = () => read('block', 'call', '-b', block, 'size', '{}');
  const grid = s => [s.columns, s.rows];
  const capture = () => rex('capture', '-b', block, '--trim');
  await view.open(tab);
  const text = 'abcdefghijklmnopqrstuvwxyz0123456789';
  await view.line("read -r v; printf 'received=%s\\n' \"$v\"");
  await view.page.keyboard.type(text);
  await view.enter();
  await view.once('received=' + text);
  const first = size();
  assert.ok(first.owner);
  await view.page.setViewportSize({ width: 1270, height: 810 });
  const resized = await until(() => {
    const s = size();
    return s.owner === first.owner && s.columns !== first.columns && s.rows !== first.rows && s;
  }, 'resize');
  await view.line("n=$((n+1)); printf 'shell=%s/%s/%s\\n' \"$$\" \"$n\" \"$(uname -s)\"; stty size");
  const pid = await until(() => capture().match(/shell=(\d+)\/1\/(Darwin|Linux)/)?.slice(1), 'shell identity');
  assert.equal(pid[1], tab === 'Mac' ? 'Darwin' : 'Linux');
  await view.once('shell=' + pid[0] + '/1/' + pid[1]);
  assert.ok(capture().split('\n').some(row => row.trim() === resized.rows + ' ' + resized.columns));

  // Two independent app connections, not rex send masquerading as a GUI.
  if (!peer.take) {
    await peer.open(tab);
    await delay(200);
    assert.equal(size().owner, first.owner);
  }
  await view.line("printf 'ready-%s\\n' read; read -r -n 1 k; printf 'peer=[%s]\\n' \"$k\"");
  await until(() => capture().includes('ready-read'), 'read prompt');
  if (peer.take) await peer.take(block);
  else await peer.type('x');
  await view.once('peer=[x]');
  const theirs = size();
  assert.ok(theirs.owner && theirs.owner !== first.owner);
  await view.line("printf 'back-%s\\n' here");
  await view.once('back-here');
  assert.equal(size().owner, first.owner);
  assert.deepEqual(grid(size()), grid(resized));
  if (!peer.take) await peer.click('Disconnect');
  console.log(tab, pid.join(' '), 'owner A/B/A grids', grid(first), grid(resized), grid(theirs), grid(size()));

  await view.line("for ((i=1;i<=1800;i++)); do printf 'row-%04d.\\n' \"$i\"; done");
  await view.once('row-1800.');
  await view.canvas.hover();
  // Compare numbered rows near the top, away from the blinking prompt.
  const { x, y } = await view.canvas.boundingBox();
  const rows = () => view.page.screenshot({ clip: { x, y: y + 50, width: 150, height: 120 } });
  const before = await rows();
  await view.page.mouse.wheel(0, -800);
  await until(async () => !(await rows()).equals(before), 'wheel scroll');
  await view.once('row-0003.');
  await view.line("printf 'armed-%s\\n' now; sleep 2; printf 'offline=%s\\n' \"$$\"");
  await until(() => capture().includes('armed-now'), 'offline command');
  await view.click('Disconnect');
  await view.page.getByRole('heading', { name: 'Offline' }).waitFor();
  assert.ok(!capture().includes('offline=' + pid[0]));
  await until(() => capture().includes('offline=' + pid[0]), 'disconnected output');
  await view.click('Reconnect');
  await view.ready();
  await view.once('offline=' + pid[0]);
  await view.once('received=' + text);
  await view.once('row-0003.');
  await view.line("printf 'resumed=%s/%s\\n' \"$$\" \"$n\"");
  await view.once('resumed=' + pid[0] + '/1');
  // Disconnect with a known, echoed, unsubmitted line. Only Enter is sent
  // after reconnect. The uncertain-ack case is a separate Rust peer test.
  const partial = "printf 'partial-%s\\n' once";
  await view.type(partial);
  await until(() => capture().includes(partial), 'partial line echo');
  await view.click('Disconnect');
  await view.click('Reconnect');
  await view.ready();
  await view.once(partial);
  assert.ok(!capture().includes('partial-once'));
  await view.canvas.click();
  await view.enter();
  await view.once('partial-once');
  assert.equal(capture().split('partial-once').length, 2);
  console.log(tab, 'ordered input, resize, handoff, 1800 rows, offline output, PID/variable and partial line passed');
  await view.page.setViewportSize({ width: 1152, height: 720 });
}

try {
  if (values.cloud) {
    const remote = read('window', 'new', '-s', session, 't3-cloud', '--host', 't3-cloud', '--focus=false', ...shell);
    for (const id of remote.block_ids) blocks.add(id);
    windows.set(remote.block_ids[0], remote.window_id);
    tabs.set('t3-cloud', remote.block_ids[0]);
  }
  const main = await viewer(binary, !!values.check);
  try {
    if (values.check) {
      if (values.stock) assert.ok(values.cloud, '--stock requires --cloud for tab handoff');
      const peer = values.stock ? stockPeer() : await viewer(reference, true);
      try {
        for (const v of values.stock ? [main] : [main, peer]) {
          await v.click(project);
          await v.ready();
        }
        for (const [tab, id] of tabs) await check(main, peer, tab, id);
      } finally { await peer.context?.close(); }
    } else {
      console.log('Open this Project and select the same Session in Rex.app. Closing the demo ends both shells.');
      await main.context.waitForEvent('close', { timeout: 0 });
    }
  } finally { await main.context.close(); }
} finally {
  process.removeListener('exit', clean);
  clean();
}
