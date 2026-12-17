import { useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowRight01Icon } from '@hugeicons/core-free-icons';
import type { ReportedEdit } from '@/chat/changes';
import { EditView, statusLabel } from '@/chat/edit-view';
import { PathLabel } from '@/components/path-label';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { GitReview, PathFilter, type Repository } from './git-review';
import { defaults, DiffDisplay, DisplayMenu } from './diff-display';
import { useChangeFind } from './change-find';
import { FileLayer } from './file-viewer';

export function ChangesSheet({ edits, repo, onClose, onReveal }: {
  edits: ReportedEdit[];
  repo?: Repository;
  onClose(): void;
  onReveal(edit: ReportedEdit): void;
}) {
  const [display, setDisplay] = useState(defaults);
  const [limit, setLimit] = useState(30);
  const [git, setGit] = useState(() => !!repo && !edits.length);
  const [filter, setFilter] = useState('');
  const matching = useMemo(() => filter ? edits.filter(({ diff }) => diff.path.toLowerCase().includes(filter.toLowerCase())) : edits, [edits, filter]);
  const files = new Set(edits.map(({ diff }) => diff.path)).size;
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const recent = useMemo(() => matching.slice(-limit).reverse(), [matching, limit]);
  const find = useChangeFind(recent);
  // A dismissal returns to the trigger. Adding a comment or revealing an edit moves focus elsewhere.
  const dismissed = useRef(false);
  return (
    <DiffDisplay.Provider value={display}>
      <Sheet open onOpenChange={(open) => { if (!open) { dismissed.current = true; onClose(); } }}>
        <FileLayer>
        <SheetContent finalFocus={() => dismissed.current}
          className={cn('w-full! gap-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]', git ? 'max-w-5xl!' : 'max-w-3xl!')}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
              event.preventDefault(); event.stopPropagation();
              const field = event.currentTarget.querySelector<HTMLInputElement>('[data-change-find]');
              field?.focus(); field?.select();
            }
          }}>
          <SheetHeader className='shrink-0 gap-1 border-b px-5 pt-4 pr-12 pb-4'>
            <div className='flex items-center gap-2'>
              <SheetTitle className='flex flex-wrap items-baseline gap-x-2 text-base'>
                Thread changes
                {!git && <span className='text-xs font-normal text-muted-foreground'>{edits.length} {edits.length === 1 ? 'edit' : 'edits'} · {files} {files === 1 ? 'file' : 'files'}</span>}
              </SheetTitle>
              <DisplayMenu set={setDisplay} />
            </div>
            <SheetDescription>{git
              ? 'Read-only comparison with the current Working Tree.'
              : 'Reported by the agent, newest first. Files may have changed since.'}</SheetDescription>
            {(repo || git) && <div className="mt-1 flex gap-1">
              <Button size="sm" variant={git ? 'ghost' : 'secondary'} aria-pressed={!git} onClick={() => setGit(false)}>Reported edits</Button>
              <Button size="sm" variant={git ? 'secondary' : 'ghost'} aria-pressed={git} onClick={() => setGit(true)}>{repo?.repo.startsWith('pando:') ? 'Working Tree' : 'Git'}</Button>
            </div>}
            {!git && edits.length > 0 && <div className="mt-2 grid min-w-0 gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
              <PathFilter value={filter} onChange={(text) => { setFilter(text); setLimit(30); }} />
              {find.field}
            </div>}
          </SheetHeader>
          {git ? repo ? <GitReview repo={repo} /> : <p className="p-5 text-sm" role="status">Reconnect to review changes.</p> : (
          <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 pt-3 pb-8 sm:px-5'>
            {recent.map((edit, index) => (
              <div key={edit.id} className='min-w-0'>
                {edit.prompt?.label && edit.prompt.id !== recent[index - 1]?.prompt?.id && (
                  <h3 className='mt-2 mb-3 line-clamp-2 text-sm font-medium' title={edit.prompt.label}>{edit.prompt.label}</h3>
                )}
                <Collapsible open={find.active?.id === edit.id || (opened[edit.id] ?? index < 2)} onOpenChange={(open) => {
                  if (!open && find.active?.id === edit.id) find.clear();
                  setOpened((previous) => ({ ...previous, [edit.id]: open }));
                }}>
                  <CollapsibleTrigger className='group flex w-full items-center gap-2 rounded-lg px-1 py-2 text-xs text-muted-foreground outline-ring hover:bg-accent focus-visible:outline-2'>
                    <HugeiconsIcon icon={ArrowRight01Icon} className='size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90' strokeWidth={2} />
                    <span>Edit {edits.indexOf(edit) + 1}</span>
                    <PathLabel path={edit.diff.path} className='flex-1 group-aria-expanded:hidden' />
                    <span className={cn('ml-auto group-aria-expanded:hidden', edit.status === 'failed' && 'text-destructive')}>{statusLabel[edit.status]}</span>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <EditView diff={edit.diff} review={edit} hit={find.active?.id === edit.id ? find.active : undefined}
                      origin={{ kind: 'reported', editId: edit.id, path: edit.diff.path, repo: repo?.repo }} onShow={() => onReveal(edit)} />
                  </CollapsibleContent>
                </Collapsible>
              </div>
            ))}
            {limit < matching.length && <Button variant='outline' onClick={() => setLimit(limit + 30)}>Show earlier edits</Button>}
            {!!edits.length && !matching.length && <p className='p-3 text-muted-foreground'>No matching paths.</p>}
            {!edits.length && <p className='p-3 text-muted-foreground'>No edits to show.</p>}
          </div>)}
        </SheetContent>
        </FileLayer>
      </Sheet>
    </DiffDisplay.Provider>
  );
}
