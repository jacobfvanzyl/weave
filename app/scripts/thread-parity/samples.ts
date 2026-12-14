// Synthetic text. No active external URLs, real paths or app data are needed.
// Each step appends to the same message. The last step is also replayed cold.
export type Sample = {
  id: string;
  title: string;
  steps: string[];
  user?: boolean;
  // Synthetic fixtures deliberately use both T3's default and opt-in math mode.
  math?: boolean;
};

const fence = (language: string, body: string) => '```' + language + '\n' + body + '\n```';
const one = (id: string, title: string, text: string): Sample => ({ id, title, steps: [text] });
const formula = String.raw`It costs $5 and $10. Keep $HOME visible. Replace x with $x^2 + 1$ or \(x + y\).

$$
\sum_{i=1}^{n} i = \frac{n(n+1)}{2}
$$`;

export const samples: Sample[] = [
  one('prose', 'Prose and hierarchy',
    '# A quieter inbox\n\nThe **first pass** kept *every* request. The second kept ~~none~~ **only unresolved requests**.\n\n' +
    '## What changed\n\nUse `status --open`. This is a soft\nbreak and this is a hard  \nbreak.\n\n' +
    '### Reading order\n\n> Keep the reason next to the decision.\n\n---\n\nNext step — review the two remaining requests.'),
  { ...one('prompt', 'Authored prompt, literal text and line breaks',
    'Review this.\nKeep this line.\n\n  First column\n  Second column\n\n3. Start\n9. Finish\n\n' +
    'A ~single~ choice, <kbd>Enter</kbd>, and $x^2$.'), user: true, math: true },
  one('lists', 'Nested lists, numbering and tasks',
    '3. Open the Session.\n4. Review the changes.\n   - First the app\n   - Then the Host\n\n5. Return here.\n\n' +
    '- [x] Read the notes\n- [ ] Confirm the outcome\n  - [ ] Check the smaller screen'),
  one('gutter', 'Long markers, nesting and quoted code',
    '999. Review the release\n1000. Close the issue\n      - Confirm the outcome\n\n' +
    '> Review log\n>\n> ```ts\n> const next = results.map((item) => item.status).filter(Boolean);\n> ```'),
  one('tables', 'Alignment, a literal pipe and a ragged row',
    '## Replay results\n\n| Device | Outcome | Time |\n|:--|:--:|--:|\n| Mac | **Ready** | 8.2 s |\n' +
    '| iPad | `a \\| b` | 11.6 s |\n| iPhone | Pending<br>approval | 9.3 s |\n| Offline |'),
  one('wide', 'Wide table, unbroken token and long code line',
    '| Environment | Last successful verification | Current thread | Version |\n|---|---|---|---|\n' +
    '| Preview | 2026-12-14T12:00:00Z | active | 0.1.17 |\n\n' +
    'Digest ' + '4f3ab280'.repeat(16) + '\n\n' +
    fence('ts', 'const ready = updates.filter((event) => event.kind === "done").map((event) => event.threadId);')),
  one('alerts', 'Five GitHub alerts and a plain quote',
    ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'].map((kind, i) =>
      '> [!' + kind + ']\n> ' + ['The draft stays local.', 'Use `⌘F` to find a turn.', 'One request still needs you.',
        'This changes the active thread.', 'Keep a copy of the original.'][i]).join('\n\n') +
    '\n\n> The text [!TIP] here is part of a sentence.'),
  one('details', 'Inline HTML and collapsible content',
    'Press <kbd>⌘</kbd> + <kbd>K</kbd>. H<sub>2</sub>O · x<sup>2</sup> · <del>old</del> <ins>new</ins>.\n\n' +
    '<details><summary>Open the evidence</summary>\n\n**Two** samples.\n\n- One\n- Two\n\n</details>\n\nThe conclusion stays visible.'),
  one('raw', 'Rich HTML inside prose',
    'Read <mark>this</mark> first. <ruby>東京<rt>とうきょう</rt></ruby> is the city.\n\n' +
    '<table><tr><th>Branch</th><th>Result</th></tr><tr><td>stable</td><td>Ready</td></tr></table>'),
  one('inert', 'Untrusted markup and a fenced page',
    '<script>document.title="unexpected"</script>\n\n<iframe title="embedded"></iframe>\n\n' +
    '<kbd class="big">key</kbd>\n\n' + fence('html', '<button>Plain source</button>')),
  one('bidi', 'Mixed scripts, code direction and punctuation',
    'Read the result.\n\nافتح `src/app.ts:42` ثم أعد المحاولة.\n\n- בדיקת קובץ `main.rs`\n- עוד בדיקה\n\n**已返回总部工作。**下一步。 🌿'),
  one('notes', 'Duplicate headings and cross-block references',
    '## Result\n\nSee [the second result](#result-1) and [the table][out]. First note.[^a]\n\n' +
    '## Result\n\nRepeated note.[^a] Another.[^b]\n\n[out]: #result\n\n[^a]: Original **measurement**.\n[^b]: After the retry.'),
  one('paths', 'File destinations and ambiguous basenames',
    'Inspect [app.ts](/demo/client/app.ts:17) and [app.ts](/demo/server/app.ts#L38-L41).\n\n' +
    'Then check `src/lib/parser.ts` and [the overview](./docs/overview.md).'),
  one('code', 'Fence titles, syntax and unknown languages',
    fence('ts title="status.ts"', 'type Status = "active" | "waiting";\nconst done = (open: number) => open === 0;') +
    '\n\n' + fence('unregistered', 'a < b && b > c') + '\n\n' + fence('sh', 'printf "Ready\\n"')),
  one('document', 'Markdown inside a fence',
    'Here is the document.\n\n' + fence('markdown', '---\ntitle: Report\n---\n# Results\n\n**Two** passed.')),
  one('insight', 'An assistant insight',
    '★ Insight ─────────────────\nThe two requests share a thread.\nOnly one is still pending.\n──────────────────────────\n\nNext step.'),
  one('math-default', 'Math with default settings', formula),
  { id: 'math', title: 'Math enabled and split across tokens', math: true,
    steps: [formula.split('$$')[0] + '$$', '\n\\sum_{i=1}^{n} i = ', '\\frac{n(n+1)}{2}\n$$'] },
  { ...one('math-edge', 'Invalid TeX and a math fence',
    'Leave `$x$` alone. Unknown command $\\nonesuch{y}$.\n\n' + fence('math', 'a^2 + b^2 = c^2')), math: true },
  { id: 'diagram', title: 'Mermaid before and after the closing fence',
    steps: ['```mermaid\nflowchart LR\n  A[Draft] -->', ' B{Ready?}\n  B -->|Yes| C[Send]\n  B -->|No| A', '\n```'] },
  one('broken-diagram', 'Malformed diagram with recoverable source', fence('mermaid', 'flowchart LR\n  A[Draft] --> B[')),
  { id: 'stream', title: 'A link and a code fence split across tokens',
    steps: ['**First** paragraph.\n\nSee [the', ' result](#result).\n\n``', '`ts\nconst total =', ' 2;\n```\n\n## Result\n\nDone.'] },
  { id: 'late', title: 'Late reference and table completion',
    steps: ['See [result][here].\n\n| A | B |', '\n|---|---|\n| 1 |', ' 2 |\n\n[here]: #result\n\n## Result'] },
  { id: 'unfinished', title: 'A stopped message with open markup',
    steps: ['Intro.\n\n<details>\n<summary>Evidence</summary>\n\n', 'Keep this visible.\n\n```js\nconst x = 1;'] },
];

export const layouts = [
  { name: 'wide', width: 720, dark: true },
  { name: 'narrow', width: 340, dark: false },
];
