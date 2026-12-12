import { useLayoutEffect, useRef, useState } from 'react';

// Work rows are always two single lines. A page covers the full 34rem dialog, even
// without its header and footer. Keep an extra page on either side for a fast flick.
const height = 3.25;
const pageSize = 12;

/** Only the long, homogeneous search group is windowed. The group heading, commands,
 * and active descendant stay mounted so arrow wraparound and assistive technology
 * work across the entire list. Gaps take exactly the space of the omitted rows. */
export function usePaletteRows(total: number, matches: number, active: number, query: string, acting: boolean) {
  const ref = useRef<HTMLUListElement>(null);
  const top = useRef(0);
  const [page, setPage] = useState(0);
  const windowed = matches > pageSize * 5;

  useLayoutEffect(() => {
    setPage(0);
    top.current = 0;
    if (ref.current) ref.current.scrollTop = 0;
  }, [query]);

  useLayoutEffect(() => {
    const list = ref.current;
    if (!list || acting) return;
    // Returning from Actions remounts the list. Keep the selection at its old
    // position unless the underlying work moved while the panel was open.
    list.scrollTop = top.current;
    list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
    let pageHeight = 0;
    const read = () => {
      top.current = list.scrollTop;
      if (pageHeight > 0) setPage(Math.max(0, Math.floor(list.scrollTop / pageHeight)));
    };
    const resize = () => {
      pageHeight = parseFloat(getComputedStyle(document.documentElement).fontSize) * height * pageSize;
      read();
    };
    if (windowed) resize();
    list.addEventListener('scroll', read);
    const observer = windowed && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : undefined;
    observer?.observe(list);
    return () => {
      list.removeEventListener('scroll', read);
      observer?.disconnect();
    };
  }, [acting, windowed]);

  const indexes: number[] = [];
  if (!windowed) {
    for (let i = 0; i < total; i++) indexes.push(i);
  } else {
    const start = Math.max(1, (page - 1) * pageSize);
    const end = Math.min(matches - 1, (page + 2) * pageSize);
    indexes.push(0);
    if (active > 0 && active < matches - 1 && active < start) indexes.push(active);
    for (let i = start; i < end; i++) indexes.push(i);
    if (active >= end && active < matches - 1) indexes.push(active);
    for (let i = matches - 1; i < total; i++) indexes.push(i);
  }
  return {
    ref,
    indexes,
    optionStyle: (i: number) => windowed && i < matches ? { height: `${height}rem` } : undefined,
    gap: (i: number) => {
      const skipped = i > 0 ? indexes[i] - indexes[i - 1] - 1 : 0;
      return skipped > 0 ? { paddingTop: `${skipped * height}rem` } : undefined;
    },
  };
}
