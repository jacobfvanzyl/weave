import { useMemo, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { TextWrapIcon } from '@hugeicons/core-free-icons';
import { MessageResponse } from '@/components/ai-elements/message';
import { Button } from '@/components/ui/button';
import { useCopy } from '@/markdown/copy';
import { OpenFile } from './file-target';
import { SourceView } from './source-view';

/** Parse only a bounded, consistently quoted table. Leave ambiguous input in source. */
function tableRows(text: string, separator: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let ended = false;
  let cells = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') { quoted = false; ended = true; }
      else if (c === undefined) return;
      else cell += c;
    } else if (c === separator || c === '\n' || c === '\r' || c === undefined) {
      if (c === undefined && !row.length && !cell && !ended) break;
      if (++cells > 5000 || row.length >= 100) return;
      row.push(cell);
      cell = '';
      ended = false;
      if (c !== separator) {
        if (rows.length && row.length !== rows[0].length) return;
        rows.push(row);
        row = [];
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
    } else if (ended) return;
    else if (c === '"') {
      if (cell.length) return;
      quoted = true;
    } else cell += c;
  }
  return rows.length ? rows : undefined;
}

export function DocumentView({ name, text, location, literal = false }: {
  name: string; text: string; location?: string; literal?: boolean;
}) {
  const [wrap, setWrap] = useState(true);
  const [mode, setMode] = useState<'literal' | 'source' | 'rendered'>(literal ? 'literal' : 'source');
  const { copy, result } = useCopy();
  const markdown = text.length <= 256_000 && /\.(md|markdown|mdown)$/i.test(name);
  const rows = useMemo(() => text.length <= 256_000 && /\.(csv|tsv)$/i.test(name)
    ? tableRows(text, /\.csv$/i.test(name) ? ',' : '\t') : undefined, [text, name]);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1 border-b px-3 py-1.5">
        {(literal || rows || markdown) && (
          <Button size="sm" variant={mode === 'source' ? 'secondary' : 'ghost'} aria-pressed={mode === 'source'}
            onClick={() => setMode('source')}>{mode === 'literal' ? 'Find and go to line' : 'Source'}</Button>
        )}
        {(markdown || rows) && (
          <Button size="sm" variant={mode === 'rendered' ? 'secondary' : 'ghost'} aria-pressed={mode === 'rendered'}
            onClick={() => setMode('rendered')}>{markdown ? 'Rendered' : 'Table'}</Button>
        )}
        <span className="ml-auto text-muted-foreground" role="status">{result?.label}</span>
        {mode === 'source' && (
          <Button variant="ghost" size="icon-sm" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap}
            className="aria-pressed:bg-accent pointer-coarse:size-8" onClick={() => setWrap(!wrap)}>
            <HugeiconsIcon icon={TextWrapIcon} strokeWidth={1.75} />
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => void copy(text, 'Copied')}>Copy source</Button>
      </div>
      {mode === 'literal' ? (
        <pre tabIndex={0} role="region" aria-label="File contents"
          className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain bg-muted p-3 font-mono text-xs/relaxed whitespace-pre-wrap wrap-anywhere select-text">{text}</pre>
      ) : mode === 'rendered' ? (
        <div role="region" aria-label="Rendered file" tabIndex={0} className="min-h-0 flex-1 overflow-auto overscroll-contain bg-background p-4 select-text">
          {/* A rendered attachment has no inherited authority to read neighboring files. */}
          {markdown && <OpenFile.Provider value={undefined}><MessageResponse>{text}</MessageResponse></OpenFile.Provider>}
          {rows && <table className="w-full border-collapse text-sm">
            <tbody>{rows.map((row, i) => <tr key={i} className="border-b first:font-medium even:bg-muted/40">
              {row.map((cell, j) => <td key={j} className="px-3 py-1.5 align-top whitespace-pre" dir="auto">{cell}</td>)}
            </tr>)}</tbody>
          </table>}
        </div>
      ) : <SourceView text={text} location={location} wrap={wrap} />}
    </div>
  );
}
