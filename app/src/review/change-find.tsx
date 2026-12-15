import { useEffect, useMemo, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ArrowUp01Icon, Search01Icon } from '@hugeicons/core-free-icons';
import { changesOf, type ChangeLine } from '@/chat/changes';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Diff } from '@/chat/transcript-types';
import { FIND_LIMIT, findPattern } from '@/lib/find';

export type ChangeHit = { id: string; line: ChangeLine; start: number; end: number };
type Item = { id: string; diff: Diff };

function prepare(items: Item[]) {
  let remaining = 1_200_000;
  let partial = false;
  const files: { id: string; lines: ChangeLine[] }[] = [];
  for (const { id, diff } of items) {
    remaining -= (diff.oldText?.length ?? 0) + diff.newText.length;
    if (remaining < 0) { partial = true; break; }
    const changes = changesOf(diff);
    if (!changes) { partial = true; continue; }
    files.push({ id, lines: changes.lines });
  }
  return { files, partial };
}

function search({ files, partial }: ReturnType<typeof prepare>, query: string) {
  const hits: ChangeHit[] = [];
  if (!query) return { hits, partial };
  const pattern = findPattern(query);
  for (const { id, lines } of files) {
    for (const line of lines) {
      for (const match of line.text.matchAll(pattern)) {
        hits.push({ id, line, start: match.index, end: match.index + match[0].length });
        if (hits.length === 5000) return { hits, partial: true };
      }
    }
  }
  return { hits, partial };
}

export function useChangeFind(items: Item[], visit?: (path: string) => void) {
  const [text, setText] = useState('');
  const [current, setCurrent] = useState(0);
  const enabled = !!text;
  const prepared = useMemo(() => prepare(enabled ? items : []), [items, enabled]);
  const { hits, partial } = useMemo(() => search(prepared, text), [prepared, text]);
  const index = current < hits.length ? current : 0;
  const active = hits[index];
  useEffect(() => { if (active) visit?.(active.id); }, [active?.id, visit]);
  const step = (direction: number) => {
    if (!hits.length) return;
    const next = (index + direction + hits.length) % hits.length;
    setCurrent(next);
  };
  const clear = () => { setText(''); setCurrent(0); };
  const field = (
    <div className="flex h-9 min-w-0 flex-1 items-center gap-1 rounded-lg border border-input bg-input-background px-1">
      <HugeiconsIcon className="ml-1 size-3.5 shrink-0 text-muted-foreground" icon={Search01Icon} />
      <Input aria-label="Find in changes" type="search" placeholder="Find in changes" value={text} data-change-find=""
        className="h-8 min-w-0 flex-1 border-0 bg-transparent px-1 shadow-none dark:bg-transparent" spellCheck={false}
        maxLength={FIND_LIMIT} onChange={(event) => {
          setText(event.target.value); setCurrent(0);
        }} onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault(); step(event.shiftKey ? -1 : 1);
          }
          if (event.key === 'Escape' && text) { event.preventDefault(); event.stopPropagation(); clear(); }
        }} />
      {text && <span role="status" className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {hits.length ? (index + 1) + ' of ' + hits.length : 'No matches'}{partial && ' · partial'}
      </span>}
      {[-1, 1].map((by) => (
        <Button key={by} aria-label={by < 0 ? 'Previous match' : 'Next match'} variant="ghost" size="icon-sm" disabled={!hits.length}
          className="shrink-0 pointer-coarse:size-8" onClick={() => step(by)}>
          <HugeiconsIcon icon={by < 0 ? ArrowUp01Icon : ArrowDown01Icon} strokeWidth={2} />
        </Button>
      ))}
    </div>
  );
  return { active, field, clear };
}
