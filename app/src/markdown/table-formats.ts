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
