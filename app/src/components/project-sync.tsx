import { useEffect, useMemo, useRef, useState } from 'react';
import { createTwoFilesPatch } from 'diff';
import type {
  Comparison,
  LocalSync,
  SyncPair,
  SyncAction,
  SyncPreview,
  SyncStep,
  SyncStatus,
  Version,
} from '@/host/project-sync';
import { fileSize } from './project-import';
import { ProjectDiff } from './project-diff';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

type Props = {
  project: string;
  send: LocalSync;
  imported?: { approval: string; include: boolean };
  onFiles(): void;
};
type Choose = (step: SyncStep) => void;
const message = (e: unknown) => (e instanceof Error ? e.message : 'Unable to confirm folder sync.');
const when = (time: number) =>
  new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function version(side: Version | null) {
  return side
    ? fileSize(side.size) + (side.executable ? ' · executable' : '') + ' · ' + side.id.slice(0, 10)
    : 'Deleted';
}
function summary(p: SyncPair) {
  if (p.running) return 'Sync in progress';
  if (p.detached) return 'Detached';
  if (p.paused) return 'Paused';
  if (p.error) return 'Needs attention';
  if (!p.snapshot) return 'Preparing folder';
  return {
    clean: 'Up to date',
    pending: 'Verifying changes',
    dirty: 'Changes pending',
    conflict: 'Choose a version',
    blocked: 'Late save detected',
    detached: 'Detached',
  }[p.snapshot.state];
}

function Compare({
  value,
  choose,
  back,
  busy,
}: {
  value: Comparison;
  choose: Choose;
  back(): void;
  busy: boolean;
}) {
  const { conflict: c, macText, projectText } = value;
  const [side, select] = useState<'local' | 'remote'>();
  const diff = useMemo(() => {
    if ((c.local && macText === null) || (c.remote && projectText === null)) return;
    const patch = createTwoFilesPatch('Mac', 'Working Tree', macText ?? '', projectText ?? '', '', '', {
      context: 3,
      timeout: 80,
      maxEditLength: 5000,
    });
    return patch?.split('\n').slice(3).join('\n');
  }, [value]);
  const removing = !!side && !c[side];
  return (
    <div className='grid min-w-0 gap-3'>
      <div className='grid gap-1'>
        <h3 className='font-semibold wrap-anywhere'>
          <bdi>{c.path}</bdi>
        </h3>
        <p className='text-xs text-muted-foreground'>
          Working Tree revision {value.base.revision} · Choose which version both sides should use.
        </p>
      </div>
      <div className='grid grid-cols-2 gap-2'>
        {(['local', 'remote'] as const).map((s) => (
          <button
            type='button'
            className='grid min-w-0 gap-1 rounded-lg border px-3 py-2 text-left aria-pressed:border-foreground aria-pressed:bg-muted'
            key={s}
            aria-pressed={side === s}
            disabled={busy}
            onClick={() => select(s)}
          >
            <span className='font-medium'>{s === 'local' ? 'Mac' : 'Working Tree'}</span>
            <span className='font-mono text-xs wrap-anywhere'>{version(c[s])}</span>
          </button>
        ))}
      </div>
      {diff?.trim() ? (
        <ProjectDiff
          label='Changes from Mac to Working Tree'
          patch={
            diff.length <= 64 * 1024
              ? diff
              : diff.slice(0, 64 * 1024) + '\n… Diff truncated. Review the full files first.'
          }
        />
      ) : (
        <p className='text-xs text-muted-foreground'>
          {diff === undefined
            ? 'A text comparison is unavailable for binary, large or complex changes. Review the full files before choosing.'
            : 'No line changes. Check the file modes and deletions above.'}
        </p>
      )}
      {side && (
        <p className={removing ? 'text-destructive' : 'text-muted-foreground'}>
          {removing
            ? 'This choice deletes the file on both sides.'
            : 'This choice will replace the other version.'}{' '}
          Sync applies the choices after you review all conflicts.
        </p>
      )}
      <div className='flex flex-wrap gap-2'>
        <Button
          disabled={!side || busy}
          variant={removing ? 'destructive' : 'default'}
          onClick={() => side && choose({ kind: 'resolve', conflict: c.id, choice: side })}
        >
          {removing
            ? 'Confirm deletion'
            : side === 'local'
              ? 'Keep Mac version'
              : side === 'remote'
                ? 'Keep Working Tree version'
                : 'Choose a version'}
        </Button>
        <Button disabled={busy} variant='outline' onClick={back}>
          Back
        </Button>
      </div>
    </div>
  );
}

function Preview({
  value,
  busy,
  apply,
  cancel,
}: {
  value: SyncPreview;
  busy: boolean;
  apply(): void;
  cancel(): void;
}) {
  return (
    <div className='grid min-w-0 gap-3'>
      <h3 className='font-semibold'>Review folder sync</h3>
      <div className='grid gap-1 rounded-lg border px-3 py-2'>
        <bdi className='select-text font-medium wrap-anywhere'>{value.folder}</bdi>
        <p className='text-xs text-muted-foreground'>
          {value.files.toLocaleString()} files · {fileSize(value.bytes)} · Revision {value.base.revision}
        </p>
        <p>
          {value.mode === 'hydrate'
            ? 'Download the Working Tree into this folder.'
            : 'The selected files match this revision.'}
        </p>
        {value.head.revision !== value.base.revision && (
          <p>Sync will also reconcile newer Working Tree changes through revision {value.head.revision}.</p>
        )}
      </div>
      <p>
        New files, edits and deletions sync in both directions. An edit from another device or a Thread can
        change files on this Mac.
      </p>
      <p className='text-muted-foreground'>
        A login item checks for changes after Weave closes. Keep the hidden sync folder beside your project.
        The private service can read shared files and history.
      </p>
      {value.excluded > 0 && (
        <details className='min-w-0 rounded-lg border px-3 py-2 text-xs'>
          <summary className='cursor-pointer'>{value.excluded.toLocaleString()} local-only paths</summary>
          <ul className='mt-2 grid gap-1 font-mono wrap-anywhere'>
            {value.examples.map((path) => (
              <li key={path}>
                <bdi>{path}</bdi>
              </li>
            ))}
          </ul>
          {value.examples.length < value.excluded && <p>Showing the first {value.examples.length} paths.</p>}
        </details>
      )}
      <p className='text-xs text-muted-foreground'>
        Known private files and build folders stay local.{' '}
        {value.git ? 'Existing unselected paths and Git-ignored files also stay local. ' : ''}Other files can
        contain secrets. Review the folder first.
      </p>
      <div className='flex flex-wrap gap-2'>
        <Button busy={busy} onClick={apply}>
          Start two-way sync
        </Button>
        <Button variant='outline' disabled={busy} onClick={cancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Attached({
  pair: p,
  choose,
  compare,
  refresh,
  busy,
  onFiles,
}: {
  pair: SyncPair;
  choose: Choose;
  compare(id: string): void;
  refresh(): void;
  busy: boolean;
  onFiles(): void;
}) {
  const [confirm, ask] = useState<SyncStep>();
  const s = p.snapshot;
  const working = p.running || busy;
  const late = s?.blocked[0];
  const confirmCopy = confirm?.kind === 'preserve' && confirm.version === late?.id;
  const confirmDetach = confirm?.kind === 'detach';
  return (
    <div className='grid min-w-0 gap-3'>
      <div className='grid gap-1.5 rounded-lg border p-3'>
        <div className='flex items-center justify-between gap-2'>
          <h3 role='status' className='flex items-center gap-2 font-semibold'>
            {p.running && <Spinner />}
            {summary(p)}
          </h3>
          <Button size='sm' disabled={working} variant='outline' onClick={refresh}>
            Inspect
          </Button>
        </div>
        <bdi className='select-text wrap-anywhere'>{p.folder}</bdi>
        <p className='text-xs text-muted-foreground'>
          {p.automatic ? 'Automatic' : 'Manual'}
          {s && ' · ' + s.files.toLocaleString() + ' files · ' + fileSize(s.bytes)}
          {s?.base && ' · Revision ' + s.base.revision}
        </p>
        {p.lastSync && <p className='text-xs text-muted-foreground'>Last verified {when(p.lastSync)}</p>}
        {p.error && (
          <p role='alert' className='text-destructive wrap-anywhere'>
            {p.error}
          </p>
        )}
        {p.error && p.retryAt && !late && !s?.conflictsCount && (
          <p className='text-xs text-muted-foreground'>Retry scheduled for {when(p.retryAt)}</p>
        )}
        {s?.pending && (
          <p>Publication is unconfirmed. Keep both folders. Retry checks the original receipt.</p>
        )}
        {p.paused && <p>Changes on this Mac stay local until you resume.</p>}
        <details className='text-xs text-muted-foreground'>
          <summary className='cursor-pointer'>Local recovery state</summary>
          <p className='mt-1'>
            Keep this hidden folder with the project. It holds pending edits and {s?.retained ?? 0} retained
            files.
          </p>
          <bdi className='select-text font-mono wrap-anywhere'>{p.stateFolder}</bdi>
        </details>
      </div>
      {p.rescued && (
        <p className='select-text text-xs wrap-anywhere'>
          Last recovered copy saved at <bdi className='font-mono'>{p.rescued}</bdi>
        </p>
      )}
      {late && (
        <section className='grid gap-2 rounded-lg border p-3'>
          <strong className='wrap-anywhere'>
            <bdi>{late.path}</bdi>
          </strong>
          <p>
            A previous version was saved after a replacement. Stop its editor before saving a private copy.
            The Working Tree file will stay in place.
          </p>
          <p className='font-mono text-xs'>{version(late.current)}</p>
          {confirmCopy ? (
            <div className='flex flex-wrap gap-2'>
              <Button
                disabled={working}
                onClick={() => {
                  ask(undefined);
                  choose(confirm);
                }}
              >
                Editor stopped · Save copy
              </Button>
              <Button disabled={working} variant='outline' onClick={() => ask(undefined)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button disabled={working} onClick={() => ask({ kind: 'preserve', version: late.id })}>
              Recover late save
            </Button>
          )}
        </section>
      )}
      {!!s?.conflictsCount && !late && (
        <section className='grid gap-2'>
          <h4 className='font-medium'>Conflicts · {s.conflictsCount.toLocaleString()}</h4>
          <ul className='grid max-h-48 gap-2 overflow-y-auto'>
            {s.conflicts.map((c) => (
              <li key={c.id} className='flex items-center justify-between gap-2'>
                <bdi className='min-w-0 truncate font-mono text-xs'>{c.path}</bdi>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={working || p.paused}
                  onClick={() => compare(c.id)}
                >
                  Compare
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {confirmDetach ? (
        <div className='grid gap-2'>
          <p>
            Stop automatic sync and keep both folders. Edits made while detached can sync when you reattach.
          </p>
          <div className='flex gap-2'>
            <Button
              variant='destructive'
              disabled={working}
              onClick={() => {
                ask(undefined);
                choose(confirm);
              }}
            >
              Confirm detach
            </Button>
            <Button disabled={working} variant='outline' onClick={() => ask(undefined)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className='flex flex-wrap gap-2'>
          {p.paused ? (
            <Button disabled={working} onClick={() => choose({ kind: 'resume' })}>
              Resume sync
            </Button>
          ) : (
            <>
              <Button disabled={working || !!late} onClick={() => choose({ kind: 'retry' })}>
                {p.error || s?.pending ? 'Retry sync' : 'Sync now'}
              </Button>
              <Button variant='outline' disabled={busy} onClick={() => choose({ kind: 'pause' })}>
                Pause
              </Button>
            </>
          )}
          <Button variant='outline' disabled={busy} onClick={onFiles}>
            Open files
          </Button>
          <Button
            variant='ghost'
            disabled={working || !!late || s?.pending || s?.installing}
            onClick={() => ask({ kind: 'detach' })}
          >
            Detach
          </Button>
        </div>
      )}
    </div>
  );
}

export function ProjectSync({ project, send, imported, onFiles }: Props) {
  const [status, update] = useState<SyncStatus>();
  const [preview, review] = useState<SyncPreview>();
  const [comparison, show] = useState<Comparison>();
  const [pending, mark] = useState(false);
  const [error, report] = useState('');
  const [include, select] = useState(imported?.include ?? false);
  const [selected, retain] = useState<string>();
  const sequence = useRef(0);
  const active = status?.attachments.find((a) => !a.detached);
  const detached = status?.attachments.filter((a) => a.detached && a.initialized) ?? [];
  const apply = async (action: SyncAction) => {
    if (pending) return;
    const ticket = ++sequence.current;
    mark(true);
    report('');
    try {
      const result = await send(project, action);
      if (!result || ticket !== sequence.current) return;
      if (result.project !== project) throw Error('The paired Working Tree changed. Open it again.');
      if (result.kind === 'comparison') {
        if (
          action.kind !== 'sync' ||
          action.command.kind !== 'compare' ||
          action.command.conflict !== result.conflict.id ||
          active?.attachment !== result.attachment
        )
          throw Error('The conflict changed. Sync again.');
        show(result);
      } else if (result.kind === 'preview') {
        if (!result.automatic) throw Error('The preview does not authorize automatic sync.');
        review(result);
      } else {
        update(result);
        review(undefined);
        show(undefined);
        retain(undefined);
      }
    } catch (e) {
      if (ticket !== sequence.current) return;
      report(message(e));
      if (action.kind === 'sync') {
        show(undefined);
        // Read the local record after uncertainty. Never resubmit a decision
        // merely because a view reopens or the transport returned an error.
        const current = await send(project, { kind: 'sync', command: { kind: 'status' } }).catch(() => null);
        if (ticket === sequence.current && current?.kind === 'status' && current.project === project) {
          update(current);
          if (current.attachments.some((a) => !a.detached)) review(undefined);
        }
      }
    } finally {
      if (ticket === sequence.current) mark(false);
    }
  };
  useEffect(() => {
    let alive = true;
    let reading = false;
    const inspect = async () => {
      if (reading || document.hidden) return;
      reading = true;
      const ticket = sequence.current;
      try {
        const result = await send(project, { kind: 'sync', command: { kind: 'status' } });
        if (!alive || ticket !== sequence.current) return;
        if (result?.kind !== 'status' || result.project !== project)
          throw Error('Cannot verify this Working Tree’s local state.');
        update(result);
      } catch (e) {
        if (alive && ticket === sequence.current) report(message(e));
      } finally {
        reading = false;
      }
    };
    if (!pending && !preview && !comparison) {
      void inspect();
      const timer = setInterval(() => void inspect(), 6000);
      return () => {
        alive = false;
        clearInterval(timer);
      };
    }
    return () => {
      alive = false;
    };
  }, [project, send, pending, preview, comparison]);
  useEffect(
    () => () => {
      sequence.current++;
    },
    [],
  );
  const choose = (attachment: string, step: SyncStep) =>
    void apply({ kind: 'sync', command: { kind: 'control', attachment, step } });
  return (
    <div className='grid min-w-0 gap-3 text-sm'>
      {error && error !== active?.error && (
        <p className='text-destructive wrap-anywhere' role='alert'>
          {error}
        </p>
      )}
      {pending && (
        <p role='status' className='flex items-center gap-2 text-xs text-muted-foreground'>
          <Spinner />
          Checking this folder… You can close this view.
        </p>
      )}
      {preview ? (
        <Preview
          value={preview}
          busy={pending}
          cancel={() => review(undefined)}
          apply={() => void apply({ kind: 'sync', command: { kind: 'attach', approval: preview.approval } })}
        />
      ) : comparison ? (
        <Compare
          busy={pending}
          value={comparison}
          choose={(step) => choose(comparison.attachment, step)}
          back={() => show(undefined)}
        />
      ) : active ? (
        <Attached
          key={active.attachment}
          pair={active}
          busy={pending}
          choose={(step) => choose(active.attachment, step)}
          onFiles={onFiles}
          compare={(conflict) =>
            void apply({
              kind: 'sync',
              command: { kind: 'compare', attachment: active.attachment, conflict },
            })
          }
          refresh={() => void apply({ kind: 'sync', command: { kind: 'status', refresh: true } })}
        />
      ) : status ? (
        <>
          <h3 className='font-semibold'>Sync a folder on this Mac</h3>
          {detached.map((p) => (
            <div key={p.attachment} className='grid gap-2 rounded-lg border p-3'>
              <span className='text-xs text-muted-foreground'>Detached</span>
              <bdi className='min-w-0 wrap-anywhere'>{p.folder}</bdi>
              {selected === p.attachment ? (
                <>
                  <p>Reconcile edits and deletions made since detach, including changes on this Mac.</p>
                  <div className='flex gap-2'>
                    <Button disabled={pending} onClick={() => choose(p.attachment, { kind: 'reattach' })}>
                      Resume two-way sync
                    </Button>
                    <Button disabled={pending} variant='outline' onClick={() => retain(undefined)}>
                      Cancel
                    </Button>
                  </div>
                </>
              ) : (
                <Button variant='outline' disabled={pending} onClick={() => retain(p.attachment)}>
                  Reattach
                </Button>
              )}
            </div>
          ))}
          <p className='text-muted-foreground'>
            Choose a folder that matches this Working Tree or an empty one to download its files. Import other
            folders first.
          </p>
          <label className='flex items-start gap-2'>
            <input
              type='checkbox'
              className='mt-1'
              checked={include}
              onChange={(e) => select(e.target.checked)}
              disabled={pending}
            />
            Include untracked files from the original Git import
          </label>
          {imported && (
            <Button
              disabled={pending}
              onClick={() => void apply({ kind: 'syncImport', approval: imported.approval, include })}
            >
              Preview imported folder
            </Button>
          )}
          <Button
            variant={imported ? 'outline' : 'default'}
            disabled={pending}
            onClick={() => void apply({ kind: 'chooseSync', include })}
          >
            Choose folder
          </Button>
        </>
      ) : error ? (
        <Button
          disabled={pending}
          variant='outline'
          onClick={() => void apply({ kind: 'sync', command: { kind: 'status' } })}
        >
          Check again
        </Button>
      ) : (
        <Spinner />
      )}
    </div>
  );
}
