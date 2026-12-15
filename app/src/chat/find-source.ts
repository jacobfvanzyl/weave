import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { findPattern } from '@/lib/find';
import type { TranscriptMessage, TranscriptVisual } from './acp-transcript';

export function phrasePattern(query: string) {
  return new RegExp(findPattern(query).source.replace(/\s+/gu, '\\s+'), 'giu');
}

type Span = { from: number; to: number };
type Run = { at: number; skip: number };
type Projection = { source: string; text: string; runs: Run[] };
const cache = new WeakMap<TranscriptMessage, Projection>();
const markdown = unified().use(remarkParse).use(remarkGfm);

/** Only drop delimiters identified by the Markdown parser. Asterisks in a code block,
 * raw HTML, and the person's literal prompt must keep their meaning. */
function formatted(message: TranscriptMessage, source: string) {
  const cached = cache.get(message);
  if (cached?.source === source) return cached;
  const omit: Span[] = [];
  type Node = {
    type: string; children?: Node[];
    position?: { start: { offset?: number }; end: { offset?: number } };
  };
  function visit(node: Node) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (['emphasis', 'strong', 'delete', 'link', 'linkReference'].includes(node.type)) {
        const from = node.children?.[0]?.position?.start.offset;
        const to = node.children?.at(-1)?.position?.end.offset;
        if (from !== undefined && to !== undefined) omit.push({ from: start, to: from }, { from: to, to: end });
      }
      if (node.type === 'inlineCode') {
        const n = source.slice(start, end).match(/^\x60+/)?.[0].length ?? 0;
        if (n) omit.push({ from: start, to: start + n }, { from: end - n, to: end });
      }
    }
    node.children?.forEach(visit);
  }
  visit(markdown.parse(source));
  let text = '';
  let offset = 0;
  const runs: Run[] = [{ at: 0, skip: 0 }];
  for (const { from, to } of omit.sort((a, b) => a.from - b.from)) {
    if (from < offset || from >= to) continue;
    text += source.slice(offset, from);
    runs.push({ at: text.length, skip: to - text.length });
    offset = to;
  }
  const result = { source, text: text + source.slice(offset), runs };
  cache.set(message, result);
  return result;
}

function* spans(text: string, pattern: RegExp, runs?: Run[]): Generator<Span> {
  let run = 0;
  const original = (index: number) => {
    if (!runs) return index;
    while (run + 1 < runs.length && runs[run + 1].at <= index) run++;
    return index + runs[run].skip;
  };
  for (const found of text.matchAll(pattern)) {
    yield { from: original(found.index), to: original(found.index + found[0].length - 1) + 1 };
  }
}

/** Merge in source order, keeping hidden destinations and explicit syntax searchable.
 * Don't retain an array of matches, even for a single letter in a long Thread. */
export function* sourceMatches(message: TranscriptMessage | TranscriptVisual, source: string, pattern: RegExp, query: string): Generator<Span> {
  const raw = spans(source, pattern);
  if (message.kind === 'visual' || message.role !== 'assistant' || query.length < 2 || source.length > 65_536 || !/[*_~\x60[]/.test(source)) {
    yield* raw;
    return;
  }
  const { text, runs } = formatted(message, source);
  if (text === source) { yield* raw; return; }
  let next = raw.next();
  for (const visible of spans(text, pattern, runs)) {
    while (!next.done && next.value.from < visible.from) {
      yield next.value;
      next = raw.next();
    }
    if (!next.done && next.value.from === visible.from) next = raw.next();
    yield visible;
  }
  if (!next.done) yield next.value;
  yield* raw;
}
