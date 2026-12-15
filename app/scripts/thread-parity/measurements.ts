// Each measurement answers one small question. A detected affordance says nothing about whether
// activating it works. A missing one may represent an intentional difference (e.g. inert HTML).
import type { inspectReply } from './inspect.js';

type State = ReturnType<typeof inspectReply>;
type Measure = { cases: string[]; label: string; read: (state: State) => unknown };
const measure = (cases: string, label: string, read: Measure['read']): Measure =>
  ({ cases: cases.split(' '), label, read });
const count = (selector: string) => (s: State) => s.counts[selector] ?? 0;
const control = (pattern: RegExp) => (s: State) => s.controls.some((label: string) => pattern.test(label));
const math = (s: State) => count('.katex')(s) + count('[data-markdown-math]')(s);
const fragments = measure('R13', 'Missing in-reply targets', (s) => s.missingFragments.join(', ') || 'None');
const table = measure('R18', 'Copy table control', control(/copy table/i));
const wrap = measure('R22', 'Line wrap control', control(/line wrap|^wrap lines$/i));
const code = measure('R20', 'Copy code control', control(/copy code/i));
export const measures: Record<string, Measure[]> = {
  prose: [
    measure('R01', 'Visibly bold phrases out of two', (s) => s.paintedBold.length),
    measure('R02 N18', 'Heading levels', (s) => s.headings.map(([h]) => h.replace(/^H/, '')).join(', ')),
    measure('R03', 'Forced line break before “break”', (s) => /hard *\nbreak/.test(s.text)),
  ],
  prompt: [
    measure('R04', 'Authored line break preserved', (s) => /Review this\.\s*\nKeep this line/.test(s.text)),
    measure('R04', 'Literal keyboard tag', (s) => s.text.includes('<kbd>Enter</kbd>')),
    measure('R04 R26', 'Typeset formulas', math),
  ],
  lists: [measure('R05', 'First ordered marker', (s) => s.listStarts[0]),
    measure('R05 R07', 'Checked tasks', count('input:checked'))],
  gutter: [measure('R06', 'First ordered marker', (s) => s.listStarts[0]), code],
  tables: [measure('R17', 'Cells including padding', count('td')),
    measure('R17', 'First row alignment', (s) => s.alignments.join(', ')), table],
  wide: [measure('R12', 'Overflow outside the reply (px)', (s) => s.overflow), table, wrap],
  alerts: [measure('R08', 'Raw leading alert markers left in text', (s) =>
    (s.text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gm) ?? []).length)],
  details: [measure('V01', 'Named disclosure', control(/Open the evidence/)), measure('V01', 'Keyboard tags', count('kbd'))],
  raw: [measure('V02', 'HTML table elements', count('table')), measure('V02', 'Ruby annotations', count('ruby'))],
  inert: [measure('V02', 'Active script or frame elements', (s) => count('script')(s) + count('iframe')(s)), code],
  bidi: [measure('R10', 'Explicit RTL elements', count('[dir="rtl"]')),
    measure('R11', 'Literal bold markers in the Chinese sentence', (s) => s.text.includes('**已返回总部工作。**'))],
  notes: [fragments, measure('R14', 'Same-document links', count('a[href^="#"]'))],
  paths: [measure('F01', 'Labels for app.ts', (s) => s.controls.filter((label: string) => label.includes('app.ts')).join(' / ') || 'None'),
    measure('F02 F03', 'File options offered', control(/File options/i))],
  code: [code, wrap, measure('R24', 'Terminal action offered', control(/run in terminal/i))],
  document: [measure('R23', 'Rendered Markdown toggle', control(/rendered markdown|^preview markdown$/i)), code],
  insight: [measure('R09', 'Raw rule still visible', (s) => s.text.includes('────'))],
  'math-default': [measure('R26', 'Typeset formulas', math)],
  math: [measure('R27', 'Typeset formulas', math), measure('R26', 'Currency preserved', (s) => s.text.includes('$5') && s.text.includes('$10'))],
  'math-edge': [measure('R28', 'Math elements including errors', math), measure('R28', 'Literal code', (s) => s.text.includes('$x$'))],
  diagram: [measure('R29', 'Open larger diagram', control(/fullscreen|expand diagram/i)),
    measure('R30', 'View source toggle', control(/^show code$|^diagram source$/i)), measure('R30', 'Inline zoom control', control(/zoom in/i))],
  'broken-diagram': [measure('R31', 'Source available', (s) => s.text.includes('flowchart LR'))],
  stream: [fragments, measure('R25 R32', 'Code with the final line', (s) => s.text.includes('total = 2'))],
  late: [fragments, measure('R16', 'Cells after last chunk', count('td'))],
  unfinished: [measure('V03', 'Body visible after interrupted disclosure', (s) => s.text.includes('Keep this visible.'))],
  turn: [measure('T06 T09', 'Opening explanation visible', (s) => s.text.includes("I'll read the parser")),
    measure('T09 N16', 'Final answer visible', (s) => s.text.includes('the tests pass.'))],
  visual: [measure('P02 V11 V13', 'Inline document frames', count('iframe')),
    measure('V13', 'Text conclusion visible', (s) => s.text.includes('B was slowest at 18 minutes'))],
};
