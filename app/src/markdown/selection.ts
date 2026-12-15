/** Only text in the reply belongs to a selection. The second rendering of a formula,
 * application controls, hidden diagrams and the footnote return button are chrome. */
export const skippedText = 'svg, [data-reply-action], [hidden], [aria-hidden="true"], .sr-only, [data-footnote-backref], details:not([open]) > :not(summary)';

function codeSpan(text: string, block: boolean) {
  const length = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length + 1), block ? 3 : 1);
  const fence = '`'.repeat(length);
  if (block) return fence + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
  const pad = /^`|`$|^ .* $/.test(text) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

const lines = (body: string, prefix: string) => body.split('\n').map((line) => line ? prefix + line : prefix.trimEnd()).join('\n');

/** A DOM Range can start halfway through emphasis or end inside a highlighted token. Keep
 * its surrounding formatting without copying the rest of the node or touching React's DOM. */
export function selectionMarkdown(part: HTMLElement, range: Range): string {
  if (!part.dataset.fragmentScope) return range.toString(); // The person's literal prompt.
  const common = range.commonAncestorContainer;
  const cell = (common instanceof Element ? common : common.parentElement)?.closest('td,th');
  const references = new Set<string>();
  const definitions = new Set<string>();
  function selected(node: Node): string {
    if (!range.intersectsNode(node)) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : undefined;
      return (node.textContent ?? '').slice(start, end);
    }
    if (!(node instanceof HTMLElement) || node.matches(skippedText)) return '';
    if (node.matches('br')) return '  \n';
    if (node.matches('.katex')) return '$' + node.querySelector('annotation')?.textContent + '$';
    if (node.matches('hr')) return '---';
    if (node.matches('tr')) {
      return '| ' + [...node.children].map((cell) => selected(cell).replaceAll('|', '\\|')).join(' | ') + ' |';
    }
    const blocks = node.matches('.reply-body, [data-reply-block], blockquote, [data-footnotes]');
    const rows = node.matches('ol,ul,table,thead,tbody');
    const children = blocks || rows ? node.children : node.childNodes;
    const body = [...children].map(selected).filter(Boolean).join(blocks ? '\n\n' : rows ? '\n' : '');
    if (!body) return '';
    if (node.matches('[data-footnote-ref]') && node.dataset.fragment) {
      references.add(node.dataset.fragment);
      return '[^' + node.dataset.fragment.replace(/^user-content-fn-/, '') + ']';
    }
    if (node.matches('[data-destination], [data-fragment]')) {
      const url = node.dataset.destination ?? '#' + node.dataset.fragment;
      return '[' + body + '](' + (/[\s()]/.test(url) ? '<' + url + '>' : url) + ')';
    }
    switch (node.localName) {
      case 'strong': return '**' + body + '**';
      case 'em': return '*' + body + '*';
      case 'del': return '~~' + body + '~~';
      case 'code': return node.closest('pre') ? body : codeSpan(body, false);
      case 'pre': return codeSpan(body, true);
      case 'blockquote': return lines(body, '> ');
      case 'ul': case 'ol': return node.parentElement?.matches('li') ? '\n' + body : body;
      case 'li': {
        if (node.dataset.noteId) {
          definitions.add(node.dataset.noteId);
          return '[^' + node.dataset.noteId.replace(/^user-content-fn-/, '') + ']: ' + body.trim().replaceAll('\n', '\n    ');
        }
        const list = node.parentElement!;
        const marker = list instanceof HTMLOListElement
          ? (list.start || 1) + [...list.children].indexOf(node) + '. ' : '- ';
        const box = node.querySelector<HTMLInputElement>(':scope > input[type=checkbox]');
        const label = box ? (box.checked ? '[x] ' : '[ ] ') : '';
        return marker + label + body.trimStart().replaceAll('\n', '\n' + ' '.repeat(marker.length));
      }
      case 'thead': return body + '\n| ' + [...node.querySelectorAll('th')].map(() => '---').join(' | ') + ' |';
      default: return /^h[1-6]$/.test(node.localName) ? '#'.repeat(Number(node.localName[1])) + ' ' + body : body;
    }
  }
  const result = [selected(cell ?? part)];
  if (!references.size) return result[0];
  // Keep only referenced notes in this reply, once each. A definition can cite another
  // definition. Use a separate Range so the browser's selection stays untouched.
  const notes = new Map([...part.querySelectorAll<HTMLElement>('li[data-note-id]')]
    .filter((item) => item.closest('[data-slot="message-response"]') === part)
    .map((item) => [item.dataset.noteId, item]));
  range = document.createRange();
  for (const id of references) {
    const note = notes.get(id);
    if (!note || definitions.has(id)) continue;
    range.selectNodeContents(note);
    result.push(selected(note));
  }
  return result.filter(Boolean).join('\n\n');
}
