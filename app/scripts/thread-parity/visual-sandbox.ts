/// <reference types="bun" />
// Exercise the very same isolated document used by the app and Host preview.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { contentSecurityPolicy } from '../../src/content-security-policy';
import { visualTemplate } from '../visual-template';
import { chart } from './scenes';

const root = 'https://weave.test/';
const viewer = await visualTemplate();
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url === root) return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
          contentSecurityPolicy + '"><iframe title="Test" sandbox="allow-scripts" src="assets/visual.html"></iframe>',
      });
      if (url === root + 'assets/visual.html') return route.fulfill({ contentType: 'text/html', body: viewer });
      errors.push('Unapproved navigation or resource ' + url);
      return route.abort();
    });
    await context.routeWebSocket('**/*', ws => { errors.push('Unexpected socket'); return ws.close(); });
    async function show(html: string) {
      await page.goto(root);
      await page.evaluate((source) => {
        const port = new MessageChannel();
        const messages: unknown[] = [];
        Object.assign(window, { messages, sender: port.port1 });
        port.port1.onmessage = (ev) => messages.push(ev.data);
        document.querySelector('iframe')!.contentWindow!.postMessage({
          kind: 'visual', html: source, theme: { '--chart-1': '#aa44cc', '--chart-2': '#556677' },
        }, '*', [port.port2]);
      }, html);
      await page.waitForFunction(() => (window as any).messages.some((event: { kind: string }) => event.kind === 'ready'));
      return page.frameLocator('iframe');
    }

    const frame = await show(chart.html);
    assert.equal(await frame.getByRole('heading').innerText(), 'Replay time in minutes');
    const bars = frame.locator('p i');
    assert.equal(await bars.count(), 3);
    assert.equal(await bars.nth(1).evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(170, 68, 204)');
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'rendered the themed comparison');
    const controls = await show(`
      <label>Minutes<input type="range" min="10" max="30" value="18" id="time"></label>
      <output aria-live="polite"></output><svg><rect height="12"/></svg>
      <script>
        const slider = document.getElementById('time');
        function paint(){
          document.querySelector('output').textContent = slider.value + ' min';
          document.querySelector('rect').setAttribute('width', slider.value);
        }
        slider.addEventListener('input', paint);
        paint();
      </script>`);
    assert.equal(await controls.locator('output').textContent(), '18 min');
    await controls.getByRole('slider').press('ArrowRight');
    assert.equal(await controls.locator('output').textContent(), '19 min');
    assert.equal(await controls.locator('rect').getAttribute('width'), '19');
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'keyboard interaction and SVG');
    const hostile = await show(`
      <base href="https://bad.test/"><meta http-equiv="refresh" content="0;url=https://bad.test/">
      <link rel="stylesheet" href="https://bad.test/sheet"><style>
        @import "https://bad.test/style"; .load{background:url(https://bad.test/image)}
      </style><div class="load">Safe content</div>
      <form action="https://bad.test/post"><input type="submit"></form>
      <iframe src="https://bad.test/child"></iframe><object data="https://bad.test/object"></object>
      <script src="https://bad.test/code"></script>
      <img src="https://bad.test/photo" onerror="parent.postMessage('oops','*')">
      <a href="javascript:alert(1)">Script</a><a href="https://safe.test/doc">Read source</a>
      <svg onload="location='https://bad.test'"><use href="https://bad.test/d"></use></svg>
      <output></output><script>
        const tests = ['fetch','top','parent','navigator','consoleX','caches','crypto','Worker','localStorage',
          'indexedDB','__TAURI_INTERNALS__','webkit','ipc','open','WebSocket','XMLHttpRequest','location',
          'postMessage','WebTransport','RTCPeerConnection','weaveDOM'];
        document.querySelector('output').textContent = tests.filter(k => k in globalThis).join(',') || 'isolated';
        document.querySelector('img').setAttribute('src','https://bad.test/rewritten');
        document.querySelector('a').setAttribute('href','https://bad.test/rewritten');
      </script>`);
    assert.equal(await hostile.locator('output').innerText(), 'isolated');
    assert.equal(await hostile.locator('body').locator('script,meta,iframe,base,object,form,[onload],[src],[href]').count(), 0);
    const messages = () => page.evaluate(() => (window as any).messages as { kind: string; url?: string }[]);
    assert.equal((await messages()).find(m => m.kind === 'link'), undefined);
    await hostile.getByRole('link', { name: 'Read source' }).press('Enter');
    await page.waitForFunction(() => (window as any).messages.some((m: any) => m.kind === 'link'));
    assert.deepEqual((await messages()).filter(m => m.kind === 'link'), [{ kind: 'link', url: 'https://safe.test/doc' }]);
    assert.equal(page.url(), root);
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'isolation and explicit link requests');
    const details = await show(`
      <style>summary{height:32px}.key{height:96px;background:var(--chart-1)}</style>
      <details><summary>Legend</summary><div class="key">In minutes</div></details>`);
    await details.getByText('Legend').click();
    const waitHeight = (height: number) => page.waitForFunction(h =>
      (window as any).messages.findLast((m: any) => m.kind === 'size')?.height === h, height);
    await waitHeight(128);
    await page.evaluate(() => (window as any).sender.postMessage({ kind: 'theme', theme: { '--chart-1': '#123456' } }));
    await details.getByText('Legend').press('Escape');
    await page.waitForFunction(() => (window as any).messages.some((m: any) => m.kind === 'escape'));
    assert.equal(await details.locator('.key').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(18, 52, 86)');
    assert.equal(await details.getByText('In minutes').isVisible(), true);
    await details.getByText('Legend').click();
    await waitHeight(32);
    const cycle = await show('<div style="height:calc(100vh + 25px)">Cyclic height</div>');
    await page.evaluate(() => {
      const box = document.querySelector('iframe')!;
      const size = (m: any) => { if (m.kind === 'size') box.height = String(m.height); };
      const host = window as any;
      host.messages.forEach(size);
      host.sender.addEventListener('message', (e: MessageEvent) => size(e.data));
    });
    await cycle.locator('div').evaluate(() => new Promise(resolve => {
      let frames = 14;
      const tick = () => --frames ? requestAnimationFrame(tick) : resolve(true);
      requestAnimationFrame(tick);
    }));
    const changes = (await messages()).filter(m => m.kind === 'size');
    assert.ok(changes.length >= 1 && changes.length <= 3, 'resize feedback should settle after three changes');
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'growth, shrink, Escape, theme updates and cyclic sizing');
    const broken = await show(`
      <p>Static content</p><script>
        console.warn('The third column is missing');
        while (true) {}
      </script>`);
    assert.equal(await broken.getByText('Static content').isVisible(), true);
    const warnings = (await messages()).filter(message => message.kind === 'warning');
    assert.deepEqual(warnings, [
      { kind: 'warning', text: 'The third column is missing' },
      { kind: 'warning', text: 'Some interactions are unavailable.' },
    ]);
    const runaway = await show('<p>Done</p><script>for(;;){}</script>');
    assert.equal(await runaway.getByText('Done').isVisible(), true);
    assert.equal((await messages()).filter(message => message.kind === 'warning').length, 1);
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'bounded diagnostics and runaway script fallback');
    const generated = await show(`
      <style>.chosen{font-weight:bold}</style>
      <button id="longer">Add a minute</button>
      <div class="comparison"></div><script>
        const root = document.querySelector('.comparison');
        const values = [12,18,15];
        function draw() {
          root.innerHTML = '';
          values.forEach((minutes, i) => {
            const bar = document.createElement('div');
            bar.dataset.minutes = minutes;
            bar.textContent = minutes + ' min';
            bar.style.width = minutes * 5 + '%';
            bar.style.setProperty('background-color', getComputedStyle(document.documentElement).getPropertyValue('--chart-1'));
            bar.classList.toggle('chosen', minutes === Math.max(...values));
            root.appendChild(bar);
          });
        }
        document.querySelector('button').onclick = () => { values[1]++; draw() };
        draw();
      </script>`);
    await generated.getByRole('button').click();
    assert.equal(await generated.locator('[data-minutes]').count(), 3);
    assert.equal(await generated.locator('.chosen').innerText(), '19 min');
    assert.equal(await generated.locator('.chosen').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(170, 68, 204)');
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'generated chart and button');
  } finally {
    await browser.close();
  }
}
