/// <reference types="bun" />
// S34–35. Exercise a real Tauri window, including AppKit shortcuts and four separate
// launches. The observer is linked only into a throwaway app with its own WebKit store.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

type Step = {
  id: string; step: number; picture?: boolean;
  menu?: string; item?: string; key?: string; code?: number; character?: string;
  alt?: boolean; shift?: boolean; pad?: boolean; size?: [number, number];
  focus?: 'terminal' | 'composer'; font?: number; blocks?: number; dialog?: boolean;
};

const reset = { key: '0', code: 29, step: 0 };
const up = { key: '=', code: 24 };
const down = { key: '-', code: 27 };
const zoomIn = { menu: 'View', item: 'Zoom In' };
const actual = { menu: 'View', item: 'Actual Size', step: 0 };
const settings = { menu: 'Session', item: 'Settings…', dialog: true };
const runs: Record<string, Step[]> = {
  markdown: [
    { id: 'normal', step: 0, picture: true },
    { id: 'up', ...zoomIn, step: 1, picture: true },
    { id: 'out', menu: 'View', item: 'Zoom Out', step: 0 },
    { id: 'composer', focus: 'composer', step: 0 },
    { id: 'plus', key: '+', code: 24, shift: true, step: 1 },
    { id: 'add', key: '+', code: 69, pad: true, step: 2 },
    { id: 'subtract', key: '-', code: 78, pad: true, step: 1 },
    { id: 'zero', key: '0', code: 82, pad: true, step: 0 },
    ...[1, 2, 3, 4, 5, 6, 6].map((step, i) => ({ id: `up-${i + 1}`, ...up, step })),
    { id: 'actual', ...actual },
    ...[-1, -2, -3, -4, -4].map((step, i) => ({ id: `down-${i + 1}`, ...down, step })),
    { id: 'reset', ...reset },
    { id: 'settings', ...settings, step: 0, picture: true },
    { id: 'dialog', ...zoomIn, step: 1, dialog: true, picture: true },
    { id: 'guard', key: 'w', code: 13, step: 1, dialog: true, blocks: 1 },
  ],
  session: [
    { id: 'restore', step: 1, blocks: 3 },
    { id: 'terminal', focus: 'terminal', step: 1 },
    { id: 'larger', ...up, alt: true, character: '≠', step: 1, font: 17 },
    { id: 'global', ...up, step: 2, font: 17 },
    { id: 'smaller', ...down, alt: true, character: '–', step: 2, font: 16 },
    { id: 'smaller-again', ...down, alt: true, character: '–', step: 2, font: 15 },
    { id: 'app-reset', ...reset, font: 15 },
    { id: 'text-reset', ...reset, alt: true, character: 'º', font: 16 },
    { id: 'keypad', key: '=', code: 81, pad: true, step: 1, font: 16 },
    { id: 'expand', key: '\r', code: 36, shift: true, step: 1, font: 16, blocks: 1 },
    { id: 'restore-layout', key: '\r', code: 36, shift: true, step: 1, font: 16, blocks: 3 },
  ],
  unpaired: [
    { id: 'before-pairing', step: 1 },
    { id: 'up', ...up, step: 2 },
    { id: 'back', ...actual },
  ],
  thread: [
    { id: 'fresh', step: 0 },
    { id: 'reference', size: [1000, 720], step: 0, picture: true },
    { id: 'tick', ...up, step: 1, picture: true },
    { id: 'small', size: [720, 480], step: 1, picture: true },
    ...[2, 3, 4, 5, 6].map((step) => ({ id: `small-${step}`, ...up, step })),
    { id: 'dialog', ...settings, step: 6, picture: true },
    { id: 'reset', ...reset, dialog: true },
  ],
};

// The DOM describes CSS pixels. The observer also reads WKWebView's native bounds in points.
const measure = String.raw`(() => {
  const visible = selector => [...document.querySelectorAll(selector)].filter(el => el.getBoundingClientRect().width);
  const rect = selector => visible(selector)[0]?.getBoundingClientRect();
  const toggle = rect('button[aria-label*="Sessions"][aria-expanded]');
  const dialog = rect('[role="dialog"]');
  const composer = visible('[data-slot="prompt-input-textarea"]')[0];
  const canvas = visible('[data-slot="page-terminal"] canvas')[0];
  return {
    width: innerWidth, height: innerHeight, ratio: devicePixelRatio, layout: document.documentElement.scrollWidth,
    composer: composer && { overflow: getComputedStyle(composer).overflowX, width: composer.clientWidth, scroll: composer.scrollWidth },
    line: rect('[data-slot="chat-pane"] p')?.height ?? null,
    stored: localStorage.getItem('weave.appZoom'), font: Number(localStorage.getItem('weave.terminalFontSize')),
    blocks: visible('[data-slot="docked-block"]').length, focus: document.activeElement?.getAttribute('aria-label'),
    dialog: dialog && { width: dialog.width, bottom: dialog.bottom, top: dialog.top },
    toggle: toggle && { left: toggle.left, middle: toggle.top + toggle.height / 2 },
    canvas: canvas && { pixels: canvas.width, css: canvas.getBoundingClientRect().width }
  };
})()`;

type Item = { title: string; key: string; cmd: number; alt: number; shift: number; enabled: boolean };
type Menu = { menus: string[]; view: Item[]; block: Item[]; window: Item[] };
type Reading = {
  id: string; scale: number; points: number; backing: number; lightsRight: number; lightsCenter: number;
  page: {
    width: number; height: number; ratio: number; layout: number; line: number | null; stored: string | null; font: number;
    composer?: { overflow: string; width: number; scroll: number };
    blocks: number; focus: string | null; dialog?: { width: number; bottom: number; top: number };
    toggle?: { left: number; middle: number }; canvas?: { pixels: number; css: number };
  };
};

function checkMenu(menu: Menu) {
  assert.equal(menu.menus.filter((name) => name === 'View').length, 1);
  const shortcut = (i: Item) => [i.title, i.key, i.cmd, i.alt, i.shift, i.enabled];
  assert.deepEqual(menu.view.slice(0, 3).map(shortcut), [
    ['Actual Size', '0', 1, 0, 0, true], ['Zoom In', '=', 1, 0, 0, true], ['Zoom Out', '-', 1, 0, 0, true],
  ]);
  assert.equal(menu.view.filter((i) => i.key === 'f').length, 1);
  assert(menu.window.some((i) => i.title === 'Zoom'));
  assert.deepEqual(menu.block.filter((i) => i.title.includes('Terminal Text')).map(shortcut), [
    ['Larger Terminal Text', '=', 1, 1, 0, true], ['Smaller Terminal Text', '-', 1, 1, 0, true],
    ['Actual Terminal Text Size', '0', 1, 1, 0, true],
  ]);
}

function check(fixture: string, step: Step, row: Reading) {
  const { page, scale, points } = row;
  const name = `${fixture}/${step.id}`;
  assert.equal(row.id, step.id, name);
  assert(Math.abs(scale - 1.2 ** (step.step / 2)) < 1e-5, `${name} at ${scale}`);
  assert.equal(page.stored, step.step === 0 ? null : String(step.step), name);
  assert(Math.abs(page.ratio - scale * row.backing) < 0.001, `${name} pixel density`);
  assert(Math.abs(page.width * scale - points) < 2, `${name} viewport`);
  assert(page.layout <= page.width + 1, `${name} horizontal overflow`);
  if (step.size) assert.equal(points, step.size[0], name);
  if (step.blocks) assert.equal(page.blocks, step.blocks, name);
  if (step.focus === 'composer' || (fixture === 'thread' && !step.dialog)) assert(page.composer, name + ' composer');
  if (page.composer) {
    assert(['hidden', 'clip'].includes(page.composer.overflow), name + ' horizontal composer scrollbar');
  }
  if (step.font) assert.equal(page.font, step.font, name);
  if (step.focus) assert.equal(page.focus, step.focus === 'terminal' ? 'Terminal input' : 'Message agent', name);
  if (step.dialog) {
    assert(page.dialog && page.dialog.top >= 0 && page.dialog.bottom <= page.height + 1, `${name} dialog`);
  } else if (fixture !== 'unpaired') {
    assert(page.toggle && page.toggle.left * scale >= row.lightsRight, `${name} overlaps window controls`);
    if (scale < 1.15) assert(Math.abs(page.toggle.middle * scale - row.lightsCenter) < 1, `${name} title bar`);
  }
  if (fixture === 'session') {
    assert(page.canvas && Math.abs(page.canvas.pixels - page.canvas.css * page.ratio) <= 1, `${name} canvas`);
  }
}

// Compare a single line and a Settings panel in window points. Text and non-text UI
// should both grow by one T3 tick without changing the size of the window.
function checkGrowth(rows: Reading[]) {
  const find = (id: string) => rows.find((item) => item.id === id)!;
  const grew = (before: Reading, after: Reading, width: (row: Reading['page']) => number) => {
    const points = (row: Reading) => width(row.page) * row.page.ratio / row.backing;
    assert.equal(before.points, after.points);
    assert(Math.abs(points(after) / points(before) - Math.sqrt(1.2)) < 0.002, after.id);
  };
  grew(find('normal'), find('up'), (page) => page.line!);
  grew(find('settings'), find('dialog'), (page) => page.dialog!.width);
}

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { out: { type: 'string' } } });
assert(process.platform === 'darwin' && values.out, 'Run on a Mac with --out <directory>');
const app = resolve(import.meta.dir, '../..');
const shell = join(app, 'src-tauri');
const base = resolve(values.out);
mkdirSync(base, { recursive: true });
const out = mkdtempSync(join(base, 'mac-zoom-'));
const id = `local.weave.zoomcheck.${crypto.randomUUID()}`;
const bundle = join(out, 'Check.app');
const binary = join(bundle, 'Contents/MacOS/check');
const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: '11.0' };
const build = (tool: string, args: string[]) => execFileSync(tool, args, { cwd: shell, env, stdio: 'inherit' });
console.log('Mac zoom output', out);
try {
  execFileSync('bun', ['run', 'ghostty:web'], { cwd: app, env, stdio: 'inherit' });
  execFileSync('bun', ['run', 'build'], { cwd: app, env, stdio: 'inherit' });
  build('cargo', ['build', '--locked', '--features', 'tauri/custom-protocol', '--lib']);
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'],
    { cwd: shell, env, encoding: 'utf8' }));
  const object = join(out, 'observer.o');
  mkdirSync(join(bundle, 'Contents/MacOS'), { recursive: true });
  writeFileSync(join(bundle, 'Contents/Info.plist'), `<plist version="1.0"><dict>
    <key>CFBundleName</key><string>Weave Zoom Check</string>
    <key>CFBundleExecutable</key><string>check</string>
    <key>CFBundleIdentifier</key><string>${id}</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>LSUIElement</key><true/>
  </dict></plist>`);
  build('xcrun', ['clang', '-fobjc-arc', '-fblocks', '-mmacosx-version-min=11.0', '-c',
    join(import.meta.dir, 'mac-zoom.m'), '-o', object]);
  // Reuse the real entry point and built app. Leave cargo's normal executable untouched.
  build('rustc', ['--edition=2024', 'src/main.rs', '--extern', `weave_app=${meta.target_directory}/debug/libweave_app.rlib`,
    '-L', `dependency=${meta.build_directory}/debug/deps`, '-C', `link-arg=${object}`,
    '-C', 'link-arg=-framework', '-C', 'link-arg=WebKit', '-C', 'link-arg=-framework', '-C', 'link-arg=Cocoa', '-o', binary]);
  build('codesign', ['-s', '-', '--force', bundle]);

  writeFileSync(join(out, 'measure.js'), measure);
  for (const [fixture, steps] of Object.entries(runs)) {
    writeFileSync(join(out, `${fixture}.json`), JSON.stringify(steps, null, 2));
    const lines = execFileSync(binary, [`--mock=${fixture}`], {
      cwd: out, encoding: 'utf8', timeout: 75_000, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...env, ZOOM_FIXTURE: fixture, WEAVE_DAEMON_DIR: join(out, 'daemon'), XDG_STATE_HOME: join(out, 'state'),
        WEAVE_TERMINAL_CHECK: undefined, WEAVE_TERMINAL_CHECK_TERMINAL: undefined },
    });
    writeFileSync(join(out, `${fixture}.jsonl`), lines);
    const [menu, ...rows] = lines.trim().split('\n').map((line) => JSON.parse(line));
    checkMenu(menu);
    assert.equal(rows.length, steps.length, fixture);
    for (const [i, step] of steps.entries()) check(fixture, step, rows[i]);
    if (fixture === 'markdown') checkGrowth(rows);
    console.log(`PASS ${fixture} (${steps.length} measurements)`);
  }
} finally {
  rmSync(bundle, { recursive: true, force: true });
  rmSync(join(out, 'observer.o'), { force: true });
  for (const dir of ['WebKit', 'Caches']) rmSync(join(homedir(), 'Library', dir, id), { recursive: true, force: true });
}
