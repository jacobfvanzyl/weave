import { lineLabel, rangeLabel, type Lines } from './annotation';

/** Keep the side and line numbers visible. Long paths shorten from the directory end. */
export function RangeLocation({ range }: { range: Lines & { path: string } }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1 font-mono text-foreground" dir="ltr" title={rangeLabel(range)}>
      <span className="truncate" dir="rtl"><bdi dir="ltr">{range.path}</bdi></span>
      <span aria-hidden>·</span>
      <span className="shrink-0 whitespace-nowrap">{lineLabel(range)}</span>
    </span>
  );
}
