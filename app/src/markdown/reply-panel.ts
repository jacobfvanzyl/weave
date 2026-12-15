// Only these two React controls can be revealed by a saved passage. Never activate
// a link or run a selector supplied by a reply or a stored draft.
const reveal = new WeakMap<HTMLElement, () => void>();

export function replyPanel(open: () => void) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    reveal.set(node, open);
    return () => { reveal.delete(node); };
  };
}

export function openPanel(panel: HTMLElement) {
  if (panel instanceof HTMLDetailsElement) panel.open = true;
  if (!panel.hidden) return true;
  reveal.get(panel)?.();
  return false; // React needs a render before its children are visible.
}

const panel = 'details, [data-reply-panel]';

export function panelsIn(parent: HTMLElement) {
  const owner = parent.closest(panel);
  return [...parent.querySelectorAll<HTMLElement>(panel)].filter((child) => child.parentElement?.closest(panel) === owner);
}

/** Nested Markdown previews mount their own responses. Number only the top-level
 * parts, then follow the panels containing the selection, from outside in. */
export function primaryResponses(bubble: HTMLElement) {
  return [...bubble.querySelectorAll<HTMLElement>('[data-slot="message-response"]')]
    .filter((part) => !part.closest('[data-reply-panel]'));
}

export function panelPath(part: HTMLElement, range: Range) {
  const node = range.commonAncestorContainer;
  const origin = node instanceof Element ? node : node.parentElement;
  const path: HTMLElement[] = [];
  for (let item = origin?.closest<HTMLElement>(panel); item && part.contains(item);
    item = item.parentElement?.closest<HTMLElement>(panel)) path.unshift(item);
  return { root: path.at(-1) ?? part, indices: path.map((item, index) => panelsIn(path[index - 1] ?? part).indexOf(item)) };
}
