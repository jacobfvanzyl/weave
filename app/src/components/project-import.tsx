import { useMemo, useState } from 'react';
import type { CloudProject } from '@/host/cloud-projects';
import type { FolderReview, FolderReceipt, LocalFolder, FolderAction } from '@/host/project-folder';
import { Button } from './ui/button';
import { Input } from './ui/input';

export function fileSize(bytes: number) {
  if (bytes < 1024) return bytes.toLocaleString() + ' B';
  const i = Math.min(3, Math.floor(Math.log2(bytes) / 10));
  return (
    (bytes / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
    ' ' +
    ['B', 'KiB', 'MiB', 'GiB'][i]
  );
}

export type ReviewRow = { path: string; action: string; size?: number; executable?: boolean };
export function FileRows({ rows }: { rows: ReviewRow[] }) {
  return (
    <ul
      aria-label='Reviewed files'
      className='grid max-h-52 gap-1 overflow-y-auto rounded-lg border p-2 text-xs'
    >
      {rows.map(({ path, action, size, executable }) => (
        <li key={action + ':' + path} className='flex min-w-0 items-baseline gap-2'>
          <span
            className={
              'shrink-0 font-medium ' +
              (action === 'Replace' || action === 'Delete' ? 'text-destructive' : 'text-muted-foreground')
            }
          >
            {action}
          </span>
          <bdi className='min-w-0 grow font-mono wrap-anywhere'>{path}</bdi>
          {executable && <span className='text-muted-foreground'>exec</span>}
          {size !== undefined && (
            <span
              title={size.toLocaleString() + ' bytes'}
              className='shrink-0 text-muted-foreground tabular-nums'
            >
              {fileSize(size)}
            </span>
          )}
        </li>
      ))}
      {rows.length === 0 && <li className='text-muted-foreground'>No matching files</li>}
    </ul>
  );
}
function PreviewRows({ review }: { review: FolderReview }) {
  const [query, search] = useState('');
  const [offset, page] = useState(0);
  const rows = useMemo(() => {
    const all: ReviewRow[] = review.files.map((f) => ({
      ...f,
      action: { add: 'Add', replace: 'Replace', keep: 'Unchanged' }[f.action],
    }));
    for (const path of review.kept) all.push({ path, action: 'Keep in Working Tree' });
    for (const path of review.ignored) all.push({ path, action: 'Excluded' });
    for (const path of review.missing) all.push({ path, action: 'Missing locally' });
    if (!review.includeUntracked)
      for (const path of review.untracked) all.push({ path, action: 'Untracked' });
    return all;
  }, [review]);
  const filtered = useMemo(
    () => (query ? rows.filter((f) => f.path.toLowerCase().includes(query.toLowerCase())) : rows),
    [rows, query],
  );
  const end = Math.min(filtered.length, offset + 100);
  return (
    <div className='grid gap-2'>
      <Input
        aria-label='Find a reviewed path'
        placeholder='Find a file or excluded path'
        value={query}
        onChange={(e) => {
          page(0);
          search(e.target.value);
        }}
      />
      <FileRows rows={filtered.slice(offset, end)} />
      {filtered.length > 100 && (
        <div className='flex items-center justify-between gap-2 text-xs'>
          <Button size='sm' variant='outline' disabled={!offset} onClick={() => page(offset - 100)}>
            Previous
          </Button>
          <span>
            {offset + 1}–{end} of {filtered.length}
          </span>
          <Button size='sm' variant='outline' disabled={end === filtered.length} onClick={() => page(end)}>
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

export type PanelProps = {
  project: CloudProject;
  busy: boolean;
  wait(value: boolean): void;
  onDone(): void;
  onFiles(): void;
};
export function FolderImport({
  project,
  busy,
  wait,
  send,
  onDone,
  onFiles,
  onSync,
}: PanelProps & { send: LocalFolder; onSync?(approval: string, include: boolean): void }) {
  const [review, show] = useState<FolderReview>();
  const [receipt, finish] = useState<FolderReceipt>();
  const [pending, start] = useState<FolderAction['kind']>();
  const [error, report] = useState('');
  async function act(action: FolderAction) {
    if (busy) return;
    wait(true);
    start(action.kind);
    report('');
    try {
      const result = await send(project.id, action);
      if (!result) return;
      if (result.project !== project.id) throw Error('This result belongs to a different Working Tree.');
      if (action.kind === 'import') {
        if (!('published' in result) || result.operation !== 'import-' + action.approval)
          throw Error('The import is unconfirmed. Retry with the same review.');
        finish(result);
      } else {
        if (!('approval' in result)) throw Error('The folder preview was incomplete.');
        show(result);
      }
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not transfer this folder.');
    } finally {
      wait(false);
      start(undefined);
    }
  }
  if (receipt)
    return (
      <div className='grid gap-3'>
        <p role='status' className='text-sm'>
          {receipt.changes.toLocaleString()} files imported into {project.name} at revision{' '}
          {receipt.published.revision}.
        </p>
        <div className='flex flex-wrap gap-2'>
          <Button onClick={onFiles}>Open files</Button>
          {onSync && review && (
            <Button variant='outline' onClick={() => onSync(review.approval, review.includeUntracked)}>
              Set up sync
            </Button>
          )}
          <Button variant='outline' onClick={onDone}>
            Back to Working Tree
          </Button>
        </div>
      </div>
    );
  return (
    <div className='grid min-w-0 gap-3 text-sm'>
      {review ? (
        <div className='grid min-w-0 gap-2'>
          <div className='flex items-center justify-between gap-3'>
            <h3 className='font-medium'>Review import</h3>
            <Button disabled={busy} size='sm' variant='outline' onClick={() => void act({ kind: 'choose' })}>
              Change folder
            </Button>
          </div>
          <p className='text-xs text-muted-foreground wrap-anywhere'>
            <bdi>{review.folder}</bdi>
            {review.git && <span> · Git working copy {review.head?.slice(0, 10) ?? 'without a commit'}</span>}
          </p>
          <p className='text-xs text-muted-foreground'>
            Destination · {project.name}, revision {review.base.revision}
          </p>
          {review.git && review.untracked.length > 0 && (
            <label className='flex items-center gap-2'>
              <input
                type='checkbox'
                disabled={busy}
                checked={review.includeUntracked}
                onChange={(e) =>
                  void act({ kind: 'review', approval: review.approval, include: e.target.checked })
                }
              />
              Include {review.untracked.length.toLocaleString()} untracked{' '}
              {review.untracked.length === 1 ? 'file' : 'files'}
            </label>
          )}
          <p className='font-medium'>
            {review.files.length.toLocaleString()} selected · {fileSize(review.bytes)}
          </p>
          <p className='text-xs'>
            Add {review.additions} · Replace {review.replacements} · Delete 0
          </p>
          <PreviewRows key={review.approval} review={review} />
          <p className='text-xs text-muted-foreground'>
            Check the list for credentials. Other Working Tree files stay in place. Future local changes need a
            separate sync attachment.
          </p>
        </div>
      ) : (
        <p className='text-sm'>
          Choose a folder or a Git checkout. You can review the files before uploading. Git imports include
          tracked edits on disk. Private paths, ignored files and build folders stay local.
        </p>
      )}
      {error && (
        <p role='alert' className='text-sm text-destructive wrap-anywhere'>
          {error}
        </p>
      )}
      {review ? (
        <div className='flex flex-wrap gap-2'>
          <Button
            busy={pending === 'import'}
            disabled={busy || review.additions + review.replacements === 0}
            onClick={() => void act({ kind: 'import', approval: review.approval })}
          >
            {review.replacements
              ? 'Import and replace ' + review.replacements
              : review.additions
                ? 'Import files'
                : 'Already up to date'}
          </Button>
          <Button
            variant='outline'
            busy={pending === 'review'}
            disabled={busy}
            onClick={() =>
              void act({ kind: 'review', approval: review.approval, include: review.includeUntracked })
            }
          >
            Refresh preview
          </Button>
        </div>
      ) : (
        <Button busy={busy} onClick={() => void act({ kind: 'choose' })}>
          Choose folder
        </Button>
      )}
    </div>
  );
}
