import { useLayoutEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AddCircleIcon, MoreHorizontalIcon } from '@hugeicons/core-free-icons';
import { newCell, NoteWriter, type Cell, type Loaded, type Notes, type Page } from '@/app/notes';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

function Entry({ cell, image, edit, split, move, duplicate, remove }: {
  cell: Cell; image?: string; edit(text: string): void; split(at: number): void;
  move(delta: number): void; duplicate(): void; remove(): void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    function fit() {
      if (!element) return;
      element.style.height = 'auto';
      element.style.height = element.scrollHeight + 'px';
    }
    fit();
    let width = element.clientWidth;
    const resize = new ResizeObserver(() => {
      if (width !== element.clientWidth) { width = element.clientWidth; fit(); }
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, [cell.text]);

  return (
    <div className='group flex items-start gap-1'>
      <div className='min-w-0 flex-1'>
        {image && <img alt={cell.text || 'Ink'} src={'data:image/png;base64,' + image} className='max-h-[70dvh] max-w-full rounded-lg bg-white object-contain p-2' />}
        <textarea ref={input} id={'note-' + cell.id} aria-label={cell.ink ? 'Ink caption' : 'Note text'} rows={1}
          className='block min-h-11 w-full resize-none overflow-hidden bg-transparent py-2 text-base leading-relaxed outline-none placeholder:text-muted-foreground/70'
          placeholder={cell.ink ? 'Add caption' : 'Start writing…'} value={cell.text}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)} onChange={(e) => edit(e.target.value)} />
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant='ghost' size='icon' aria-label='Cell actions' className='size-10 text-muted-foreground opacity-50 group-focus-within:opacity-100 group-hover:opacity-100' />}>
          <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={1.75} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' aria-label='Edit cell'>
          {!cell.ink && <DropdownMenuItem disabled={caret <= 0 || caret >= cell.text.length} onClick={() => split(caret)}>Split at cursor</DropdownMenuItem>}
          <DropdownMenuItem onClick={duplicate}>Duplicate</DropdownMenuItem>
          <DropdownMenuItem onClick={() => move(-1)}>Move up</DropdownMenuItem>
          <DropdownMenuItem onClick={() => move(1)}>Move down</DropdownMenuItem>
          <DropdownMenuItem variant='destructive' onClick={remove}>Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function NoteEditor({ initial, notes, close }: { initial: Loaded; notes: Notes; close(): void }) {
  const [writer] = useState(() => new NoteWriter(notes, initial.page.revision));
  const [page, setPage] = useState(initial.page);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'failed' | 'package'>('idle');
  const [busy, setBusy] = useState(false);
  const focus = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (focus.current) document.getElementById('note-' + focus.current)?.focus();
    focus.current = undefined;
  }, [page]);

  function change(next: Page) {
    setPage(next);
    setStatus('saving');
    void writer.edit(next).then(() => setStatus('saved'), () => setStatus('failed'));
  }

  async function finish(exportCopy: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      const revision = await writer.flush();
      if (revision) {
        try { await notes.finish(page.id, revision, exportCopy); }
        catch { setStatus('package'); return; }
      }
      if (!exportCopy) close();
      else setStatus('saved');
    } catch { setStatus('failed'); }
    finally { setBusy(false); }
  }

  function splice(at: number, count: number, ...entries: Cell[]) {
    const cells = page.cells.slice();
    cells.splice(at, count, ...entries);
    if (!cells.length) cells.push(newCell());
    focus.current = entries.at(-1)?.id;
    change({ ...page, cells });
  }

  function insert(i: number) {
    return (
      <button aria-label='Insert text cell' className='group flex h-8 w-full items-center justify-end gap-2 text-muted-foreground/50 hover:text-foreground focus-visible:text-foreground' onClick={() => splice(i, 0, newCell())}>
        <span className='h-px flex-1 bg-transparent group-hover:bg-border group-focus-visible:bg-border' />
        <HugeiconsIcon icon={AddCircleIcon} className='mr-3 size-4' strokeWidth={1.6} />
      </button>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) void finish(false); }}>
      <DialogContent showCloseButton={false} initialFocus={() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note text"]')}
        className='flex h-(--app-height) max-w-full flex-col gap-0 rounded-none bg-background p-0 pt-[env(safe-area-inset-top)] sm:h-[min(85dvh,var(--app-height))] sm:max-w-3xl sm:rounded-2xl'>
        <DialogTitle className='sr-only'>Note</DialogTitle>
        <div className='flex shrink-0 items-center gap-2 border-b px-3 py-2'>
          <Button size='lg' variant='ghost' className='h-11 text-sm' disabled={busy} onClick={() => finish(false)}>Done</Button>
          <span role='status' className='min-w-0 flex-1 text-center text-xs text-muted-foreground'>
            {status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved on this device' : 'Only on this device'}
          </span>
          <Button size='lg' variant='ghost' className='h-11 text-sm' disabled={busy || (!page.title.trim() && !page.cells.some((c) => c.ink || c.text.trim()))} onClick={() => finish(true)}>Export .cpr</Button>
        </div>
        {status === 'failed' && <p role='alert' className='p-3 text-center text-sm text-destructive'>Couldn’t save. Keep this note open and try Done again.</p>}
        {status === 'package' && <p role='alert' className='p-3 text-center text-sm'>Saved locally. Couldn’t create a .cpr file. <button onClick={close} className='underline'>Close</button></p>}
        <fieldset disabled={busy} className='min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-6 pb-24 sm:px-12'>
          <input aria-label='Note title' placeholder='Title' value={page.title} onChange={(e) => change({ ...page, title: e.target.value })}
            className='w-full bg-transparent text-2xl font-semibold tracking-tight outline-none placeholder:text-muted-foreground/60' />
          {page.cells.map((cell, i) => (
            <div key={cell.id}>
              {insert(i)}
              <Entry cell={cell} image={cell.ink && initial.images[cell.ink]}
                edit={(text) => change({ ...page, cells: page.cells.map((c) => c === cell ? { ...c, text } : c) })}
                split={(at) => splice(i, 1, { ...cell, text: cell.text.slice(0, at) }, newCell(cell.text.slice(at)))}
                duplicate={() => splice(i + 1, 0, { ...cell, id: crypto.randomUUID() })}
                move={(by) => {
                  const other = page.cells[i + by];
                  if (other) splice(Math.min(i, i + by), 2, ...(by > 0 ? [other, cell] : [cell, other]));
                }}
                remove={() => splice(i, 1)} />
            </div>
          ))}
          {insert(page.cells.length)}
        </fieldset>
      </DialogContent>
    </Dialog>
  );
}
