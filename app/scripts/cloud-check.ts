// Manual integration check against workerd. Use isolated page storage, fixed
// synthetic replies and the app's browser keys. No saved pairing or live Host.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { webkit, type Browser } from 'playwright-core';
import { clean, sprites } from '../../durable/cloud/test/sprites.ts';
import { stage, type Pilot } from '../../durable/cloud/test/runtime.ts';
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
    socket.onmessage = e => { if (connections.has(socket)) route.send(e.data); };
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
  return { page, button, message, search, capture, failures };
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
    await pad.button(/^Open Process/).click();
    const process = pad.page.getByRole('dialog', { name: 'Process view' });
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

// Exercise the native-only picker and a failed offer. The relay integration
// test uses the real Rust key store, two Dispatchers and a real revocation.
test('switching on Mac and iPad never forgets a pairing or sends the main push token to a trial', { timeout: 45_000 }, async t => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  for (const device of ['MacBook', 'iPad'] as const) {
    const tablet = device === 'iPad';
    const page = await browser.newPage({
      viewport: tablet ? { width: 820, height: 1180 } : { width: 1260, height: 810 },
      isMobile: tablet, hasTouch: tablet, reducedMotion: 'reduce', serviceWorkers: 'block',
    });
    page.setDefaultTimeout(6_000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route(/.*/, route => {
      const address = new URL(route.request().url());
      if (address.href === origin + (tablet ? '/?idiom=pad' : '/')) return route.fulfill({ path: join(dist, 'index.html') });
      if (address.origin === origin && address.pathname.startsWith('/assets/') && assets.has(address.pathname.slice(8)))
        return route.fulfill({ path: join(dist, address.pathname) });
      errors.push('Unexpected external request');
      return route.abort();
    });
    await page.addInitScript(ios => {
      const metadata = { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } };
      let next = 0;
      Object.assign(window, {
        isTauri: true,
        __WEAVE_DEVICE__: ios ? 'ios' : 'mac',
        __TAURI_INTERNALS__: {
          metadata,
          transformCallback: () => ++next,
          unregisterCallback() {},
          async invoke(command: string, args?: { profile?: string }) {
            const active = localStorage.getItem('weave.pairingProfile') ?? 'primary';
            const log = JSON.parse(sessionStorage.getItem('calls') ?? '[]');
            log.push([active, command, args?.profile]);
            sessionStorage.setItem('calls', JSON.stringify(log));
            if (command === 'pair_dispatcher') throw { kind: 'refused', message: 'Trial code expired' };
            if (command === 'plugin:event|listen') return ++next;
            if (command === 'plugin:window|is_focused') return true;
            if (command === 'note_titles' || command === 'recent_notes') return [];
            if (command === 'push_status') return { status: 'unavailable' };
            return null;
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      });
    }, tablet);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const capture = async (step: string) => {
      const out = process.env.WEAVE_TEST_CLOUD_SCREENS;
      if (out) await page.screenshot({ path: join(out, device + '-' + step + '.png'), animations: 'disabled' });
    };
    const change = async (name: string) => {
      await button(name).click();
      const dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', { name, exact: true }).click();
    };
    await page.goto(origin + (tablet ? '/?idiom=pad' : '/'));
    assert.deepEqual(errors, []);
    await button('Open cloud trial').waitFor();
    await page.evaluate(() => localStorage.setItem('weave.composerDrafts', '{"same":"private draft"}'));
    await button('Open cloud trial').click();
    await capture('switch');
    await button('Cancel').click();
    await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
    await change('Open cloud trial');
    await page.getByRole('heading', { name: 'Pair with the cloud trial' }).waitFor();
    await capture('trial');
    await page.locator('#pair-url').fill('wss://trial.invalid');
    await page.locator('#pair-code').fill('TEST1234');
    await button('Pair').click();
    await page.getByText('Trial code expired').waitFor();
    await change('Return to main pairing');
    await button('Open cloud trial').waitFor();
    const calls: string[][] = await page.evaluate(() => JSON.parse(sessionStorage.getItem('calls') ?? '[]'));
    assert.deepEqual(calls.filter(([, op]) => op === 'pairing').map(([, , slot]) => slot), ['primary', 'trial', 'primary']);
    assert.deepEqual(calls.filter(([, op]) => op === 'pair_dispatcher'), [['trial', 'pair_dispatcher', 'trial']]);
    assert.ok(!calls.some(([active, op]) => op === 'forget_pairing' ||
      (active === 'trial' && ['local_host', 'check_push', 'push_status'].includes(op))));
    assert.equal(await page.evaluate(() => localStorage.getItem('weave.composerDrafts')), '{"same":"private draft"}');
    assert.deepEqual(errors, []);
    await page.close();
  }
});

const core = process.env.WEAVE_TEST_CLOUD_CORE;
test('the native device returns to its original pairing after separate Worker and app restarts', { skip: !core, timeout: 45_000 }, async t => {
  const main = await stage(t);
  const trial = await stage(t);
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'weave-profile-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = async (step: string, pilot: Pilot, code?: string) => {
    assert.match(pilot.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
    const { stdout } = await promisify(execFile)(core!, ['--ignored', '--exact', 'trial_device', '--nocapture'], {
      timeout: 8_000, cwd,
      env: { XDG_STATE_HOME: cwd, HOME: cwd, WEAVE_TEST_CLOUD_URL: pilot.url, WEAVE_TEST_STEP: step, WEAVE_TEST_CLOUD_CODE: code },
    });
    assert.match(stdout, /1 passed/);
    return stdout.match(/paired-device ([^\s]+)/)?.[1];
  };
  const original = await run('primary-pair', main, (await main.offer()).code);
  assert.ok(original);
  const bytes = () => Promise.all(['dispatcher.json', 'key.json'].map(name => readFile(join(cwd, 'weave/client', name))));
  const keep = await bytes();
  const deviceId = await run('trial-pair', trial, (await trial.offer()).code);
  assert.ok(deviceId && deviceId !== original);
  await trial.restart();
  await run('trial-reconnect', trial);
  await trial.operator('devices/revoke', { deviceId });
  await run('trial-revoked', trial);
  await main.restart();
  await run('primary-reconnect', main);
  assert.ok((await bytes()).every((value, index) => value.equals(keep[index])), 'main pairing must not change');
});
