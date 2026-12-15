import { useId, useLayoutEffect, useRef, type MouseEvent } from 'react';

const response = '[data-slot="message-response"]';

function decoded(fragment: string) {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** Streamdown parses unrelated chunks separately. Number headings in their rendered order
 * across chunks, including inline formatting, but leave a nested document to its own index. */
export function useReplyFragments(markdown: string | undefined) {
  const scope = 'reply-' + useId() + '-';
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const view = root.current;
    if (!view || !markdown || !/[#=^-]/.test(markdown)) return;
    const used = new Set<string>();
    // GFM note labels and backlinks otherwise repeat globally in every reply.
    for (const note of view.querySelectorAll<HTMLElement>('[id="footnote-label"], [id^="user-content-fn"], [data-note-id]')) {
      if (note.closest(response) !== view) continue;
      const id = note.id.startsWith(scope) ? note.dataset.noteId! : note.id;
      used.add(id);
      if (note.id !== scope + id) {
        note.dataset.noteId = id;
        note.id = scope + id;
      }
    }
    for (const ref of view.querySelectorAll('[aria-describedby="footnote-label"]')) {
      if (ref.closest(response) === view) ref.setAttribute('aria-describedby', scope + 'footnote-label');
    }
    const next = new Map<string, number>();
    for (const title of view.querySelectorAll<HTMLElement>('[data-streamdown^="heading-"]:not([data-note-id])')) {
      if (title.closest(response) !== view) continue;
      const name = title.textContent.trim().toLowerCase().replace(/[^\p{Letter}\p{Mark}\p{Number}\s_-]/gu, '').replace(/\s/g, '-');
      let number = next.get(name) ?? 0;
      let slug = name;
      while (used.has(slug)) slug = name + '-' + ++number;
      next.set(name, number);
      used.add(slug);
      if (title.id !== scope + slug) title.id = scope + slug;
    }
    for (const link of view.querySelectorAll<HTMLAnchorElement>('a[data-fragment]')) {
      if (link.closest(response) !== view) continue;
      const fragment = decoded(link.dataset.fragment!);
      const href = '#' + scope + fragment;
      if (link.getAttribute('href') !== href) link.setAttribute('href', href);
    }
  }, [markdown, scope]);
  return { root, scope };
}

/** Never change the app route or jump to a matching fragment in another Thread. */
export function scrollToFragment(event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault();
  const link = event.currentTarget;
  const id = link.getAttribute('href')?.slice(1);
  const view = link.closest(response);
  const target = [...(view?.querySelectorAll<HTMLElement>('[id]') ?? [])]
    .find((element) => element.id === id && element.closest(response) === view);
  if (!target) return;
  for (let parent = target.parentElement; parent && parent !== view; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  if (!target.matches('a[href], button, [tabindex]')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
}
