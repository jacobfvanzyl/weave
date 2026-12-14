// Two timelines at the view boundary. The first mirrors Weave's /narrate journal.
// The second leaves an ordinary text answer even when no document host exists.
export const narration = {
  prompt: '/narrate',
  first: "I'll read the parser and find where it loads its fixtures.",
  second: "It reads them from the old path. I'll point it at tests/fixtures and run the tests.",
  actions: ['Read src/parser.rs', 'Search fixtures/', 'Edit src/parser.rs', 'cargo test -p parser'],
  answer: 'Done: the parser reads its fixtures from tests/fixtures, and the tests pass.',
};

export const chart = {
  prompt: 'A took 12 minutes, B 18, C 15. Which was slowest? Show the comparison here.',
  answer: 'B was slowest at 18 minutes, 6 more than A. C took 15 minutes.',
  reference: { attachmentId: 'synthetic-times-html', title: 'Replay time in minutes', height: 90 },
  html: `<!doctype html><html><head><meta charset="utf-8"><style>
    h3{font-size:14px;margin:0 0 16px}p{display:grid;grid-template-columns:16px 1fr 50px;gap:12px;
    align-items:center;font:13px var(--font-mono);margin:12px 0}
    i{display:block;height:12px;background:var(--chart-2);border-radius:3px}
    p:nth-of-type(2) i{background:var(--chart-1)}
  </style></head><body><h3>Replay time in minutes</h3>
    <p>A <i style="width:60%"></i>12 min</p><p>B <i style="width:90%"></i>18 min</p>
    <p>C <i style="width:75%"></i>15 min</p></body></html>`,
};

export const scenes = [
  { id: 'turn', title: 'From running to folded work', stages: ['Running', 'Folded', 'Expanded', 'Reopened'] },
  { id: 'visual', title: 'A published comparison and its fallback', stages: ['Folded', 'Expanded'] },
];

export function checkScene(scene: string, stage: string, text: string) {
  const turn = scene === 'turn';
  const expected = turn ? narration : chart;
  if (!text.includes(expected.prompt)) throw Error('Lost prompt in ' + stage);
  if ((stage !== 'Running') !== text.includes(expected.answer)) throw Error('Unexpected answer in ' + stage);
  if (turn) {
    const open = stage === 'Expanded';
    if ((open || stage === 'Running') !== text.includes(narration.first)) throw Error('First commentary in ' + stage);
    if (open !== text.includes(narration.second)) throw Error('Second commentary in ' + stage);
    if (open && text.indexOf(narration.first) > text.indexOf(narration.second)) throw Error('Commentary order');
  }
}
