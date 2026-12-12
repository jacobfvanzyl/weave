import { useCallback, useEffect, useRef, useState } from 'react';
import { useCommand } from '@/app/commands';
import { FindBar } from '@/components/find-bar';
import { cn } from '@/lib/utils';
import type { TerminalResult } from './find';
import type { TerminalView } from './view';

/** A rail's menu targets its own Block, even if another Block still has the keyboard. */
const byBlock = new Map<string, () => void>();
export const askTerminalFind = (blockId: string) => byBlock.get(blockId)?.();

export function useTerminalFind(blockId: string, view: TerminalView | undefined, focused: boolean) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState<string>();
  const [result, setResult] = useState<TerminalResult>();
  const position = useRef<number>(Infinity);
  const open = useCallback(() => {
    if (!input.current) return setQuery('');
    input.current.focus({ preventScroll: true });
    input.current.select();
  }, []);
  // Find is the same command in a thread or a terminal, owned by the focused Block.
  useCommand('thread.find', open, focused && !!view);
  useEffect(() => {
    byBlock.set(blockId, open);
    return () => { byBlock.delete(blockId); };
  }, [blockId, open]);

  const needle = query?.trim();
  const search = useCallback((at: number, reveal: boolean) => {
    if (!view || !needle) return;
    const next = view.find(needle, at, reveal);
    position.current = next.count ? next.position : Infinity;
    setResult(next);
  }, [view, needle]);
  useEffect(() => {
    setResult(undefined);
    if (!view || !needle) return;
    // Large histories only need a scan once typing pauses. Coalesce a burst of output into one
    // refresh, without starving a continuous stream or seizing the viewport.
    const initial = setTimeout(() => search(Infinity, true), 80);
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const stop = view.onScreenChange(() => {
      refresh ??= setTimeout(() => {
        refresh = undefined;
        search(position.current, false);
      }, 400);
    });
    return () => {
      clearTimeout(initial);
      clearTimeout(refresh);
      stop();
      view.find('');
    };
  }, [view, needle, search]);

  if (query === undefined) return null;
  return (
    <FindBar
      input={input}
      label="Find in terminal"
      placeholder="Find in terminal"
      description="Search the current screen and its available scrollback, starting at the newest match."
      className={cn('absolute inset-x-2 z-10 ml-auto max-w-sm', result?.barBelow ? 'bottom-2' : 'top-2')}
      query={query}
      onQueryChange={setQuery}
      count={result?.count ?? 0}
      position={result?.position ?? -1}
      pending={!result}
      step={(direction) => {
        if (result?.count) search((result.position + direction + result.count) % result.count, true);
      }}
      close={() => { setQuery(undefined); view?.focus(); }}
    />
  );
}
