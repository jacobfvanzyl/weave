// Changing the input or the observer invalidates captures on both sides.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { samples, layouts } from './samples';
import { narration, chart, scenes } from './scenes';
import type { inspectReply } from './inspect.js';

export type Observation = ReturnType<typeof inspectReply>;
export type Reply = { key: string; final: Observation; stages: Observation[]; replay: boolean; cold?: Observation };
export type Timeline = { key: string; state: Observation };

const hash = createHash('sha256').update(JSON.stringify({ samples, layouts, narration, chart, scenes }));
for (const file of ['inspect.js', 'fixture.tsx', 't3-fixture.tsx', 't3-scenes.tsx', 'scenes.ts']) {
  hash.update(readFileSync(join(import.meta.dir, file)));
}
export const corpus = hash.digest('hex');

// Action-only changes leave the paired T3 and Weave rendering inputs unchanged.
export const actionCorpus = createHash('sha256').update(corpus)
  .update(readFileSync(join(import.meta.dir, 'actions.ts'))).digest('hex');
