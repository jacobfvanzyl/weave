import { useEffect, useRef, useState } from 'react';
import type { GitAction, GitLine, GitResult, GitReview } from '../../../protocol/thread/v2';
import type { ProjectDirectory } from '@/host/cloud-projects';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { FileRows, fileSize, type PanelProps } from './project-import';

type Status = Extract<GitResult, { kind: 'status' }>;
type Preview = Extract<GitResult, { kind: 'review' }>;
type Diff = Extract<GitResult, { kind: 'diff' }>;
type Done = Extract<GitResult, { kind: 'done' }>;
type Form = 'github' | 'commit' | 'branch';
const labels = {
  github: 'Import from GitHub',
  branch: 'Create branch',
  switch: 'Switch branch',
  commit: 'Commit locally',
  push: 'Push to GitHub',
  pull: 'Pull changes',
};
const verbs = {
  add: 'Add',
  replace: 'Replace',
  delete: 'Delete',
  mode: 'Mode',
  keep: 'Keep',
  exclude: 'Exclude',
};
const short = (oid: string | null) => (oid ? oid.slice(0, 10) : 'No commit');
const style =
  'h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm pointer-coarse:h-11';

function Details({ review: r }: { review: GitReview }) {
  return (
    <div className='grid min-w-0 gap-2 text-sm wrap-anywhere'>
      <h3 className='font-medium'>{labels[r.intent]}</h3>
      <dl className='grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border p-3 text-xs'>
        {r.repository && (
          <>
            <dt className='text-muted-foreground'>GitHub</dt>
            <dd>{r.repository}</dd>
          </>
        )}
        <dt className='text-muted-foreground'>Branch</dt>
        <dd className='font-mono'>{r.branch}</dd>
        <dt className='text-muted-foreground'>Working Tree</dt>
        <dd>Revision {r.base.revision}</dd>
        {r.current && (
          <>
            <dt className='text-muted-foreground'>
              {r.intent === 'push' ? 'Remote head' : 'Current commit'}
            </dt>
            <dd className='select-text font-mono'>{r.current}</dd>
          </>
        )}
        {r.target && (
          <>
            <dt className='text-muted-foreground'>
              {r.intent === 'push' ? 'Publish commit' : 'Target commit'}
            </dt>
            <dd className='select-text font-mono'>{r.target}</dd>
          </>
        )}
        {r.author && (
          <>
            <dt className='text-muted-foreground'>Author</dt>
            <dd>
              {r.author} &lt;{r.email}&gt;
            </dd>
          </>
        )}
      </dl>
      <p className='whitespace-pre-wrap'>{r.message}</p>
      {r.intent === 'push' && (
        <p className='text-xs font-medium'>
          This will publish {r.commits} local {r.commits === 1 ? 'commit' : 'commits'} to GitHub. The list
          includes intermediate changes.
        </p>
      )}
      {r.intent !== 'branch' && (
        <p className='text-xs tabular-nums'>
          Add {r.additions} · Replace {r.replacements} · Delete {r.deletions} · Keep {r.kept} · Exclude{' '}
          {r.excluded} · {fileSize(r.bytes)}
        </p>
      )}
    </div>
  );
}
function Pages({
  offset,
  next,
  load,
  busy,
}: {
  offset: number;
  next: number | null;
  load(n: number): void;
  busy: boolean;
}) {
  if (!offset && next === null) return null;
  return (
    <div className='flex flex-wrap items-center justify-between gap-2'>
      <Button
        size='sm'
        disabled={!offset || busy}
        variant='outline'
        onClick={() => load(Math.max(0, offset - 80))}
      >
        Previous
      </Button>
      <span className='text-xs text-muted-foreground'>From file {offset + 1}</span>
      <Button
        size='sm'
        disabled={next === null || busy}
        variant='outline'
        onClick={() => next !== null && load(next)}
      >
        Next
      </Button>
    </div>
  );
}

type Props = PanelProps & { repository: Pick<ProjectDirectory, 'git'>; importing: boolean };
export function ProjectGit({ project, repository, importing, busy, wait, onFiles, onDone }: Props) {
  const [status, setStatus] = useState<Status>();
  const [preview, show] = useState<Preview>();
  const [running, started] = useState(false);
  const [progress, advance] = useState('');
  const [offset, page] = useState(0);
  const [patch, inspect] = useState<Diff>();
  const [done, finish] = useState<Done>();
  const [form, edit] = useState<Form | undefined>(importing ? 'github' : undefined);
  const [repo, remote] = useState('');
  const [branch, name] = useState('');
  const [link, keep] = useState(false);
  const [message, describe] = useState('');
  const [author, who] = useState('');
  const [email, mail] = useState('');
  const [error, report] = useState('');
  const version = useRef(0);
  const pause = useRef(false);
  const summary = status?.summary;
  const send = (action: GitAction) => repository.git(project.id, action);
  async function load(action: GitAction) {
    const id = ++version.current;
    wait(true);
    report('');
    pause.current = false;
    try {
      let reply = await send(action);
      if (id !== version.current) return;
      let prev = '';
      while (reply.kind === 'progress') {
        if (action.kind !== 'apply' || reply.approval !== action.approval)
          throw Error('Unexpected Git operation.');
        const label = reply.phase + ' · ' + reply.completed + ' of ' + reply.total;
        if (label === prev) throw Error('Transfer paused. Check your connection and resume this review.');
        if (pause.current) {
          advance('Paused. Resume from this review.');
          return;
        }
        prev = label;
        advance(label);
        reply = await send(action);
        if (id !== version.current) return;
      }
      advance('');
      switch (reply.kind) {
        case 'status':
          if (action.kind !== 'status') throw Error('Unexpected Git response.');
          setStatus(reply);
          page(action.offset ?? 0);
          if (!action.offset) {
            if (!reply.summary.linked && reply.summary.branch.head) keep(true);
            who(reply.summary.author ?? '');
            mail(reply.summary.email ?? '');
            remote(reply.summary.repository ?? '');
          }
          break;
        case 'review':
          page(action.kind === 'review' ? action.offset : 0);
          show(reply);
          break;
        case 'diff':
          inspect(reply);
          break;
        case 'done':
          finish(reply);
          started(false);
          show(undefined);
          edit(undefined);
          describe('');
          name('');
          keep(false);
          break;
        case 'abandoned':
          started(false);
          show(undefined);
          edit(undefined);
          name('');
          await load({ kind: 'status' });
          break;
        case 'refused':
          throw Error(reply.reason);
      }
    } catch (e) {
      if (id === version.current) {
        advance('');
        report(e instanceof Error ? e.message : 'Check this operation before retrying.');
      }
    } finally {
      if (id === version.current) wait(false);
    }
  }
  useEffect(() => {
    void load({ kind: 'status' });
    return () => {
      version.current++;
    };
    // A new Project mounts an independent panel.
  }, [project.id, repository]);

  function toggle(next?: Form) {
    edit(next);
    name('');
    keep(next === 'github' && !summary?.linked && !!summary?.branch.head);
    report('');
    page(0);
    inspect(undefined);
  }
  const viewStatus = () => {
    finish(undefined);
    toggle();
    void load({ kind: 'status' });
  };
  const back = (
    <Button type='button' variant='outline' disabled={busy} onClick={viewStatus}>
      Git status
    </Button>
  );
  let content;
  if (done)
    content = (
      <div className='grid min-w-0 gap-3'>
        <p role='status' className='font-medium'>
          {
            {
              github: 'GitHub repository linked',
              branch: 'Branch created',
              commit: 'Committed locally',
              push: 'Published to GitHub',
              switch: 'Branch switched',
              pull: 'Changes pulled',
            }[done.intent]
          }
        </p>
        <p className='text-xs text-muted-foreground wrap-anywhere'>
          {done.branch} · {short(done.head)} · Working Tree revision {done.base.revision}
        </p>
        <div className='flex flex-wrap gap-2'>
          <Button onClick={onFiles}>Open files</Button>
          {back}
          <Button variant='ghost' onClick={onDone}>
            Back to Project
          </Button>
        </div>
      </div>
    );
  else if (preview) {
    const r = preview.review;
    const label = r.intent === 'github' && r.keepLocal ? 'Link and keep files' : labels[r.intent];
    content = (
      <div className='grid min-w-0 gap-3'>
        <Details review={r} />
        {!!preview.entries.length && (
          <FileRows
            rows={preview.entries.map((f) => ({
              ...f,
              action: (f.commit ? short(f.commit) + ' · ' : '') + verbs[f.action],
            }))}
          />
        )}
        <Pages
          offset={offset}
          next={preview.next}
          busy={busy}
          load={(offset) => void load({ kind: 'review', approval: r.approval, offset })}
        />
        {progress && (
          <p className='text-xs text-muted-foreground' role='status'>
            {progress}
          </p>
        )}
        <div className='flex flex-wrap gap-2'>
          <Button
            busy={busy}
            disabled={busy}
            onClick={() => {
              started(true);
              advance('Preparing…');
              void load({ kind: 'apply', approval: r.approval });
            }}
          >
            {running ? 'Resume · ' + label : label}
          </Button>
          {busy && running ? (
            <Button
              variant='outline'
              onClick={() => {
                pause.current = true;
                advance('Pausing after this step…');
              }}
            >
              Pause
            </Button>
          ) : (
            <Button
              variant='outline'
              disabled={busy}
              onClick={() =>
                running
                  ? void load({ kind: 'abandon', approval: r.approval })
                  : (report(''), show(undefined), page(0))
              }
            >
              {running ? 'Discard preparation' : 'Cancel'}
            </Button>
          )}
        </div>
      </div>
    );
  } else if (patch)
    content = (
      <div className='grid min-w-0 gap-3'>
        <h3 className='font-mono text-xs wrap-anywhere'>{patch.path}</h3>
        {patch.binary || patch.limited ? (
          <p>
            {patch.binary ? 'Binary file.' : 'Too large for an inline diff.'} Review this file from Files.
          </p>
        ) : (
          <pre className='max-h-80 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs'>
            {patch.patch.split('\n').map((s, i) => (
              <span
                key={i}
                className={s.startsWith('+') ? 'bg-emerald-500/15' : s.startsWith('-') ? 'bg-red-500/15' : ''}
              >
                {s + '\n'}
              </span>
            ))}
          </pre>
        )}
        {back}
      </div>
    );
  else if (!status || !summary) content = busy ? <p role='status'>Reading Git status…</p> : back;
  else if (summary.pending)
    content = (
      <div className='grid gap-3'>
        <p>There is an unfinished Git operation. Inspect the original review to resume or discard it.</p>
        <Button
          busy={busy}
          onClick={() => {
            started(true);
            void load({ kind: 'review', approval: summary.pending!, offset: 0 });
          }}
        >
          Inspect pending review
        </Button>
      </div>
    );
  else {
    const revision = summary.base.revisionId;
    if (form === 'github')
      content = (
        <form
          className='grid min-w-0 gap-3'
          onSubmit={(e) => {
            e.preventDefault();
            void load({
              kind: 'github',
              repository: repo.trim(),
              branch: branch.trim() || null,
              keepLocal: link,
            });
          }}
        >
          <label className='grid gap-1.5'>
            GitHub repository
            <Input
              autoFocus
              disabled={busy || !!summary.repository}
              placeholder='owner/repository'
              autoCapitalize='none'
              autoCorrect='off'
              spellCheck={false}
              value={repo}
              onChange={(e) => remote(e.target.value)}
              required
            />
          </label>
          <label className='grid gap-1.5'>
            Branch
            <Input
              disabled={busy}
              placeholder='Default branch'
              autoCapitalize='none'
              autoCorrect='off'
              spellCheck={false}
              value={branch}
              onChange={(e) => name(e.target.value)}
            />
          </label>
          {!summary.linked && (!!summary.changes || !!summary.branch.head) && (
            <label className='flex items-center gap-2'>
              <input
                type='checkbox'
                disabled={busy || !!summary.branch.head}
                checked={link}
                onChange={(e) => keep(e.target.checked)}
              />
              Keep the current files and use GitHub as the baseline
            </label>
          )}
          <p className='text-xs text-muted-foreground wrap-anywhere'>
            {summary.access === 'local'
              ? 'Public repositories are available directly. Private repositories need a scoped grant from the owner terminal.'
              : 'Project access · ' + summary.access}{' '}
            <span className='select-text font-mono'>{project.id}</span>
          </p>
          <div className='flex flex-wrap gap-2'>
            <Button busy={busy} type='submit' disabled={!repo.trim() || busy}>
              Preview GitHub
            </Button>
            {back}
          </div>
        </form>
      );
    else if (form === 'commit')
      content = (
        <form
          className='grid gap-3'
          onSubmit={(e) => {
            e.preventDefault();
            void load({
              kind: 'commit',
              revision,
              message: message.trim(),
              author: author.trim(),
              email: email.trim(),
            });
          }}
        >
          <label className='grid gap-1.5'>
            Commit message
            <Input
              required
              autoFocus
              maxLength={4096}
              disabled={busy}
              value={message}
              onChange={(e) => describe(e.target.value)}
            />
          </label>
          <label className='grid gap-1.5'>
            Author name
            <Input
              required
              disabled={busy}
              maxLength={100}
              value={author}
              onChange={(e) => who(e.target.value)}
            />
          </label>
          <label className='grid gap-1.5'>
            Author email
            <Input
              required
              type='email'
              autoCapitalize='none'
              autoCorrect='off'
              disabled={busy}
              value={email}
              onChange={(e) => mail(e.target.value)}
            />
          </label>
          <p className='text-xs text-muted-foreground'>
            The commit includes all changes and this author identity. It stays in Weave until an approved
            push.
          </p>
          <div className='flex flex-wrap gap-2'>
            <Button busy={busy} type='submit'>
              Review commit
            </Button>
            {back}
          </div>
        </form>
      );
    else if (form === 'branch')
      content = (
        <form
          className='grid gap-3'
          onSubmit={(e) => {
            e.preventDefault();
            void load({ kind: 'branch', name: branch.trim(), revision });
          }}
        >
          <label className='grid gap-1.5'>
            New branch name
            <Input
              required
              autoFocus
              value={branch}
              spellCheck={false}
              autoCapitalize='none'
              autoCorrect='off'
              disabled={busy}
              onChange={(e) => name(e.target.value)}
            />
          </label>
          <div className='flex flex-wrap gap-2'>
            <Button busy={busy} type='submit'>
              Review branch
            </Button>
            {back}
          </div>
        </form>
      );
    else
      content = (
        <div className='grid min-w-0 gap-3'>
          <div className='flex min-w-0 items-center justify-between gap-2'>
            <div className='grid min-w-0 gap-1'>
              <h3 className='truncate font-medium'>{summary.repository ?? 'Local Git history'}</h3>
              <p className='text-xs text-muted-foreground'>
                {short(summary.branch.head)} · {summary.ahead} unpublished · Revision {summary.base.revision}
              </p>
            </div>
            <Button size='sm' variant='outline' busy={busy} onClick={viewStatus}>
              Refresh
            </Button>
          </div>
          <div className='flex items-end gap-2'>
            <label className='grid min-w-0 grow gap-1.5 text-xs text-muted-foreground'>
              Local branch
              <select
                className={style}
                value={summary.branch.name}
                disabled={busy || !!summary.changes}
                onChange={(e) => void load({ kind: 'switch', name: e.target.value, revision })}
              >
                {summary.branches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            <Button variant='outline' disabled={busy} onClick={() => toggle('branch')}>
              New branch
            </Button>
          </div>
          <div className='flex flex-wrap gap-2'>
            <Button disabled={busy || !summary.changes} onClick={() => toggle('commit')}>
              Commit
            </Button>
            {summary.linked && summary.branch.head ? (
              <>
                <Button
                  variant='outline'
                  disabled={busy || !!summary.changes || !summary.branch.upstream || !!summary.ahead}
                  onClick={() => void load({ kind: 'pull', revision })}
                >
                  Pull
                </Button>
                <Button
                  variant='outline'
                  disabled={busy || !!summary.changes || summary.branch.upstream === summary.branch.head}
                  onClick={() => void load({ kind: 'push', revision })}
                >
                  Review push
                </Button>
              </>
            ) : (
              !summary.linked && (
                <Button variant='outline' disabled={busy} onClick={() => toggle('github')}>
                  Link GitHub
                </Button>
              )
            )}
          </div>
          {summary.linked && summary.access !== 'write' && (
            <p className='text-xs text-muted-foreground'>
              GitHub access · {summary.access}. Publishing needs a write grant for this repository.
            </p>
          )}
          <p className='text-xs text-muted-foreground'>
            {summary.changes
              ? summary.changes + ' changes · Commit before switching or updating the remote.'
              : 'Working Tree is clean.'}
          </p>
          {!!status.entries.length && (
            <div className='grid max-h-60 gap-1 overflow-auto'>
              {status.entries.map((f: GitLine) => (
                <Button
                  className='min-w-0 justify-start text-xs pointer-coarse:h-11'
                  variant='ghost'
                  key={f.path}
                  disabled={busy}
                  onClick={() =>
                    void load({ kind: 'diff', path: f.path, revision, head: summary.branch.head })
                  }
                >
                  <span className='text-muted-foreground'>{verbs[f.action]}</span>
                  <bdi className='truncate font-mono'>{f.path}</bdi>
                </Button>
              ))}
            </div>
          )}
          <Pages
            offset={offset}
            next={status.next}
            busy={busy}
            load={(offset) => void load({ kind: 'status', offset, revision })}
          />
        </div>
      );
  }
  return (
    <div className='grid min-w-0 gap-3 text-sm'>
      {error && (
        <p role='alert' className='text-destructive wrap-anywhere'>
          {error}
        </p>
      )}
      {content}
    </div>
  );
}
