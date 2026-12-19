import { useMemo } from 'react';

// Bound the cost of long patches by grouping consecutive runs in one span.
export function ProjectDiff({ patch, label }: { patch: string; label: string }) {
  const runs = useMemo(() => {
    const result: { style: string; lines: string[] }[] = [];
    for (const line of patch.split('\n')) {
      const style = line.startsWith('+')
        ? 'bg-emerald-500/15'
        : line.startsWith('-')
          ? 'bg-red-500/15'
          : line.startsWith('@@')
            ? 'text-muted-foreground'
            : '';
      const last = result.at(-1);
      if (last && last.style === style) last.lines.push(line);
      else result.push({ style, lines: [line] });
    }
    return result;
  }, [patch]);
  return (
    <pre
      aria-label={label}
      className='max-h-72 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere'
    >
      {runs.map(({ style, lines }, i) => (
        <span key={i} className={style}>
          {lines.join('\n') + (i === runs.length - 1 ? '' : '\n')}
        </span>
      ))}
    </pre>
  );
}
