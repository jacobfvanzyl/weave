/// <reference types="bun" />
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nightly } from './reference';

export const baseline = '79fae8620921514bab89c68fb0e9b6b35fc04b3c';
export const upstream = 'd199c1462746bb29d7782f05965a74395d5400a9';
const project = resolve(import.meta.dir, '../../..');
const source = resolve(project, 'docs/research/2026-12-14-t3-thread-parity.md');
const topics: Record<string, string> = {
  R: 'Text and code', F: 'Files and media', V: 'HTML and visuals', A: 'MCP Apps',
  P: 'Agent instructions', T: 'Running a turn', D: 'Decisions and plans',
  C: 'Composer and queue', M: 'Reply and review', N: 'Search and reading', S: 'Workspace and devices',
};
export const states = ['Shared', 'Partial', 'Gap', 'Keep', 'Probe'];
export const nextSteps = ['Guard', '1 App', '2 Host', '3 Agent', 'Decide', 'Measure'];
export type Evidence = { url: string; path: string; revision: string; end: number };
export type Case = {
  id: string; topic: string; section: string; state: string; next: string;
  trigger: string; verify: string; refs: string[];
};

// The Markdown table is the editable source of truth. Fail on malformed rows, lost anchors
// and ambiguous aliases (Markdown reference labels are case-insensitive).
export function casebook(markdown = readFileSync(source, 'utf8')) {
  const refs: Record<string, Evidence> = Object.create(null);
  const rows: Case[] = [];
  const last: Record<string, number> = {};
  const links = /^\[([\w.-]+)\]: (https:\/\/github\.com\/(pingdotgg\/t3code|jacobfvanzyl\/weave)\/blob\/([a-f0-9]{40})\/([\w./-]+)(?:#L(\d+)(?:-L(\d+))?)?)$/gm;
  for (const [, key, url, repo, revision, path, start, end] of markdown.matchAll(links)) {
    assert(!refs[key.toLowerCase()] && key === key.toLowerCase(), 'Duplicate or mixed-case alias ' + key);
    assert((repo === 'jacobfvanzyl/weave' ? [baseline] : [nightly, upstream]).includes(revision), 'Bad pin ' + key);
    assert(!start || (Number(start) > 0 && Number(start) <= Number(end || start)), 'Bad range ' + key);
    refs[key] = { url, path, revision, end: Number(end || start || 0) };
  }
  for (const [, key] of markdown.matchAll(/\[[^\]\n]+\]\[([\w.-]+)\]/g)) {
    assert(refs[key], 'Unresolved reference ' + key);
  }
  let section = '';
  let inTable = false;
  for (const line of markdown.split('\n')) {
    if (/^###? /.test(line)) section = line.replace(/^#+ /, '');
    if (line.startsWith('| ID | Weave |')) { inTable = true; continue; }
    if (!line.startsWith('|')) inTable = false;
    if (!inTable || line.startsWith('| ---')) continue;
    const fields = line.split('|').slice(1, -1).map((field) => field.trim());
    const [id, state, next, trigger, verify, evidence] = fields;
    assert(fields.length === 6 && fields.every(Boolean), 'Missing field in ' + line);
    const letter = id[0];
    const number = last[letter] = (last[letter] || 0) + 1;
    assert(topics[letter] && id === letter + String(number).padStart(2, '0'), 'Unexpected case ' + id);
    assert(states.includes(state) && nextSteps.includes(next), 'Unknown assessment for ' + id);
    const keys = Array.from(evidence.matchAll(/\[[^\]]+\]\[([\w.-]+)\]/g), (match) => match[1]);
    for (const pin of [baseline, nightly]) {
      assert(keys.some((key) => refs[key]?.revision === pin), 'Missing pinned evidence in ' + id + ' for ' + pin);
    }
    rows.push({ id, state, next, trigger, verify, section, topic: topics[letter], refs: keys });
  }
  assert.equal(rows.length, Array.from(markdown.matchAll(/^\| [A-Z]+\d+ /gm)).length, 'Case outside a table');
  for (const letter of Object.keys(topics)) assert(last[letter], 'Missing section ' + letter);
  const probes = [...markdown.split('### Model evaluation card')[1].split('\n## ')[0]
    .matchAll(/^\| ([^|]+) \| ([^|]+) \|$/gm)]
    .filter(([, request]) => request !== 'Prompt or intervention' && request !== '---')
    .map(([, request, expected], i) => ({ id: 'Eval ' + (i + 1), request, expected }));
  const instructions = [...markdown.matchAll(/^> (.+)$/gm)].map((m) => m[1]);
  assert(probes.length && instructions.length === 2, 'Expected model evaluation and two guidance paragraphs');
  // Expand the compact ranges in the delivery table, e.g. S34–35. A single check may
  // occur in multiple releases, but should only appear once within each review.
  const order = markdown.split('## Recommended delivery order')[1].split('\n## ')[0];
  const releases = [...order.matchAll(/^\| (\d+\. [^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)]
    .map(([, title, work, acceptance]) => {
      const ids = new Set<string>();
      for (const [, topic, start, end] of work.matchAll(/\b([A-Z])(\d\d)(?:–(\d\d))?\b/g)) {
        const first = Number(start);
        const final = Number(end ?? start);
        assert(first > 0 && first <= final && final <= last[topic], 'Bad case range in ' + work);
        for (let n = first; n <= final; n++) ids.add(topic + String(n).padStart(2, '0'));
      }
      assert(ids.size, 'Missing acceptance cases in ' + title);
      return { title, work, acceptance, ids: [...ids] };
    });
  assert(releases.length, 'Missing recommended delivery order');
  return { rows, refs, baseline, nightly, upstream, states, nextSteps, probes, instructions, releases };
}

// Read Git objects at their actual pins. No worktree checkout, network or dependency install.
export function checkSources(refs: Record<string, Evidence>, checkout: string) {
  const files = new Map<string, number>();
  for (const { revision, path, end } of Object.values(refs)) {
    const key = revision + ':' + path;
    files.set(key, Math.max(files.get(key) ?? 0, end));
  }
  for (const [cwd, pin] of [[project, baseline], [checkout, nightly], [checkout, upstream]]) {
    const keys = [...files.keys()].filter((key) => key.startsWith(pin + ':'));
    const { stdout, stderr, exitCode } = Bun.spawnSync(['git', 'cat-file', '--batch'], {
      cwd, stdin: Buffer.from(keys.join('\n') + '\n'),
    });
    assert.equal(exitCode, 0, stderr.toString());
    let offset = 0;
    for (const key of keys) {
      const header = stdout.indexOf(10, offset);
      const [, type, size] = stdout.toString('utf8', offset, header).split(' ');
      assert.equal(type, 'blob', 'Missing file or commit ' + key);
      offset = header + 1;
      const content = stdout.toString('utf8', offset, offset + Number(size));
      assert((files.get(key) ?? 0) <= content.replace(/\n$/, '').split('\n').length, 'Stale range ' + key);
      offset += Number(size) + 1;
    }
  }
  console.log('Verified', files.size, 'files at the three pinned revisions.');
}
