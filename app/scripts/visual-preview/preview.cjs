// Weave Visual preview helper. A fresh, sandboxed Chromium for a single request.
// No listener, installed user profile, persistent state or outside requests.
const { chromium } = require('playwright-core');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = 'https://preview.invalid/';
const executablePath = require('./browser.json');
async function preview({ html, width, dark }) {
  const browser = await chromium.launch({
    executablePath, chromiumSandbox: true, headless: true, timeout: 5000,
    args: ['--disable-background-networking', '--disable-extensions', '--disable-sync'],
  });
  try {
    const context = await browser.newContext({ viewport: { width, height: 600 }, colorScheme: dark ? 'dark' : 'light' });
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    const failures = [];
    await context.route('**/*', request => {
      const url = request.request().url();
      if (url === root) return request.fulfill({ contentType: 'text/html', body:
        '<!doctype html><style>body{margin:0}iframe{border:0;display:block;width:100%;height:600px}</style>' +
        '<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="./visual.html"></iframe>',
      });
      if (url === root + 'visual.html') return request.fulfill({
        contentType: 'text/html', path: join(__dirname, 'visual.html'),
      });
      failures.push('Network request blocked');
      return request.abort();
    });
    await context.routeWebSocket('**/*', socket => socket.close());
    page.on('pageerror', () => failures.push('Viewer error'));
    await page.goto(root);
    await page.evaluate(data => {
      const frame = document.querySelector('iframe');
      const { port1, port2 } = new MessageChannel();
      window.result = { messages: [] };
      port1.onmessage = ({ data }) => {
        if (data.kind === 'size') {
          window.result.contentHeight = data.height;
          window.result.contentWidth = data.contentWidth;
          frame.style.height = Math.min(4000, Math.max(1, data.height)) + 'px';
        }
        if (data.kind === 'error') window.failure = true;
        if (data.kind === 'warning') window.result.messages.push(data.text);
        if (data.kind === 'ready') window.ready = true;
      };
      frame.contentWindow.postMessage(data, '*', [port2]);
    }, { kind: 'visual', html, dark, preview: true });
    await page.waitForFunction(() => window.ready || window.failure);
    const result = await page.evaluate(async () => {
      if (window.failure) throw new Error('Could not display the Visual');
      for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
      return window.result;
    });
    const { contentHeight, contentWidth, messages } = result;
    if (contentWidth > width + 1) messages.push('Reduce the width to avoid horizontal scrolling.');
    if (contentHeight > 4000) messages.push('Image clipped to 4000 CSS pixels.');
    const image = await page.locator('iframe').screenshot({ type: 'png', animations: 'disabled' });
    if (failures.length || !contentHeight || image.length > 3 * 1024 * 1024) throw new Error('Preview unavailable');
    return { width, contentHeight, contentWidth, messages, png: image.toString('base64') };
  } finally {
    await browser.close();
  }
}

preview(JSON.parse(readFileSync(0, 'utf8'))).then(result => {
  process.stdout.write(JSON.stringify(result));
}).catch(() => {
  process.stderr.write('Could not preview this page in the isolated viewer.\n');
  process.exitCode = 1;
});
