import type { RefObject } from 'react';
import { useMessageScroller } from '@/components/ui/message-scroller';

/** Bring a prompt or request to the top, without inserting a blank tail near the end.
 * Focus the row itself on an explicit jump. Never focus an answer or open a keyboard. */
export function useMessageJump(viewport: RefObject<HTMLDivElement | null>) {
  const { scrollToMessage, scrollToEnd } = useMessageScroller();
  return (id?: string, focus = true) => {
    const view = viewport.current;
    if (!view) return;
    if (!id) {
      scrollToEnd({ behavior: 'auto' });
      if (focus) view.focus({ preventScroll: true });
      return;
    }
    const target = [...view.querySelectorAll<HTMLElement>('[data-message-id][tabindex="-1"]')]
      .find((item) => item.dataset.messageId === id);
    const rest = target?.parentElement && target.parentElement.getBoundingClientRect().bottom - target.getBoundingClientRect().top;
    const align = rest && rest >= view.clientHeight - 36 ? 'start' : 'nearest';
    scrollToMessage(id, { align, behavior: 'auto', scrollMargin: 16 });
    if (focus) target?.focus({ preventScroll: true });
  };
}
