// Reuse the WVE-383 React and Ghostty surface without changing the app.
// One private pipe per attachment. Never pass a ticket to Node or the page.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const root = resolve(import.meta.dirname, '../app/rex-zero');
const app = createRequire(resolve(root, '../package.json'));
const { chromium } = app('playwright-core');
const { build } = app('vite');
const origin = 'https://weave.invalid';
const url = origin + '/index.html';
const mime = { js: 'text/javascript', html: 'text/html', css: 'text/css',
  wasm: 'application/wasm', ttf: 'font/ttf', woff2: 'font/woff2' };

// Independently check Rust's record-boundary assumption against WVE-383's
// first-APC boundary, with real bytes kept only for the duration of the test.
function verifySnapshot(data) {
  const bytes = Buffer.from(data, 'base64');
  assert.equal(bytes.toString('latin1', 0, 8), 'GHOSTSNP');
  assert.equal(bytes.readUInt16LE(8), 1);
  let offset = 10;
  for (;;) {
    const tag = bytes.readUInt16LE(offset);
    offset += 10 + bytes.readUInt32LE(offset + 2);
    assert.ok(offset <= bytes.length);
    if (tag === 6) break;
  }
  assert.equal(offset, bytes.length);
}

export async function launch(project, session, blocks, headless, binary) {
  const bundle = await build({ root, configFile: false, logLevel: 'error',
    build: { write: false, assetsInlineLimit: 0 },
    resolve: { alias: { '@': resolve(root, '../src') } }, esbuild: { jsx: 'automatic' } });
  const files = new Map(bundle.output.map(f => ['/' + f.fileName, f]));
  const context = await chromium.launchPersistentContext('', { headless, serviceWorkers: 'block',
    args: ['--app=about:blank', '--window-size=1180,760'],
    viewport: headless ? { width: 1152, height: 720 } : null });
  let child;
  function stop() {
    const old = child;
    child = undefined;
    old?.kill();
  }
  context.on('close', stop);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    page.on('close', () => { stop(); void context.close(); });
    await context.route('**/*', route => {
      const request = new URL(route.request().url());
      const f = files.get(request.pathname);
      if (!f || request.origin !== origin) return route.abort();
      return route.fulfill({ contentType: mime[request.pathname.split('.').pop()],
        headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'" },
        body: f.type === 'chunk' ? f.code : Buffer.from(f.source) });
    });
    let generation = 0;
    await page.exposeBinding('send', ({ frame }, id, cmd) => {
      if (frame !== page.mainFrame() || frame.url() !== url) return;
      if (cmd.kind === 'start' || cmd.kind === 'open') {
        stop();
        generation = id;
        const opening = cmd.kind === 'open';
        if (opening && (cmd.session !== session || (cmd.block && !blocks.has(cmd.block)))) {
          throw new Error('Only this disposable Session is allowed');
        }
        const args = [...binary.slice(1), project];
        if (opening) args.push(session, ...(cmd.block ? [cmd.block] : []));
        const proc = child = spawn(binary[0], args, { stdio: ['pipe', 'pipe', 'ignore'] });
        const send = update => page.evaluate(([id, update]) => window.receive(id, update), [id, update]);
        const fail = () => {
          if (child !== proc) return;
          stop();
          void send({ kind: 'offline', reason: 'Pipe closed. Check the shell before retyping.' }).catch(() => {});
        };
        proc.on('error', fail);
        proc.stdin.on('error', fail);
        void (async () => {
          for await (const line of createInterface({ input: proc.stdout })) {
            if (child !== proc) return;
            const update = JSON.parse(line);
            if (headless && update.kind === 'snapshot') verifySnapshot(update.data);
            if (update.kind === 'layout' && !blocks.has(update.selected)) return fail();
            await send(update);
            if (update.kind === 'offline') return;
          }
          if (opening) fail();
        })().catch(fail);
      } else if (id === generation && child) {
        if (cmd.kind === 'disconnect') stop();
        else if (cmd.kind === 'input' || cmd.kind === 'fit') {
          // Playwright callbacks can overlap. Node's Writable preserves order.
          if (child.stdin.writableLength > 128 * 1024) child.kill();
          else child.stdin.write(JSON.stringify(cmd) + '\n');
        }
      }
    });
    await page.goto(url);
    return { context, page };
  } catch (error) {
    await context.close();
    throw error;
  }
}
