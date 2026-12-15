// Shared by both rendering surfaces. Inspect structure and affordances, never compare pixel hashes.
// This function is also serialized by Playwright. Keep it closed over no application state.
export function inspectReply(root) {
  const all = (selector) => Array.from(root.querySelectorAll(selector));
  const label = (element) => element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent.trim();
  const text = (root.innerText || '').trim();
  // A fresh mount gets its own document-unique namespace. Compare local targets on replay.
  const local = (el, value) => {
    const scope = el.closest('[data-fragment-scope]')?.getAttribute('data-fragment-scope');
    return scope && value.startsWith(scope) ? value.slice(scope.length) : value;
  };
  const headings = all('h1,h2,h3,h4,h5,h6,[role="heading"]').map((el) =>
    [el.getAttribute('aria-level') || el.tagName, el.textContent, local(el, el.id)]);
  const controls = all('button,summary,[role="button"]').map(label).filter(Boolean);
  /** @type {Record<string, number>} */
  const counts = {};
  for (const selector of ['strong', 'em', 'del', 'hr', 'blockquote', 'ul', 'ol', 'li', 'input[type="checkbox"]',
    'input:checked', 'table', 'td', 'td br', 'kbd', 'details', 'mark', 'ruby', '[dir="rtl"]', 'code[dir="ltr"]',
    'a[href]', 'a[href^="#"]', 'pre', 'img', 'svg[viewBox]', '.katex', '[data-markdown-math]', 'script', 'iframe']) {
    const n = all(selector).length;
    if (n) counts[selector] = n;
  }
  const ids = new Set(all('[id]').map((el) => el.id.replace(/^(user-content-)+/, '')));
  // Strong text can be a styled span. Check the actual weight on the known words too.
  const words = ['first pass', 'only unresolved requests', '已返回总部工作。'];
  const paintedBold = words.filter((word) => all('strong,b,span').some((span) =>
    span.textContent.trim() === word && Number(getComputedStyle(span).fontWeight) >= 600));
  const paragraph = root.querySelector('p');
  const style = getComputedStyle(paragraph || root);
  return {
    text, headings, controls, counts, paintedBold,
    listStarts: all('ol').map((list) => list.start),
    alignments: all('td').slice(0, 3).map((cell) => getComputedStyle(cell).textAlign),
    links: all('a[href]').map((a) => {
      const href = a.getAttribute('href');
      return [a.textContent, href.startsWith('#') ? '#' + local(a, href.slice(1)) : href];
    }),
    missingFragments: all('a[href^="#"]').map((a) => a.getAttribute('href').slice(1))
      .filter((id) => id && !ids.has(id.replace(/^(user-content-)+/, ''))),
    font: [style.fontFamily.split(',')[0], style.fontSize, style.lineHeight],
    height: Math.ceil(root.getBoundingClientRect().height),
    overflow: Math.max(0, root.scrollWidth - root.clientWidth),
  };
}

export function equalReplay(final, cold) {
  const stable = (result) => ({
    headings: result.headings, links: result.links, controls: result.controls, paintedBold: result.paintedBold,
    text: result.text.replace(/\s+/g, ' '), tables: result.counts.table,
  });
  return JSON.stringify(stable(final)) === JSON.stringify(stable(cold));
}

// These invariants are independent of the richer behavior tracked in the ledger.
// A clean run means these survived. It never promotes a feature to parity.
export function checkReply(id, { stages, final, replay }) {
  const failures = [];
  const check = (ok, rule) => { if (!ok) failures.push(rule); };
  check(replay, 'replay disagrees');
  for (const state of [...stages, final]) {
    check(!state.counts.script && !state.counts.iframe, 'executable markup in prose');
    check(state.overflow <= 1, 'reply overflows by ' + state.overflow + 'px');
  }
  const { text, headings, counts, controls } = final;
  check(text, 'empty reply');
  switch (id) {
    case 'prose':
      check(headings.length === 3 && counts.hr && counts.blockquote && counts.em && counts.del, 'heading, rule, quote or emphasis');
      check(final.paintedBold.length === 2 && /soft break.*hard *\nbreak/.test(text), 'bold weight or line breaks');
      break;
    case 'prompt': check(text.includes('Review this.') && text.includes('Keep this line.') && text.includes('Enter'), 'prompt text'); break;
    case 'lists': check(final.listStarts[0] === 3 && counts['input[type="checkbox"]'] === 3 && counts['input:checked'] === 1, 'numbering or task states'); break;
    case 'gutter': check(final.listStarts[0] === 999 && counts.pre && text.includes('Confirm the outcome'), 'numbering or quoted code'); break;
    case 'tables':
      check(counts.td === 12 && counts['td br'] === 1 && text.includes('a | b'), 'table structure');
      check(final.alignments.join() === 'left,center,right', 'alignment');
      break;
    case 'wide': check(counts.table && text.includes('4f3ab280') && text.includes('updates'), 'wide content'); break;
    case 'alerts': check(text.includes('The draft stays local.') && text.includes('[!TIP]'), 'lost alert or plain quote'); break;
    case 'details': check(counts.kbd === 2 && text.includes('conclusion stays visible'), 'inline tags or following text'); break;
    case 'raw': check(text.includes('city') && text.includes('Ready'), 'lost HTML text'); break;
    case 'inert': check(text.includes('Plain source'), 'lost HTML fence'); break;
    case 'bidi': check(text.includes('افتح') && /app\.ts(?::42| · L42)/.test(text) && text.includes('下一步'), 'mixed scripts or file line'); break;
    case 'notes': check(text.includes('measurement') && text.includes('After the retry'), 'footnotes'); break;
    case 'paths': check(text.includes('app.ts') && text.includes('overview'), 'link labels'); break;
    case 'code': check(text.includes('unregistered') && controls.some((x) => /copy code/i.test(x)), 'code affordances'); break;
    case 'document': check(text.includes('Results') && text.includes('passed'), 'document fence'); break;
    case 'insight': check(text.includes('two requests') && text.includes('Next step'), 'lost insight'); break;
    case 'math': check(counts['.katex'] || counts['[data-markdown-math]'], 'no math'); // fall through
    case 'math-default': check(text.includes('$5') && text.includes('$10') && text.includes('$HOME'), 'consumed money or shell variable'); break;
    case 'math-edge': check(text.includes('$x$'), 'typeset code'); break;
    case 'diagram': check(controls.some((x) => /expand diagram|fullscreen/i.test(x)), 'no diagram controls'); break;
    case 'broken-diagram': check(text.includes('flowchart LR'), 'missing Mermaid source'); break;
    case 'stream': check(text.includes('total') && text.includes('Done.'), 'lost streaming suffix'); break;
    case 'late': check(counts.td === 2 && counts['a[href]'], 'late definition or table'); break;
    case 'unfinished': check(text.includes('Intro.'), 'lost prefix'); break;
    default: throw new Error('Missing invariant for ' + id);
  }
  return failures;
}
