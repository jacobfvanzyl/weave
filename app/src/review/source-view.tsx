import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ArrowUp01Icon, Search01Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FIND_LIMIT, findPattern } from '@/lib/find';
import { cn } from '@/lib/utils';
import { FileAnnotation } from './annotation';
import { containsLine, useLineSelection } from './line-selection';

const PAGE = 600;
const MATCH_LIMIT = 5000;
type Match = { line: number; start: number; end: number };

function matches(lines: string[], query: string) {
  const hits: Match[] = [];
  if (!query) return hits;
  const pattern = findPattern(query);
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(pattern)) {
      hits.push({ line: index + 1, start: match.index, end: match.index + match[0].length });
      if (hits.length === MATCH_LIMIT) return hits;
    }
  }
  return hits;
}

/** Source coordinates are one-based. A missing location never silently selects a different line. */
export function SourceView({ text, location = '', wrap = true }: { text: string; location?: string; wrap?: boolean }) {
  const lines = useMemo(() => text.split(/\r\n?|\n/), [text]);
  const annotation = useContext(FileAnnotation);
  const selection = useLineSelection(annotation?.origin, { path: annotation?.origin.path ?? '', newText: text }, annotation?.add);
  const [, from, col, to] = /^:(\d+)(?::(\d+)|–(\d+))?$/.exec(location) ?? [];
  const first = Number(from || 1);
  const last = Number(to || first);
  const column = Number(col || 1);
  const valid = first <= last && first >= 1 && last <= lines.length && column <= lines[first - 1].length + 1;
  const [target, setTarget] = useState<number>();
  const [page, setPage] = useState<number>();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const hits = useMemo(() => matches(lines, query), [lines, query]);
  const active = hits[index];
  const line = active?.line ?? target ?? (valid ? first : 1);
  const start = page ?? Math.min(Math.max(1, lines.length - PAGE + 1), Math.max(1, line - PAGE / 2));
  const input = useRef<HTMLInputElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const goto = useRef<HTMLInputElement>(null);
  const step = (by: number) => {
    if (!hits.length) return;
    setIndex((index + by + hits.length) % hits.length);
    setPage(undefined);
  };
  useLayoutEffect(() => {
    const row = region.current?.querySelector<HTMLElement>('[data-line="' + line + '"]');
    (row?.querySelector('mark') ?? row)?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    if (page !== undefined && region.current) region.current.scrollTop = 0;
  }, [active, line, page, wrap]);
  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={(event) => {
      if ((event.metaKey || event.ctrlKey) && ['f', 'g'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        event.stopPropagation();
        const field = event.key.toLowerCase() === 'f' ? input : goto;
        field.current?.focus();
        field.current?.select();
      }
    }}>
      <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2">
        <div className="flex min-w-36 flex-1 items-center gap-1 rounded-lg border bg-background px-1">
          <HugeiconsIcon className="ml-1 size-3.5 shrink-0 text-muted-foreground" icon={Search01Icon} />
          <Input ref={input} type="search" aria-label="Find in file" placeholder="Find in file" spellCheck={false}
            maxLength={FIND_LIMIT} autoCapitalize="off" autoComplete="off" value={query}
            className="h-8 min-w-0 flex-1 border-0 bg-transparent px-1 shadow-none dark:bg-transparent"
            onChange={(event) => { setQuery(event.target.value); setIndex(0); setPage(undefined); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }
            }} />
          <span role="status" className="shrink-0 text-muted-foreground tabular-nums">
            {query && (hits.length ? (index + 1) + ' of ' + hits.length + (hits.length === MATCH_LIMIT ? '+' : '') : 'No matches')}
          </span>
          {([-1, 1] as const).map((by) => (
            <Button key={by} size="icon-sm" variant="ghost" className="pointer-coarse:size-9"
              aria-label={by < 0 ? 'Previous match' : 'Next match'} disabled={!hits.length} onClick={() => step(by)}>
              <HugeiconsIcon icon={by < 0 ? ArrowUp01Icon : ArrowDown01Icon} strokeWidth={2} />
            </Button>
          ))}
        </div>
        <form className="flex shrink-0 items-center gap-1" onSubmit={(event) => {
          event.preventDefault();
          setTarget(Number(goto.current?.value)); setPage(undefined); setQuery(''); setIndex(0);
          region.current?.focus();
        }}>
          <Input ref={goto} className="h-8 w-20 font-mono text-xs" type="number" inputMode="numeric" required
            min={1} max={lines.length} placeholder="Line" aria-label="Go to line" />
          <Button size="sm" type="submit" variant="ghost" className="pointer-coarse:h-9">Go</Button>
        </form>
      </div>
      {!valid && !target && <p className="px-3 pt-2" role="status">Location {location} is outside this file.</p>}
      <div ref={region} role="region" aria-label="File contents" tabIndex={0} dir="ltr"
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-background py-2 font-mono text-xs leading-5 select-text focus-visible:ring-1 focus-visible:ring-inset">
        <div className={wrap ? 'min-w-0' : 'w-max min-w-full'}>
          {lines.slice(start - 1, start - 1 + PAGE).map((value, i) => {
            const number = start + i;
            const selected = selection.range ? containsLine(selection.range, 'file', number)
              : active || target ? line === number : from && valid && first <= number && number <= last;
            const mark = active?.line === number ? active
              : col && valid && selected && !target ? { start: column - 1, end: column } : undefined;
            return (
              <div data-line={number} key={number} data-selected={selected ? '' : undefined}
                className={cn('flex pr-4', selected && 'bg-primary/10 ring-inset first:ring-0')}>
                <span className="sticky left-0 mr-3 shrink-0 border-r bg-muted"
                  style={{ width: (String(lines.length).length + 4) + 'ch' }}>{selection.number('file', number, 'block w-full pr-2')}</span>
                <span className={wrap ? 'min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere' : 'whitespace-pre'}>{mark ? <>{value.slice(0, mark.start)}<mark className="rounded-sm bg-primary text-primary-foreground">{value.slice(mark.start, mark.end) || ' '}</mark>{value.slice(mark.end)}</> : value || '\u200b'}</span>
              </div>
            );
          })}
        </div>
      </div>
      {selection.bar}
      {lines.length > PAGE && <div className="flex items-center justify-center gap-2 border-t py-1">
        <Button size="sm" variant="ghost" disabled={start <= 1} onClick={() => setPage(Math.max(1, start - PAGE))}>Previous</Button>
        <span>{start}–{Math.min(start + PAGE - 1, lines.length)} of {lines.length}</span>
        <Button size="sm" variant="ghost" disabled={start + PAGE > lines.length} onClick={() => setPage(start + PAGE)}>Next</Button>
      </div>}
    </div>
  );
}
