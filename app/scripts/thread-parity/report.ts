/// <reference types="bun" />
// Build a portable inspection report without contacting either application.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { casebook, checkSources } from './casebook';
import { checkpoints } from './actions';
import { destinationCheckpoints, destinationCorpus } from './destination-checks';
import { publication, visualCheckpoints, visualCorpus } from './visual-checks';
import { actionCorpus, corpus, type Reply, type Timeline, type Observation } from './corpus';
import { checkReply } from './inspect.js';
import { tickScale } from './zoom';
import { measures } from './measurements';
import { samples, layouts } from './samples';
import { chart, narration, checkScene, scenes } from './scenes';

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    out: { type: 'string' }, checkout: { type: 'string' }, captures: { type: 'string' },
    'weave-tests': { type: 'string' }, 'weave-retry': { type: 'string' }, 't3-retry': { type: 'string' },
    'linux-assets': { type: 'string' }, actions: { type: 'boolean' }, destinations: { type: 'boolean' },
    visuals: { type: 'boolean' },
  },
});
const book = casebook();
if (values.checkout) checkSources(book.refs, resolve(values.checkout));
const ids = new Set(book.rows.map(({ id }) => id));
const examples = [...scenes, ...samples];
const allActions = [...checkpoints, ...destinationCheckpoints, ...visualCheckpoints];
for (const action of allActions) {
  for (const id of action.cases) assert(ids.has(id), 'Unknown action case ' + id);
}
assert.equal(new Set(allActions.map((action) => action.id)).size, allActions.length);
assert.deepEqual(Object.keys(measures).sort(), examples.map(({ id }) => id).sort());
for (const group of Object.values(measures)) {
  for (const m of group) for (const id of m.cases) assert(ids.has(id), 'Unknown case ' + id);
}
console.log(book.rows.length, 'cases with', Object.keys(book.refs).length, 'references.');
if (!values.out && !values.captures) process.exit(0);
assert(values.out && values.captures, 'Pass both --captures <directory> and --out <directory>.');
const root = resolve(values.captures);
const out = resolve(values.out);
mkdirSync(out, { recursive: true });

const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const suites = join(root, 'suites');
type TestFile = { name: string; status: string; assertionResults: { status: string; fullName: string }[] };
function suite(name: string, file: string, dir: string, selection?: string[]) {
  const run = json(file);
  const files = (run.testResults as TestFile[]).map(({ name, status, assertionResults }) => {
    const prefix = dir === 'evals' ? 'evals/mcp-tool-use/' : dir + '/src/';
    const path = name.slice(name.lastIndexOf('/' + prefix) + 1);
    assert(path.startsWith(prefix), 'Unexpected test path ' + name);
    const failed = assertionResults.filter((test) => test.status === 'failed').map((test) => test.fullName);
    return { path, status, tests: assertionResults.length, failed };
  });
  if (selection) assert.deepEqual(files.map((f) => f.path).sort(), selection.sort(), 'Unexpected files in ' + name);
  assert(files.length > 0 && run.numTotalTests > 0, 'Empty suite ' + name);
  return { name, files, passed: run.numPassedTests, failed: run.numFailedTests,
    skipped: run.numTotalTests - run.numPassedTests - run.numFailedTests,
    success: run.success && files.every((f) => f.status !== 'failed') };
}

const runs = [];
if (existsSync(suites)) {
  for (const file of readdirSync(suites).sort().filter((s) => s.endsWith('-selection.json'))) {
    const name = file.slice(0, -'-selection.json'.length);
    const selection = json(join(suites, file));
    assert.equal(selection.nightly, book.nightly);
    runs.push(suite('T3 · ' + name, join(suites, name + '.json'), selection.dir,
      selection.files.map((path: string) => selection.dir + '/' + path)));
  }
}
if (values['weave-tests']) runs.push(suite('Weave · app', values['weave-tests'], 'app'));
if (values['weave-retry']) runs.push(suite('Weave · rerun', values['weave-retry'], 'app'));
if (values['t3-retry']) runs.push(suite('T3 · rerun', values['t3-retry'], 'apps/web'));
if (values['linux-assets']) runs.push(suite('T3 · Linux asset rerun', values['linux-assets'], 'apps/server',
  ['apps/server/src/assets/AssetAccess.test.ts', 'apps/server/src/assets/AttachmentUpload.test.ts']));

// Include matching pins and results only. Never serialize absolute test paths, stdout, stacks
// or raw sessions. Case authors can rerun the paired examples without running any suite.
const engines = ['t3-chromium', 'weave-chromium', 'weave-webkit'];
const pictures: Record<string, string> = {};
const hasTick = engines.some((name) => existsSync(join(root, name + '-tick')));
function collect(name: string, tick: boolean) {
  const dir = join(root, name + (tick ? '-tick' : ''));
  const result = json(join(dir, 'results.json'));
  assert.equal(result.scale ?? 1, tick ? tickScale : 1, 'Unexpected zoom. Re-run ' + dir);
  assert.equal(result.corpus, corpus, 'Stale captures. Re-run ' + name);
  assert.equal(result.engine, name.split('-')[1]);
  if (name === 't3-chromium') assert.equal(result.nightly, book.nightly);
  else assert.match(result.revision, /^[a-f0-9]{40}$/);
  assert.deepEqual(result.failures, [], 'Invariant failure in ' + name);
  const rows = new Map((result.results as Reply[]).map((row) => [row.key, row]));
  const frames = new Map((result.timelines as Timeline[]).map((row) => [row.key, row.state]));
  assert.equal(rows.size, layouts.length * samples.length);
  assert.equal(frames.size, layouts.length * scenes.reduce((n, s) => n + s.stages.length, 0));
  const captures: Record<string, unknown> = {};
  function capture(id: string, key: string, state: Observation, width: number, png = readFileSync(join(dir, key + '.png'))) {
    assert.equal(png.subarray(1, 4).toString(), 'PNG', key);
    assert(Math.abs(png.readUInt32BE(16) - width - 24) <= (tick ? 1 : 0), 'Unexpected capture width ' + key);
    const values = measures[id].map(({ read }) => read(state));
    assert(!values.includes(undefined), 'Missing observation ' + key);
    const captureKey = tick ? 'tick-' + key : key;
    const image = name + '/' + captureKey;
    pictures[image] = 'data:image/png;base64,' + png.toString('base64');
    captures[captureKey] = { image, state, values };
  }
  const paired: (Timeline & { digest: string })[] = values.visuals && name !== 't3-chromium'
    ? json(join(dir + '-visuals', 'results.json')).timelines : [];
  if (values.visuals && name !== 't3-chromium') assert.equal(paired.length, layouts.length * publication.stages.length);
  for (const layout of layouts) {
    const prefix = layout.name + '-';
    for (const { id, steps } of samples) {
      const key = prefix + id;
      const row = rows.get(key);
      assert(row && row.stages.length === steps.length - 1, 'Missing reply or stage ' + key);
      assert.deepEqual(checkReply(id, row), [], name + '/' + key);
      row.stages.forEach((state, i) => capture(id, key + '-step' + (i + 1), state, layout.width));
      capture(id, key, row.final, layout.width);
    }
    for (const { id, stages } of scenes) stages.forEach((stage, i) => {
      const key = prefix + id + '-' + i;
      const state = frames.get(key);
      assert(state, 'Missing timeline ' + key);
      checkScene(id, stage, state.text);
      capture(id, key, state, layout.width);
      if (values.visuals && id === 'visual') {
        const target = prefix + publication.id + '-' + i;
        if (name === 't3-chromium') {
          const zoom = tick ? 'tick-' : '';
          assert.equal(state.counts.iframe, 1);
          captures[zoom + target] = captures[zoom + key];
        } else {
          assert(!state.counts.iframe, 'An ordinary tool reply opened a frame.');
          const item = paired.find(row => row.key === target);
          assert(item, 'Missing paired publication ' + target);
          const png = readFileSync(join(dir + '-visuals', target + '.png'));
          assert.equal(item.digest, createHash('sha256').update(png).digest('hex'));
          checkScene(id, stage, item.state.text);
          assert.equal(item.state.counts.iframe, 1);
          capture(id, target, item.state, layout.width, png);
        }
      }
    });
  }
  return { name, revision: result.revision ?? result.nightly, modified: result.modified ?? false, captures };
}
const data = engines.map((name) => {
  const base = collect(name, false);
  if (hasTick) {
    const enlarged = collect(name, true);
    assert.equal(enlarged.revision, base.revision, 'Both scales must use the same revision of ' + name);
    assert.equal(enlarged.modified, base.modified, 'Both scales must use the same build of ' + name);
    Object.assign(base.captures, enlarged.captures);
  }
  return base;
});
assert.equal(data[1].revision, data[2].revision, 'Use the same Weave revision for both engines');
assert.equal(data[1].modified, data[2].modified, 'Inconsistent Weave build states');

// The action run exercises Weave only. Keep its pictures out of the paired measurements.
// A partial run, a different zoom or a screenshot left over from another run cannot qualify.
const interactions = {
  actions: { expected: actionCorpus, steps: checkpoints },
  destinations: { expected: destinationCorpus, steps: destinationCheckpoints },
  visuals: { expected: visualCorpus, steps: visualCheckpoints },
};
function collectActions(kind: keyof typeof interactions, files: Record<string, string>) {
  const { expected, steps } = interactions[kind];
  for (const { name, revision, modified } of data.slice(1)) {
    for (const tick of hasTick ? [false, true] : [false]) {
      const dir = join(root, name + (tick ? '-tick' : '') + '-' + kind);
      const result = json(join(dir, 'results.json'));
      assert.equal(result.corpus, corpus, 'Stale fixtures in ' + dir);
      assert.equal(result[kind]?.corpus, expected, 'Incomplete or stale action run. Re-run ' + dir);
      assert.equal(result.revision, revision, 'Action and reply revisions differ in ' + dir);
      assert.equal(result.modified, modified, 'Inconsistent action build in ' + dir);
      assert.equal(result.engine, name.split('-')[1], 'Unexpected browser in ' + dir);
      assert.equal(result.scale, tick ? tickScale : 1, 'Unexpected action zoom in ' + dir);
      assert.deepEqual(result.failures, [], 'Action failure in ' + dir);
      assert.equal(Object.keys(result[kind].pictures).length, steps.length * 2, 'Unexpected checkpoints in ' + dir);
      for (const { id } of steps) for (const input of ['keyboard', 'touch']) {
        const key = input + '-' + id;
        const png = readFileSync(join(dir, key + '.png'));
        const digest = createHash('sha256').update(png).digest('hex');
        assert.equal(result[kind].pictures[key], digest, 'Mismatched action screenshot ' + key + ' in ' + dir);
        const image = name + '/actions/' + (tick ? 'tick-' : '') + key;
        files[image] = digest;
        pictures[image] = 'data:image/png;base64,' + png.toString('base64');
      }
    }
  }
}
function collectInteractions() {
  if (!values.actions && !values.destinations && !values.visuals) return;
  const files: Record<string, string> = {};
  collectActions('actions', files);
  if (values.destinations) collectActions('destinations', files);
  if (values.visuals) collectActions('visuals', files);
  return { corpus: actionCorpus, files, checkpoints: [
    ...checkpoints, ...(values.destinations ? destinationCheckpoints : []), ...(values.visuals ? visualCheckpoints : []),
  ],
    visualCorpus: values.visuals ? visualCorpus : undefined,
    destinationCorpus: values.destinations ? destinationCorpus : undefined };
}
const actions = collectInteractions();

const fixtures = examples.map((item) => ({
  id: item.id, title: item.title, cases: [...new Set(measures[item.id].flatMap((m) => m.cases))],
  labels: measures[item.id].map((m) => m.label),
  stages: 'stages' in item ? item.stages.map((label, i) => ({
    label, suffix: '-' + i, input: JSON.stringify(item.id === 'turn' ? narration : chart, null, 2),
  })) : item.steps.map((_, index) => {
    const last = index === item.steps.length - 1;
    return { label: last ? 'Complete' : 'Chunk ' + (index + 1), suffix: last ? '' : '-step' + (index + 1),
      input: item.steps.slice(0, index + 1).join('') };
  }),
  role: 'steps' in item ? (item.user ? 'Prompt' : 'Agent') : 'Timeline',
  math: 'math' in item && !!item.math,
}));
if (values.visuals) {
  const control = fixtures.find(item => item.id === 'visual')!;
  fixtures.splice(fixtures.indexOf(control), 0, { ...control, id: publication.id, title: publication.title });
  control.title = 'The same chart in an ordinary tool reply';
}
// A passing review belongs to this candidate and these criteria. Two local builds can
// share HEAD, so also bind reviews of modified builds to their recorded observations.
const candidate = data[1].revision;
const reviewId = createHash('sha256').update(JSON.stringify([
  book, corpus, candidate, fixtures, hasTick, data[1].modified ? data.slice(1) : null,
  ...(actions ? [actions.corpus, actions.destinationCorpus, actions.visualCorpus, data[1].modified ? actions.files : null] : []),
])).digest('hex');
const report = { ...book, corpus, reviewId, data, actions, runs, layouts, fixtures, tickScale: hasTick ? tickScale : null,
  renders: layouts.length * samples.length * data.length * (hasTick ? 2 : 1) };
const embed = (name: string, value: unknown) => {
  const template = readFileSync(join(import.meta.dir, name), 'utf8');
  const safe = JSON.stringify(value).replaceAll('<', '\\u003c');
  return template.replace('/*DATA*/', () => safe);
};
await Bun.write(join(out, 'evidence.json'), JSON.stringify(report, null, 2));
await Bun.write(join(out, 'review.html'), embed('review.html', { ...report, pictures }));
console.log('Wrote', Object.keys(pictures).length, 'captures and', runs.length, 'test runs to', out);
