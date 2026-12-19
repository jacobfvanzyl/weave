import { useCallback, useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Add01Icon,
  ArrowLeft01Icon,
  CloudDownloadIcon,
  File01Icon,
  FileEditIcon,
  Folder01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons';
import {
  editorLimit,
  encodeFile,
  FileRefusal,
  type FileContents,
  type Listing,
  type TreeDownload,
  type WorkingTreeFiles,
} from '@/host/working-tree';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Spinner } from './ui/spinner';
import { Textarea } from './ui/textarea';

type Change = Parameters<WorkingTreeFiles['change']>[0];
type Folder = Listing & { up?: Folder };
type Draft = { path: string; text: string; original?: FileContents };
type Confirmation = 'rename' | 'delete' | 'close' | 'back' | 'reload' | 'copy';
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const label = (path: string) => path.slice(path.lastIndexOf('/') + 1);
function bytes(n: number) {
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MiB';
  if (n < 1024) return n + ' B';
  const kib = (n / 1024).toFixed(1);
  // A file one byte over the limit would otherwise look editable.
  if (n > editorLimit && Number(kib) === editorLimit / 1024) return n.toLocaleString() + ' B';
  return kib + ' KiB';
}

// An exact, in-place overwrite changes no names or page boundaries. Move
// the open page and its parents together to the confirmed revision.
function afterOverwrite(folder: Folder, file: FileContents): Folder {
  return {
    ...folder,
    revision: file.revision,
    up: folder.up && afterOverwrite(folder.up, file),
    items: folder.items.map((item) =>
      item.kind === 'file' && item.path === file.path ? { ...item, size: file.size } : item,
    ),
  };
}
const tap = 'min-h-9 pointer-coarse:min-h-11';
const iconTap = tap + ' min-w-9 pointer-coarse:min-w-11';
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Could not open the Working Tree.');

// Drafts live only in this pairing's open window. Never silently apply an
// edit to a newer revision, even when a connection drops during a save.
export function WorkingTreeDialog({
  files,
  project,
  download,
  onClose,
}: {
  files: WorkingTreeFiles;
  project?: import('@/host/cloud-projects').CloudProject;
  download?: TreeDownload;
  onClose(): void;
}) {
  const [listing, show] = useState<Folder>();
  const [draft, edit] = useState<Draft>();
  const [confirm, ask] = useState<Confirmation>();
  const [target, name] = useState('');
  const [busy, setBusy] = useState(false);
  const [transfer, track] = useState<{ path: string; size: number; received: number }>();
  const pending = useRef<AbortController | null>(null);
  const [problem, report] = useState('');
  const [notice, notify] = useState('');
  const [retry, keep] = useState<Change>();
  const [conflict, mark] = useState(false);
  const ticket = useRef(0);
  const lock = useRef(false);
  const reset = useCallback(() => {
    ask(undefined);
    report('');
    keep(undefined);
    mark(false);
    notify('');
  }, []);
  const run = useCallback(async (action: (valid: () => boolean) => Promise<void>) => {
    if (lock.current) return;
    const serial = ++ticket.current;
    const valid = () => ticket.current === serial;
    lock.current = true;
    setBusy(true);
    report('');
    try {
      await action(valid);
    } catch (error) {
      if (valid()) report(errorText(error));
    } finally {
      if (valid()) {
        lock.current = false;
        setBusy(false);
      }
    }
  }, []);
  const browse = useCallback(
    (path: string, revision?: string, position?: Listing['next'], up?: Folder) =>
      run(async (valid) => {
        const listing = await files.list(path, revision, position);
        if (!valid()) return;
        reset();
        edit(undefined);
        show({ ...listing, up });
      }),
    [files, run, reset],
  );

  useEffect(() => {
    void browse('');
    return () => {
      ++ticket.current;
      pending.current?.abort();
      lock.current = false;
    };
  }, [browse]);
  const saveCopy = (path: string, size: number, revision: string) =>
    run(async (valid) => {
      if (!download) return;
      const controller = new AbortController();
      pending.current = controller;
      notify('');
      const progress = (received: number) => {
        if (valid() && pending.current === controller) track({ path, received, size });
      };
      progress(0);
      try {
        await download({ path, revision, size, ...(project&&{project:project.id}) }, progress, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        if (valid()) {
          pending.current = null;
          track(undefined);
        }
      }
    });
  const open = (path: string, revision: string) =>
    run(async (valid) => {
      const file = await files.open(path, revision);
      if (!valid()) return;
      reset();
      edit({ path, text: file.text, original: file });
    });

  const original = draft?.original;
  const dirty = draft && (!original || original.text !== draft.text || !!retry);
  const close = () => {
    if (lock.current) return;
    if (dirty) ask('close');
    else onClose();
  };
  const revision = original?.revision ?? listing?.revision;
  const returnToFolder = () => {
    if (listing && !retry && !conflict && (!original || original.revision === listing.revision)) {
      reset();
      return edit(undefined);
    }
    void browse(dirty ? '' : parent(draft?.path ?? ''));
  };
  const back = () => {
    if (dirty) return ask('back');
    if (draft) return returnToFolder();
    if (listing?.up) {
      reset();
      return show(listing.up);
    }
    void browse(parent(listing?.path ?? ''), revision);
  };
  const apply = async (change: Change, valid: () => boolean) => {
    let saved;
    try {
      saved = await files.change(change);
    } catch (e) {
      if (!valid()) return;
      ask(undefined);
      if (e instanceof FileRefusal && e.reason !== 'unavailable') {
        keep(undefined);
        mark(e.reason === 'conflict');
      } else {
        keep(change);
        report('Save unconfirmed. Retry to check this exact change.');
        return;
      }
      throw e;
    }
    if (!valid()) return;
    reset();
    if (change.kind === 'write' && draft) {
      const file = {
        path: change.path,
        revision: saved.revision,
        text: draft.text,
        size: atob(change.data).length,
        newline: original?.newline ?? '\n',
        bom: original?.bom ?? false,
      };
      if (listing && !change.createOnly && listing.revision === change.expected && original?.path === change.path)
        show(afterOverwrite(listing, file));
      edit({ original: file, text: file.text, path: file.path });
      notify('Saved');
    } else if (change.kind === 'rename' && original) {
      edit({
        path: change.to,
        text: original.text,
        original: { ...original, path: change.to, revision: saved.revision },
      });
      notify('Renamed');
    } else {
      edit(undefined);
      show(undefined);
      notify('Deleted');
      const head = await files.list();
      if (valid()) show(head);
    }
  };
  const save = () =>
    run(async (valid) => {
      if (retry) return apply(retry, valid);
      if (!draft || !revision) return;
      const base = { path: draft.path, expected: revision, key: crypto.randomUUID() };
      if (confirm === 'delete') return apply({ kind: 'remove', ...base }, valid);
      if (confirm === 'rename') return apply({ kind: 'rename', ...base, to: target }, valid);
      const data = encodeFile(draft.text, original);
      if (confirm === 'copy') {
        const latest = await files.list();
        if (valid())
          await apply(
            { kind: 'write', ...base, expected: latest.revision, path: target, data, createOnly: true },
            valid,
          );
      } else await apply({ kind: 'write', ...base, data, createOnly: !original }, valid);
    });
  const discard = () => {
    if (confirm === 'close') onClose();
    else if (confirm === 'reload') discardLatest();
    else returnToFolder();
  };
  const heading = draft?.path || (draft ? 'New file' : listing?.path || 'All files');
  return (
    <Dialog
      open
      onOpenChange={(visible) => {
        if (!visible) close();
      }}
    >
      <DialogContent className='flex h-[min(42rem,calc(var(--app-height)-3rem))] min-h-0 flex-col gap-3 overflow-hidden p-0 sm:max-w-2xl'>
        <DialogHeader className='border-b px-4 pt-4 pb-3 pr-12'>
          <DialogTitle className='truncate'>{project?project.name+' · Files':'Working Tree files'}</DialogTitle>
          <DialogDescription className='truncate'>
            Shared across your devices
            {revision && (
              <span className='ml-2 font-mono text-xs' title={revision}>
                {revision.slice(0, 8)}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className='flex min-w-0 items-center gap-1 px-3'>
          {(draft || listing?.path) && (
            <Button variant='ghost' className={iconTap} aria-label='Back to files' onClick={back} disabled={busy}>
              <HugeiconsIcon icon={ArrowLeft01Icon} />
            </Button>
          )}
          <h3 className='min-w-0 flex-1 truncate px-1 text-sm font-medium' title={heading}>
            {heading}
          </h3>
          {busy && !transfer && <Spinner aria-label='Working' />}
          {!draft && (
            <>
              <Button
                variant='ghost'
                aria-label='Refresh files'
                className={iconTap}
                disabled={busy}
                onClick={() => void browse(listing?.path ?? '')}
              >
                <HugeiconsIcon icon={RefreshIcon} />
              </Button>
              <Button
                variant='secondary'
                className={tap}
                disabled={!listing || busy}
                onClick={() => {
                  reset();
                  edit({ path: listing?.path ? listing.path + '/' : '', text: '' });
                }}
              >
                <HugeiconsIcon icon={Add01Icon} />
                New file
              </Button>
            </>
          )}
        </div>
        {!draft ? (
          <div
            key={JSON.stringify([listing?.path, listing?.revision, listing?.offset])}
            className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3'
          >
            {listing?.items.length === 0 && (
              <p className='px-1 py-10 text-center text-sm text-muted-foreground'>
                No files yet. Create a file to get started.
              </p>
            )}
            {listing?.items.map((item) => {
              const large = item.kind === 'file' && item.size > editorLimit;
              return (
                <div className='flex min-w-0 items-center gap-1' key={item.path}>
                  <button
                    disabled={busy || large}
                    className='flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 text-left text-sm enabled:hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring'
                    title={large && !download ? 'Use weave tree read for the complete file.' : item.path}
                    onClick={() =>
                      item.kind === 'file'
                        ? void open(item.path, listing.revision)
                        : void browse(item.path, listing.revision, undefined, listing)
                    }
                  >
                    <HugeiconsIcon
                      icon={item.kind === 'directory' ? Folder01Icon : large ? File01Icon : FileEditIcon}
                      className='size-4 shrink-0 text-muted-foreground'
                    />
                    <span className='flex-1 truncate'>{label(item.path)}</span>
                    {item.kind === 'file' && (
                      <span className='shrink-0 text-right text-xs text-muted-foreground tabular-nums'>
                        {bytes(item.size)}
                        {large && <span className='block'>Too large to edit</span>}
                      </span>
                    )}
                  </button>
                  {item.kind === 'file' && download && (
                    <Button
                      variant='ghost'
                      className={iconTap}
                      aria-label={'Save a copy of ' + label(item.path)}
                      title='Save a copy'
                      disabled={busy}
                      onClick={() => void saveCopy(item.path, item.size, listing.revision)}
                    >
                      <HugeiconsIcon icon={CloudDownloadIcon} />
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className='flex min-h-0 flex-1 flex-col gap-2 px-4'>
            {!original && (
              <Input
                aria-label='File path'
                placeholder='notes/ideas.md'
                value={draft.path}
                autoCapitalize='none'
                autoCorrect='off'
                spellCheck={false}
                className={tap}
                disabled={busy || !!retry || !!confirm}
                onChange={(e) => {
                  reset();
                  edit({ ...draft, path: e.target.value });
                }}
              />
            )}
            <Textarea
              aria-label='File contents'
              spellCheck={false}
              autoCorrect='off'
              autoCapitalize='none'
              autoComplete='off'
              readOnly={busy || !!retry || !!confirm}
              value={draft.text}
              onChange={(e) => {
                notify('');
                edit({ ...draft, text: e.target.value });
              }}
              className='min-h-0 flex-1 field-sizing-fixed overflow-auto p-3 font-mono text-sm leading-relaxed md:text-sm'
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 's') {
                  e.preventDefault();
                  if (!busy && !confirm && dirty && !conflict && draft.path) void save();
                }
              }}
            />
          </div>
        )}
        <div className='space-y-2 border-t px-4 py-3'>
          {transfer && (
            <div className='space-y-2 text-sm'>
              <div className='flex items-center gap-3'>
                <Spinner aria-hidden />
                <div className='min-w-0 flex-1'>
                  <div className='truncate' role='status' title={transfer.path}>
                    {transfer.received === transfer.size ? 'Preparing' : 'Downloading'} {label(transfer.path)}
                  </div>
                  <span className='text-xs text-muted-foreground tabular-nums'>
                    {bytes(transfer.received)} / {bytes(transfer.size)}
                  </span>
                </div>
                <Button
                  variant='outline'
                  aria-label='Cancel download'
                  className={tap}
                  onClick={() => pending.current?.abort()}
                >
                  Cancel
                </Button>
              </div>
              <div
                role='progressbar'
                aria-label='Download progress'
                aria-valuemin={0}
                aria-valuenow={transfer.received}
                aria-valuemax={transfer.size || 1}
                className='h-1.5 overflow-hidden rounded-full bg-muted'
              >
                <div
                  className='h-full rounded-full bg-primary'
                  style={{ width: (100 * transfer.received) / (transfer.size || 1) + '%' }}
                />
              </div>
            </div>
          )}
          {problem && (
            <div role='alert' className='text-destructive'>
              {problem}
            </div>
          )}
          {!draft && listing && (listing.previous || listing.next) && (
            <nav aria-label='Folder pages' className='flex items-center justify-between gap-2'>
              <Button
                className={tap}
                variant='outline'
                disabled={busy || !listing.previous}
                onClick={() => void browse(listing.path, listing.revision, listing.previous, listing.up)}
              >
                Previous
              </Button>
              <span className='text-xs tabular-nums' aria-live='polite'>
                {listing.offset + 1}–{listing.offset + listing.items.length}
              </span>
              <Button
                className={tap}
                variant='outline'
                disabled={busy || !listing.next}
                onClick={() => void browse(listing.path, listing.revision, listing.next, listing.up)}
              >
                Next
              </Button>
            </nav>
          )}
          {confirm ? (
            <div className='flex flex-wrap items-center justify-end gap-2'>
              {confirm === 'rename' || confirm === 'copy' ? (
                <Input
                  aria-label='Destination path'
                  value={target}
                  className={tap + ' flex-1 basis-44'}
                  autoCapitalize='none'
                  autoCorrect='off'
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => name(e.target.value)}
                />
              ) : (
                <span className='mr-auto text-sm'>
                  {confirm === 'delete'
                    ? 'Delete this file? Earlier revisions are kept.'
                    : retry
                      ? 'Leave without confirming this change?'
                      : 'Discard your unsaved edits?'}
                </span>
              )}
              <Button variant='outline' className={tap} onClick={() => ask(undefined)} disabled={busy}>
                Cancel
              </Button>
              {confirm === 'rename' || confirm === 'copy' ? (
                <Button
                  className={tap}
                  onClick={() => void save()}
                  disabled={busy || !target || target === draft?.path}
                >
                  {confirm === 'rename' ? 'Move file' : 'Save copy'}
                </Button>
              ) : confirm === 'delete' ? (
                <Button variant='destructive' className={tap} onClick={() => void save()} disabled={busy}>
                  Delete file
                </Button>
              ) : (
                <Button variant='destructive' className={tap} onClick={discard} disabled={busy}>
                  {confirm === 'reload' ? 'Discard and reload' : 'Discard'}
                </Button>
              )}
            </div>
          ) : draft ? (
            <div className='flex flex-wrap items-center justify-end gap-2'>
              <span role='status' className='mr-auto text-muted-foreground'>
                {notice || (retry ? 'Unconfirmed' : dirty ? 'Unsaved' : original && bytes(original.size))}
              </span>
              {original && !dirty && (
                <>
                  <Button
                    variant='ghost'
                    className={tap}
                    disabled={busy}
                    onClick={() => {
                      name(draft.path);
                      ask('rename');
                    }}
                  >
                    Rename
                  </Button>
                  <Button
                    variant='ghost'
                    className={tap + ' text-destructive'}
                    disabled={busy}
                    onClick={() => ask('delete')}
                  >
                    Delete
                  </Button>
                </>
              )}
              {original && !retry && (
                <Button
                  variant='outline'
                  className={tap}
                  disabled={busy}
                  onClick={() => {
                    if (dirty) ask('reload');
                    else discardLatest();
                  }}
                >
                  Reload
                </Button>
              )}
              {conflict ? (
                <Button
                  className={tap}
                  disabled={busy}
                  onClick={() => {
                    name('');
                    ask('copy');
                  }}
                >
                  Save a copy
                </Button>
              ) : (
                <Button
                  className={tap}
                  disabled={busy || !dirty || !draft.path || draft.path.endsWith('/')}
                  onClick={() => void save()}
                >
                  {retry ? 'Retry save' : 'Save'}
                </Button>
              )}
            </div>
          ) : (
            !transfer && (
              <div className='flex justify-between gap-2 text-muted-foreground'>
                <span role='status'>{notice || 'Edit UTF-8 text up to 256 KiB.'}</span>
                {(listing?.path || problem) && (
                  <Button variant='link' onClick={() => void browse('')} disabled={busy}>
                    All files
                  </Button>
                )}
              </div>
            )
          )}
        </div>
      </DialogContent>
    </Dialog>
  );

  function discardLatest() {
    if (!original) return;
    void run(async (valid) => {
      const latest = await files.list();
      const file = await files.open(original.path, latest.revision);
      if (!valid()) return;
      reset();
      edit({ path: file.path, text: file.text, original: file });
    });
  }
}
