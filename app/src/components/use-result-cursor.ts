import { useEffect, useId, useState, type KeyboardEvent, type PointerEvent } from 'react';

/** Navigation shared by the workspace picker and thread outline. Results can reorder
 * live. Return must still open the row the person chose, or do nothing if it disappeared. */
export function useResultCursor<T extends { id: string }>(results: readonly T[], choose: (item: T) => void, initial?: string) {
  const [picked, setPicked] = useState<string>();
  const target = picked ?? initial;
  const listId = useId();
  const index = target === undefined ? 0 : results.findIndex(({ id }) => id === target);
  const active = results[index];
  const optionId = (at: number) => `${listId}-${at}`;
  useEffect(() => {
    if (active) document.getElementById(optionId(index))?.scrollIntoView?.({ block: 'nearest' });
  }, [index, active?.id, listId]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!results.length) return;
      const by = event.key === 'ArrowDown' ? 1 : -1;
      const from = index < 0 && by < 0 ? 0 : index;
      setPicked(results[(from + by + results.length) % results.length]?.id);
    } else if (event.key === 'Enter' && active) {
      event.preventDefault();
      choose(active);
    }
  };
  return {
    active,
    select: setPicked,
    listId,
    reset: () => setPicked(undefined),
    input: {
      role: 'combobox',
      'aria-expanded': results.length > 0,
      'aria-controls': listId,
      'aria-autocomplete': 'list' as const,
      'aria-activedescendant': active ? optionId(index) : undefined,
      onKeyDown,
    },
    option: (item: T, at: number) => ({
      role: 'option',
      id: optionId(at),
      'aria-selected': at === index,
      onPointerMove(event: PointerEvent) {
        if (event.pointerType === 'mouse') setPicked(item.id);
      },
      onClick: () => choose(item),
    }),
  };
}
