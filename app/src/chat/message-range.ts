import { skippedText } from '@/markdown/selection';

export function responseParts(message: HTMLElement) {
  return [...message.querySelectorAll('[data-slot="bubble"] [data-slot="message-response"], [data-visual-text]')];
}

/** Stable text across token spans, including clickable labels but never their controls. */
export function renderedText(part: Element) {
  const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
  const pieces: { node: Node; start: number; end: number }[] = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent || node.parentElement?.closest(skippedText)) continue;
    const start = text.length;
    text += node.textContent;
    pieces.push({ node, start, end: text.length });
  }
  return { text, pieces };
}

export function rangeAt(pieces: ReturnType<typeof renderedText>['pieces'], start: number, end: number) {
  const from = pieces.find((piece) => piece.end > start);
  const to = pieces.find((piece) => piece.end >= end);
  if (!from || !to) return;
  const range = document.createRange();
  range.setStart(from.node, start - from.start);
  range.setEnd(to.node, end - to.start);
  return range;
}

/** The highlight registry is document-wide. Each pane removes only its own range. */
export function paint(range: Range, key: 'weave-find' | 'weave-citation') {
  const highlight = CSS.highlights.get(key) ?? new Highlight();
  highlight.add(range);
  CSS.highlights.set(key, highlight);
  return () => {
    highlight.delete(range);
    if (!highlight.size) CSS.highlights.delete(key);
  };
}

export function revealRange(view: HTMLElement, message: HTMLElement, range?: Range) {
  const inner = range?.startContainer.parentElement?.closest<HTMLElement>('[data-streamdown="code-block-body"], [data-streamdown="table-wrapper"], [data-reply-panel]');
  if (range && inner) {
    const rect = range.getBoundingClientRect();
    const box = inner.getBoundingClientRect();
    if (rect.left < box.left || rect.right > box.right) inner.scrollLeft += rect.left - box.left - 16;
    if (rect.top < box.top || rect.bottom > box.bottom) inner.scrollTop += rect.top - box.top - box.height / 2;
  }
  const bounds = range?.getBoundingClientRect() ?? message.getBoundingClientRect();
  const frame = view.getBoundingClientRect();
  if (bounds.top < frame.top || bounds.bottom > frame.bottom) {
    view.scrollTop += bounds.top - frame.top - Math.max(0, (frame.height - bounds.height) / 2);
  }
}
