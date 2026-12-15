import { useRef, type ComponentProps } from 'react';
import type { ExtraProps } from 'streamdown';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { separated, tableHtml } from './table-formats';
import { useBlockSource } from './block-source';
import { CopyIcon, useCopy } from './copy';

export function ReplyTable({ node, className, ...props }: ComponentProps<'table'> & ExtraProps) {
  const source = useBlockSource(node);
  const table = useRef<HTMLTableElement>(null);
  const { copy, result } = useCopy();
  return (
    <div className="w-fit max-w-full" data-slot="reply-table">
      <div className="max-w-full overflow-x-auto" data-streamdown="table-wrapper">
        <table {...props} ref={table} data-streamdown="table"
          className={cn('border-separate border-spacing-0 [&_tbody_tr:first-child_td]:pt-1.5', className)} />
      </div>
      <div className="mt-0.5 flex items-center justify-end gap-2 text-xs text-muted-foreground select-none"
        data-reply-action="">
        <span aria-live="polite" className={cn(result && !result.ok && 'text-destructive')}>{result?.label}</span>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label="Copy table" title="Copy table"
            render={<Button type="button" size="icon" variant="ghost" className="pointer-coarse:size-10" />}>
            <CopyIcon result={result} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" aria-label="Copy table as" className="min-w-44 motion-reduce:animate-none pointer-coarse:*:min-h-10">
            <DropdownMenuItem disabled={!source} onClick={() => source && void copy(source, 'Copied Markdown')}>Copy as Markdown</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void copy(separated(table.current!, ','), 'Copied CSV')}>Copy as CSV</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void copy(tableHtml(table.current!), 'Copied HTML', 'html')}>Copy as HTML</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void copy(separated(table.current!, '\t'), 'Copied cells')}>Copy for spreadsheet</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
