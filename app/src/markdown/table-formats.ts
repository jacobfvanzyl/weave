import stringWidth from 'string-width';

/** Read the semantic content, excluding app controls, duplicate KaTeX glyphs and hidden labels. */
function cellText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof Element) || node.matches('svg,[aria-hidden=true],[data-reply-action]')) return '';
  if (node.matches('br')) return '\n';
  if (node.matches('.katex')) return node.querySelector('annotation')?.textContent ?? '';
  return [...node.childNodes].map(cellText).join('');
}

function field(value: string, delimiter: string) {
  // A pasted cell should stay text even when an agent wrote a spreadsheet expression.
  if (delimiter === '\t' && /^\s*[=+@-]/.test(value) && !/^[+-]?\d+(?:\.\d+)?$/.test(value)) value = "'" + value;
  if (value.includes(delimiter) || /["\r\n]/.test(value)) return '"' + value.replaceAll('"', '""') + '"';
  return value;
}

export function separated(table: HTMLTableElement, delimiter: ',' | '\t') {
  return [...table.querySelectorAll('tr')].map((row) =>
    [...row.querySelectorAll('th,td')].map((cell) => field(cellText(cell), delimiter)).join(delimiter),
  ).join(delimiter === ',' ? '\r\n' : '\n');
}

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Chat clients consume either a fenced plain-text block or a rich, preformatted
// one. Pad by displayed columns and give each line of a multi-line cell its own row.
export function tableForChat(table: HTMLTableElement) {
  const widths: number[] = [];
  const align = [...table.querySelectorAll('th')].map((cell) => cell.style.textAlign);
  const rows = [...table.querySelectorAll('tr')].map((row) => {
    let height = 1;
    const cells = [...row.querySelectorAll('th,td')].map((cell, i) => {
      const lines = cellText(cell).replaceAll('\t', ' ').split(/\r?\n/);
      height = Math.max(height, lines.length);
      return lines.map((text) => {
        const width = stringWidth(text);
        // One unbroken URL must not add thousands of spaces to every other row.
        widths[i] = Math.max(widths[i] ?? 1, Math.min(80, width));
        return { text, width };
      });
    });
    return { cells, height };
  });
  const lines = rows.flatMap(({ cells, height }, row) => {
    const body = Array.from({ length: height }, (_, line) => widths.map((width, i) => {
      const value = cells[i]?.[line];
      const extra = Math.max(0, width - (value?.width ?? 0));
      const left = align[i] === 'right' ? extra : align[i] === 'center' ? Math.floor(extra / 2) : 0;
      return ' '.repeat(left) + (value?.text ?? '') + ' '.repeat(extra - left);
    }).join('  ').trimEnd());
    if (row === 0) body.push(widths.map((width) => '-'.repeat(width)).join('  '));
    return body;
  }).join('\n');
  const fence = '`'.repeat((lines.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), 3));
  return { text: [fence, lines, fence].join('\n'), html: '<pre>' + escape(lines) + '</pre>' };
}

// Copy a fresh, inert table. Never put application markup, link targets, inline styles or
// rendered math into another document. Preserve only semantic formatting and column alignment.
export function tableHtml(table: HTMLTableElement): string {
  function serialize(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return escape(node.textContent ?? '');
    if (!(node instanceof Element) || node.matches('svg,[aria-hidden=true],[data-reply-action]')) return '';
    if (node.matches('br')) return '<br>';
    if (node.matches('.katex')) return escape(cellText(node));
    const body = [...node.childNodes].map(serialize).join('');
    if (!node.matches('table,thead,tbody,tr,th,td,strong,em,del,code,sub,sup,kbd,mark,ins')) return body;
    const tag = node.localName;
    const align = node instanceof HTMLElement && node.matches('th,td') ? node.style.textAlign : '';
    const attribute = /^(left|right|center)$/.test(align) ? ' align="' + align + '"' : '';
    return '<' + tag + attribute + '>' + body + '</' + tag + '>';
  }
  return serialize(table);
}
