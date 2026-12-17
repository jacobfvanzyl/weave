import { useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowDown02Icon, Copy01Icon, Search01Icon, Tick02Icon } from '@hugeicons/core-free-icons';
import { HugeiconsIcon } from '@hugeicons/react';
import { platform } from '@/app/platform';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useMessageScrollerVisibility } from '@/components/ui/message-scroller';
import { useResultCursor } from '@/components/use-result-cursor';
import type { EntryTimes, TranscriptMessage } from './acp-transcript';
import { messageText } from './message-text';
import { visualCaption, type TimelineRow } from './timeline';
import { useMessageJump } from './use-message-jump';

const time = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Exchanged messages and Visual conclusions on the main timeline. Never expand a work log or serialize
 * an attachment, hidden reasoning, tool output, or an unanswered form onto the clipboard. */
export function conversationMarkdown(rows: readonly TimelineRow[]) {
  return rows.flatMap((row) => {
    if (row.kind === 'visual') {
      const { title } = row.entry.revisions.at(-1)!;
      const text = visualCaption(row.entry);
      return [text ? `## ${title}\n\n${text}` : `## ${title}`];
    }
    if (row.kind !== 'message') return [];
    const text = messageText(row.entry);
    if (!text.trim()) return [];
    return [`## ${row.entry.role === 'user' ? 'You' : 'Assistant'}\n\n${text}`];
  }).join('\n\n');
}

function outline(rows: readonly TimelineRow[]) {
  return rows.flatMap((row) => {
    if (row.kind !== 'message' || row.entry.role !== 'user') return [];
    const entry: TranscriptMessage & EntryTimes = row.entry;
    const label = messageText(entry).replace(/\s+/g, ' ').trim() || 'Attachment';
    return [{ id: row.id, label, time: entry.startedAt && time.format(entry.startedAt), steer: entry.steer }];
  });
}

/** The prompt that introduced the topmost visible row, even when the reply fills the screen. */
function promptAt(rows: readonly TimelineRow[], first: string | undefined) {
  if (!first) return;
  let prompt: string | undefined;
  for (const row of rows) {
    if (row.kind === 'message' && row.entry.role === 'user') prompt = row.id;
    if (row.id === first) return prompt;
  }
}

/** Mounted only on demand. Opening the outline leaves the reading position and draft alone. */
export function ThreadOutline({ rows, viewport, close, beforeJump }: {
  rows: readonly TimelineRow[];
  viewport: RefObject<HTMLDivElement | null>;
  close(): void;
  beforeJump(): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const { visibleMessageIds } = useMessageScrollerVisibility();
  const initial = promptAt(rows, visibleMessageIds[0]);
  const [query, setQuery] = useState('');
  const [copy, setCopy] = useState<'copied' | 'failed' | 'empty'>();
  const prompts = useMemo(() => outline(rows), [rows]);
  const needle = query.trim().toLocaleLowerCase();
  const options = prompts.filter(({ label }) => label.toLocaleLowerCase().includes(needle));
  const jump = useMessageJump(viewport);
  const go = (id?: string) => {
    close();
    beforeJump();
    // Let the dialog release its focus trap and the scroller measure after Find closes.
    requestAnimationFrame(() => jump(id));
  };
  const cursor = useResultCursor(options, ({ id }) => go(id), needle ? undefined : initial);
  const copyMessages = async () => {
    const text = conversationMarkdown(rows);
    if (!text) return setCopy('empty');
    try {
      await platform().writeClipboard(text);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent initialFocus={softKeyboard() ? false : input}
        className='flex max-h-[min(35rem,calc(var(--app-height)-2rem))] w-[min(32rem,calc(100%-1.5rem))] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-lg'>
        <DialogHeader className='gap-3 border-b px-4 pt-4 pb-3'>
          <DialogTitle className='text-base'>Thread outline</DialogTitle>
          <DialogDescription className='sr-only'>Jump to a prompt or copy your messages and replies as Markdown.</DialogDescription>
          <div className='relative'>
            <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className='pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground' />
            <Input {...cursor.input} ref={input} aria-label='Search prompts' placeholder='Search prompts' value={query}
              autoComplete='off' className='h-9 rounded-lg pl-9 text-sm' onChange={(event) => { cursor.reset(); setQuery(event.target.value); }} />
          </div>
        </DialogHeader>
        <div role='listbox' id={cursor.listId} aria-label='Prompts' className='min-h-0 overflow-y-auto overscroll-contain p-1.5'>
          {options.map((item, index) => (
            <div key={item.id} {...cursor.option(item, index)} className='flex min-h-12 cursor-default items-start gap-2 rounded-lg py-2.5 pr-3 pl-2 text-sm aria-selected:bg-muted'>
              <span aria-hidden className='mt-1.5 flex w-3 shrink-0 justify-center'>
                {item.id === initial && <span className='size-1.5 rounded-full bg-primary' />}
              </span>
              <div className='min-w-0 flex-1'>
                <span className='line-clamp-2 wrap-anywhere' title={item.label}>{item.label}</span>
                <span className='mt-0.5 flex gap-2 text-xs text-muted-foreground'>
                  {item.id === initial && <span className='text-primary'>Reading</span>}
                  {item.steer && <span>Steered</span>}
                  {item.time}
                </span>
              </div>
            </div>
          ))}
          {!options.length && <p role='presentation' className='px-3 py-8 text-center text-sm text-muted-foreground'>
            {prompts.length ? 'No matching prompts.' : 'No prompts yet.'}
          </p>}
        </div>
        <div className='flex shrink-0 flex-wrap items-center justify-between gap-1 border-t px-2 py-2'>
          <Button variant='ghost' size='lg' className='gap-1.5 rounded-lg' onClick={() => void copyMessages()}
            title='Copy messages and replies as Markdown. Excludes files and work logs.'>
            <HugeiconsIcon icon={copy === 'copied' ? Tick02Icon : Copy01Icon} strokeWidth={1.8} />
            {copy === 'copied' ? 'Copied' : 'Copy messages'}
          </Button>
          <Button variant='ghost' size='lg' className='gap-1.5 rounded-lg' onClick={() => go()}>
            <HugeiconsIcon icon={ArrowDown02Icon} strokeWidth={1.8} />Latest
          </Button>
          {copy && <p role='status' className='w-full px-2 py-1 text-xs text-muted-foreground'>
            {copy === 'copied' ? 'Copied as Markdown without files or work logs.' : copy === 'empty' ? 'No message text to copy.' : 'Couldn’t copy. Check clipboard access and try again.'}
          </p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
