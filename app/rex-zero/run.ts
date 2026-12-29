import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { discover, Rex } from './rex.ts';
import type { Bridge, Command, Update } from './types.ts';

const origin = 'https://weave.invalid';
const root = import.meta.dirname;
const policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'";

// A private app window with a pipe to Node. No HTTP listener, user profile,
// arbitrary network fetches or Rex tickets in the renderer.
export async function launch(project?: string, headless = false) {
  const socket = discover();
  const result = await build({
    root, configFile: false, logLevel: 'error', build: { write: false, assetsInlineLimit: 0 },
    resolve: { alias: { '@': resolve(root, '../src') } }, esbuild: { jsx: 'automatic' },
  });
  if (!('output' in result)) throw new Error('Expected one Vite build');
  const assets = new Map(result.output.map(file => ['/' + file.fileName, file]));
  const context = await chromium.launchPersistentContext('', {
    headless, args: ['--app=about:blank', '--window-size=1180,760'],
    viewport: headless ? { width: 1152, height: 720 } : null, serviceWorkers: 'block',
  });
  const page = context.pages()[0] ?? await context.newPage();
  const url = origin + '/index.html';
  await context.route('**/*', route => {
    const request = new URL(route.request().url());
    const file = assets.get(request.pathname);
    if (!file || request.origin !== origin) return route.abort();
    const mime: Record<string, string> = {
      js: 'text/javascript', html: 'text/html', css: 'text/css', wasm: 'application/wasm',
      ttf: 'font/ttf', woff2: 'font/woff2',
    };
    return route.fulfill({
      contentType: mime[request.pathname.split('.').pop()!],
      headers: { 'Content-Security-Policy': policy },
      body: file.type === 'chunk' ? file.code : Buffer.from(file.source),
    });
  });
  let rex: Rex | undefined;
  let generation = 0;
  const close = () => { rex?.close(); rex = undefined; };
  page.on('close', () => { close(); void context.close(); });
  context.on('close', close);
  await page.exposeBinding('send', ({ frame }, id: number, command: Command) => {
    if (frame !== page.mainFrame() || frame.url() !== url) return;
    if (command.kind === 'start' || command.kind === 'open') {
      close();
      generation = id;
      let queued = 0;
      const emit = (update: Update) => {
        if (generation !== id) return;
        if (++queued > 256) {
          close();
          if (queued !== 257) return;
          update = { kind: 'offline', reason: 'Renderer fell behind. Reconnect for a fresh screen.' };
        }
        void page.evaluate(([token, message]) => (window as Window & typeof globalThis & Bridge).receive(token, message),
          [id, update] as const).catch(() => { if (generation === id) close(); }).finally(() => queued--);
      };
      rex = new Rex(socket, project, command.kind === 'open' ? command : undefined, emit);
    } else if (id === generation) {
      if (command.kind === 'disconnect') close();
      if (command.kind === 'input') rex?.input(command.text);
      if (command.kind === 'fit') rex?.fit(command.size);
    }
  });
  await page.goto(url);
  return { context, page };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await launch(process.argv[2]);
}
