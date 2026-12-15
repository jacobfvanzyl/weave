import remarkParse from 'remark-parse';
import { unified } from 'unified';

// Claude Code's explanatory style surrounds a note with a starred title and a rule.
// Preserve the literal example in code, and keep an unfinished note visible as ordinary text.
const title = /^ {0,3}(`?)★ Insight[ \t]+─{3,}\1[ \t]*$/u;
const rule = /^ {0,3}(`?)─{3,}\1[ \t]*$/u;
const parser = unified().use(remarkParse);

export function withInsights(source: string) {
  if (!source.includes('★ Insight')) return source;
  const lines = source.split(/\r?\n/);
  let start = -1;
  // Only top-level prose can open or close a note. Markdown can occur between the two.
  for (const block of parser.parse(source).children) {
    if (block.type !== 'paragraph' || !block.position) continue;
    for (let i = block.position.start.line - 1; i < block.position.end.line; i++) {
      if (title.test(lines[i])) start = i;
      else if (start >= 0 && rule.test(lines[i])) {
        if (i > start + 1) {
          lines[start] = '\n> [!INSIGHT]';
          for (let j = start + 1; j < i; j++) lines[j] = '> ' + lines[j];
          lines[i] = '';
        }
        start = -1;
      }
    }
  }
  return lines.join('\n');
}
