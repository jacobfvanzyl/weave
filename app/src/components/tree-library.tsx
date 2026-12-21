import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, Folder01Icon, RefreshIcon } from '@hugeicons/core-free-icons';
import type { Base, HostedTree, Library, ProjectDirectory, TreeGroup } from '@/host/cloud-projects';
import { Button } from './ui/button';
import { Input } from './ui/input';

export const selectStyle =
  'h-9 w-full min-w-0 truncate rounded-lg border border-input bg-background px-2 text-sm font-normal text-foreground pointer-coarse:h-11';

export function groups(library: Library) {
  const sections = new Map<string | null, HostedTree[]>([[null, []]]);
  for (const id of library.groups.keys()) sections.set(id, []);
  for (const t of library.trees.values()) sections.get(t.project)?.push(t);
  return Array.from(sections, ([id, trees]) => ({
    group: id ? library.groups.get(id) : undefined,
    trees,
  }));
}

function differentNames<T extends { name: string; id: string }>(entries: T[]) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of entries) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  return (t: T) => (duplicates.has(t.name) ? t.name + ' · ' + t.id.slice(-8) : t.name);
}

export function TreeOptions({ library }: { library: Library }) {
  const label = differentNames([...library.trees.values()]);
  const groupLabel = differentNames([...library.groups.values()]);
  return groups(library).map(
    ({ group, trees }) =>
      trees.length > 0 && (
        <optgroup key={group?.id ?? ''} label={group ? groupLabel(group) : 'No Project'}>
          {trees.map((t) => (
            <option key={t.id} value={t.id}>
              {label(t)}
            </option>
          ))}
        </optgroup>
      ),
  );
}

export function Membership({
  library,
  value,
  choose,
  disabled,
}: {
  library: Library;
  value: string;
  choose(id: string): void;
  disabled: boolean;
}) {
  const list = [...library.groups.values()];
  const label = differentNames(list);
  return (
    <label className='grid min-w-0 gap-1.5 text-sm'>
      Project (optional)
      <select
        className={selectStyle}
        value={value}
        onChange={(e) => choose(e.target.value)}
        disabled={disabled}
      >
        <option value=''>No Project</option>
        {value && !library.groups.has(value) && (
          <option disabled value={value}>
            Project unavailable
          </option>
        )}
        {list.map((p) => (
          <option key={p.id} value={p.id}>
            {label(p)}
          </option>
        ))}
      </select>
    </label>
  );
}

export type Edit =
  | { kind: 'new' }
  | { kind: 'group'; group: TreeGroup }
  | { kind: 'rename' | 'move' | 'fork'; tree: HostedTree };

export function LibraryRows({
  selected,
  library,
  refresh,
  add,
  open,
  edit,
}: {
  library: Library;
  selected?: string;
  refresh(): void;
  add(project?: string): void;
  open(id: string): void;
  edit(action: Edit): void;
}) {
  const names = differentNames([...library.trees.values()]);
  const labels = differentNames([...library.groups.values()]);
  return (
    <>
      <div className='flex flex-wrap items-center gap-2'>
        <Button onClick={() => add(selected)}>
          <HugeiconsIcon icon={Add01Icon} />
          New Working Tree
        </Button>
        {!selected && (
          <Button onClick={() => edit({ kind: 'new' })} variant='outline'>
            New Project
          </Button>
        )}
        <Button
          className='ml-auto'
          variant='ghost'
          size='icon'
          aria-label='Refresh Working Trees'
          onClick={refresh}
        >
          <HugeiconsIcon icon={RefreshIcon} />
        </Button>
      </div>
      {groups(library)
        .filter(({ group }) => !selected || group?.id === selected)
        .map(
          ({ group, trees }) =>
            (group || trees.length > 0) && (
              <section key={group?.id ?? ''} className='grid min-w-0 gap-0.5 border-t pt-2'>
                <div className='flex min-w-0 items-center gap-2 px-1'>
                  <h3 className='mr-auto min-w-0 truncate text-xs font-medium text-muted-foreground'>
                    {group ? labels(group) : 'No Project'}
                  </h3>
                  {group && (
                    <>
                      <Button
                        variant='ghost'
                        size='sm'
                        aria-label={'Manage ' + group.name}
                        onClick={() => edit({ kind: 'group', group })}
                      >
                        Manage
                      </Button>
                      <Button
                        variant='ghost'
                        size='icon'
                        aria-label={'Add Working Tree to ' + group.name}
                        onClick={() => add(group.id)}
                      >
                        <HugeiconsIcon icon={Add01Icon} />
                      </Button>
                    </>
                  )}
                </div>
                {!trees.length && <p className='p-1 text-sm text-muted-foreground'>No Working Trees yet.</p>}
                {trees.map((t) => (
                  <Button
                    key={t.id}
                    variant='ghost'
                    className='h-10 min-w-0 justify-start px-2'
                    onClick={() => open(t.id)}
                  >
                    <HugeiconsIcon icon={Folder01Icon} />
                    <span className='truncate'>{names(t)}</span>
                  </Button>
                ))}
              </section>
            ),
        )}
    </>
  );
}

export function editTitle(action: Edit) {
  switch (action.kind) {
    case 'group':
      return 'Manage Project';
    case 'new':
      return 'New Project';
    case 'fork':
      return 'Fork Working Tree';
    case 'rename':
      return 'Rename Working Tree';
    case 'move':
      return 'Move Working Tree';
  }
}

export function LibraryEdit({
  library,
  directory,
  action,
  busy,
  wait,
  done,
}: {
  library: Library;
  directory: ProjectDirectory;
  action: Edit;
  busy: boolean;
  wait(value: boolean): void;
  done(id?: string): void;
}) {
  const tree = 'tree' in action ? action.tree : undefined;
  const group = action.kind === 'group' ? action.group : undefined;
  const [name, rename] = useState(
    group?.name ?? (tree ? (action.kind === 'fork' ? tree.name.slice(0, 74) + ' copy' : tree.name) : ''),
  );
  const [membership, choose] = useState(tree?.project ?? '');
  const [base, setBase] = useState<Base>();
  const [removing, remove] = useState(false);
  const [error, report] = useState('');
  const [refresh, retry] = useState(0);
  const attempt = useRef<{ intent: string; key: string }>(null);
  useEffect(() => {
    if (action.kind !== 'fork') return;
    let live = true;
    report('');
    void directory.head(action.tree.id).then(
      (value) => {
        if (live) setBase(value);
      },
      () => {
        if (live) report('Could not verify the source revision.');
      },
    );
    return () => {
      live = false;
    };
  }, [action, directory, refresh]);
  const clean = name.trim();
  const project = membership || null;
  const stale =
    (tree && tree.version !== library.trees.get(tree.id)?.version) ||
    (group && group.version !== library.groups.get(group.id)?.version);
  const disabled =
    !!stale ||
    (action.kind === 'move'
      ? project === tree?.project
      : !removing && (!clean || clean === (group?.name ?? tree?.name))) ||
    (action.kind === 'fork' && !base) ||
    (!!project && !library.groups.has(project));
  async function submit() {
    if (busy || disabled) return;
    wait(true);
    report('');
    // Keep the reviewed revision and metadata versions stable across retries.
    const intent = JSON.stringify({ action, clean, project, base, removing });
    if (attempt.current?.intent !== intent) attempt.current = { intent, key: crypto.randomUUID() };
    const key = attempt.current.key;
    try {
      if (group) {
        const fields = { key, project: group.id, expected: group.version };
        await directory.change(
          removing ? { kind: 'removeProject', ...fields } : { kind: 'renameProject', name: clean, ...fields },
        );
        done();
      } else if (action.kind === 'new') {
        await directory.change({ kind: 'createProject', key, name: clean });
        done();
      } else if (tree) {
        const fields = { key, tree: tree.id, expected: tree.version };
        const id = await directory.change(
          action.kind === 'move'
            ? { kind: 'organize', project, ...fields }
            : action.kind === 'fork'
              ? { kind: 'forkTree', key, name: clean, project, source: tree.id, ...base! }
              : { kind: 'renameTree', name: clean, ...fields },
        );
        done(id);
      }
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not confirm the change.');
    } finally {
      wait(false);
    }
  }
  return (
    <form
      className='grid min-w-0 gap-4'
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {tree && (
        <p className='min-w-0 text-sm wrap-anywhere'>
          {tree.name} <span className='select-text font-mono text-xs text-muted-foreground'>{tree.id}</span>
        </p>
      )}
      {action.kind === 'fork' && base && (
        <p className='text-sm'>
          Copy revision {base.revision} into an independent Working Tree. Threads stay with the original.
        </p>
      )}
      {action.kind === 'fork' && !base && !error && (
        <p role='status' className='text-sm'>
          Checking the current revision…
        </p>
      )}
      {removing ? (
        <p className='text-sm wrap-anywhere'>
          Remove “{group?.name}” from the list? Its Working Trees will appear under No Project. Files, access
          and Threads stay intact.
        </p>
      ) : (
        action.kind !== 'move' && (
          <label className='grid gap-1.5 text-sm'>
            {tree ? 'Working Tree name' : 'Project name'}
            <Input
              autoFocus
              required
              maxLength={80}
              disabled={busy}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
        )
      )}
      {(action.kind === 'move' || action.kind === 'fork') && (
        <Membership library={library} value={membership} choose={choose} disabled={busy} />
      )}
      {(error || stale) && (
        <p role='alert' className='text-sm text-destructive wrap-anywhere'>
          {stale ? 'This item changed. Go back and reopen it.' : error}
        </p>
      )}
      {action.kind === 'fork' && error && (
        <Button
          disabled={busy}
          variant='outline'
          type='button'
          onClick={() => {
            setBase(undefined);
            retry((n) => n + 1);
          }}
        >
          Check latest revision
        </Button>
      )}
      <div className='flex flex-wrap justify-between gap-2'>
        {group && (
          <Button
            type='button'
            disabled={busy}
            variant={removing ? 'outline' : 'ghost'}
            onClick={() => remove(!removing)}
          >
            {removing ? 'Cancel' : 'Remove Project…'}
          </Button>
        )}
        <Button
          busy={busy}
          disabled={disabled}
          className='ml-auto'
          type='submit'
          variant={removing ? 'destructive' : 'default'}
        >
          {removing
            ? 'Remove Project'
            : action.kind === 'new'
              ? 'Create Project'
              : action.kind === 'fork'
                ? 'Create fork'
                : action.kind === 'move'
                  ? 'Move Working Tree'
                  : 'Save name'}
        </Button>
      </div>
    </form>
  );
}
