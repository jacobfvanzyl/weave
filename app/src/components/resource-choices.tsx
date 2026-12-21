import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ComputerIcon, Folder01Icon, Layers01Icon } from '@hugeicons/core-free-icons';
import type {
  NativeThreads,
  NativeView,
  ResourceChoices,
  ResourceOption,
  State,
} from '@/host/native-threads';
import type { HostedTree } from '@/host/cloud-projects';
import type { Tree } from '@/host/thread-resources';
import { NativeSelect } from './fields';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';

const treeKey = (o: ResourceOption) => JSON.stringify([o.tree, o.directory]);
const environmentKey = (o: ResourceOption) => JSON.stringify([o.environment, o.version, o.profile]);
const label = (o: ResourceOption) => o.label + (o.directory ? ' / ' + o.directory : '');
const environment = (o: ResourceOption) =>
  !o.profile ? 'Files only' : o.environment + (o.profile === o.environment ? '' : ' · ' + o.profile);
const machine = (o: ResourceOption) => o.computer ?? 'Automatic';
const distinct = (options: ResourceOption[], by: (o: ResourceOption) => string) =>
  options.filter((o, i) => options.findIndex((p) => by(o) === by(p)) === i);

export function choiceLabel(menu?: ResourceChoices, named = false) {
  const o = menu?.options.find((row) => row.id === menu.selected);
  if (!o) return menu?.source === 'unavailable' ? 'Unavailable' : 'Resources';
  if (named && !o.profile && menu?.source === 'default') return o.label + ' · Choose per command';
  return o.label + ' · ' + (o.profile ? o.environment + ' · ' + machine(o) : 'Files only');
}

// Pick only complete options returned by the authority. Changing a parent
// drops an incompatible choice, with no guessed IDs or provider names.
export function ResourceFields({
  menu,
  choice,
  perCommand = false,
  more,
  select,
  disabled,
}: {
  menu: ResourceChoices;
  choice?: string | null;
  perCommand?: boolean;
  more?: { trees: HostedTree[]; select(id: string): void };
  select(id: string): void;
  disabled: boolean;
}) {
  const options = menu.options;
  const selected = options.find((o) => o.id === choice);
  const trees = distinct(options, treeKey);
  const tree = options.filter((o) => selected && treeKey(o) === treeKey(selected));
  const environments = distinct(tree, environmentKey);
  const computers = tree.filter((o) => selected && environmentKey(o) === environmentKey(selected));
  const field = (
    name: string,
    icon: typeof Folder01Icon,
    rows: ResourceOption[],
    value: string,
    display: (o: ResourceOption) => string,
    match: (o: ResourceOption) => string,
    change: (o: ResourceOption) => void,
  ) => (
    <label className='grid min-w-0 gap-1.5 text-sm'>
      <span className='flex items-center gap-1.5 font-medium'>
        <HugeiconsIcon icon={icon} aria-hidden className='size-4 text-muted-foreground' />
        {name}
      </span>
      <NativeSelect
        aria-label={name}
        value={value}
        onChange={(event) => {
          const next = rows.find((o) => match(o) === event.target.value);
          if (next) change(next);
          else if (rows === trees && more?.trees.some((t) => t.id === event.target.value))
            more.select(event.target.value);
        }}
        disabled={disabled || !rows.length}
      >
        {!value && (
          <option disabled value=''>
            Choose {name}
          </option>
        )}
        {rows.map((o) => (
          <option key={o.id} value={match(o)}>
            {display(o)}
          </option>
        ))}
        {rows === trees && !!more?.trees.length && (
          <optgroup label='More Working Trees'>
            {more.trees.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {t.id.slice(-8)}
              </option>
            ))}
          </optgroup>
        )}
      </NativeSelect>
    </label>
  );
  const prefer = (rows: ResourceOption[]) =>
    rows.find((o) => o.id === menu.inherited) ?? rows.find((o) => !o.computer) ?? rows[0];
  if (!trees.length)
    return (
      <p role='status' className='text-sm text-muted-foreground'>
        No resources available for this work.
      </p>
    );
  return (
    <div className='grid min-w-0 gap-3'>
      {field(
        'Working Tree',
        Folder01Icon,
        trees,
        selected ? treeKey(selected) : '',
        (o) => (trees.some((t) => t !== o && label(t) === label(o)) ? label(o) + ' · ' + o.tree : label(o)),
        treeKey,
        (o) => select(prefer(options.filter((t) => treeKey(t) === treeKey(o))).id),
      )}
      {selected && (
        <>
          {field(
            'Environment',
            Layers01Icon,
            environments,
            environmentKey(selected),
            (o) =>
              perCommand && !o.profile
                ? 'Choose per command'
                : environments.some((e) => e !== o && environment(e) === environment(o))
                  ? environment(o) + ' · ' + o.version?.slice(-8)
                  : environment(o),
            environmentKey,
            (o) => select(prefer(tree.filter((t) => environmentKey(o) === environmentKey(t))).id),
          )}
          {selected.profile &&
            field(
              'Computer',
              ComputerIcon,
              computers,
              selected.id,
              machine,
              (o) => o.id,
              (o) => select(o.id),
            )}
          <div className='space-y-2 text-xs/relaxed text-muted-foreground'>
            <p>
              {!selected.profile
                ? perCommand
                  ? 'Pi asks to run each command on a named Computer. Pin files only to disable commands for this Thread.'
                  : 'Read and edit files without starting a Computer. Shell commands are disabled.'
                : !selected.computer
                  ? 'Weave chooses a compatible Computer when a command needs one. Review the target before it runs.'
                  : 'Commands use this Computer only. An offline Computer stays selected.'}
            </p>
            <details>
              <summary className='w-fit cursor-pointer font-medium'>Resource details</summary>
              <dl className='mt-1.5 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-muted/60 p-2.5 wrap-anywhere'>
                <dt>Tree ID</dt>
                <dd className='font-mono'>{selected.tree}</dd>
                <dt>Directory</dt>
                <dd className='font-mono'>/{selected.directory}</dd>
                {selected.profile && (
                  <>
                    <dt>Profile</dt>
                    <dd>{selected.profile}</dd>
                    <dt>Version</dt>
                    <dd className='font-mono'>{selected.version}</dd>
                  </>
                )}
              </dl>
            </details>
          </div>
        </>
      )}
    </div>
  );
}

type Read = { menu?: ResourceChoices; tree?: Tree; failed?: boolean };
export function useThreadResources(
  client: NativeThreads,
  view: NativeView,
  state: State | undefined,
  enabled: boolean,
) {
  const [read, set] = useState<Read>({});
  const [attempt, retry] = useState(0);
  const last = useRef<Read>({});
  const home = JSON.stringify([state?.head.generation, state?.home, state?.template, state?.closed]);
  const head = state?.head.entryId;
  useEffect(() => {
    set((last.current = {}));
  }, [home, view]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    async function load() {
      const chooser = await client.supportsResourceChoices();
      if (!live) return;
      const result = chooser ? await view.resource({ kind: 'resources' }) : undefined;
      if (!live) return;
      const menu = result?.kind === 'resources' ? result.choices : undefined;
      if (chooser && !menu) throw Error('Unexpected resource reply');
      // A private change advances the journal head. A public turn can
      // advance it many times without changing the owner's selection.
      if (last.current.tree && menu?.revision === last.current.menu?.revision) return;
      const response = await view.resource({ kind: 'tree', expected: menu?.revision }).catch(() => undefined);
      if (live) set((last.current = { menu, tree: response?.kind === 'tree' ? response : undefined }));
    }
    // Coalesce bursts of commits without delaying the initial read.
    const timer = setTimeout(
      () => {
        void load().catch(() => {
          if (live) set((last.current = { failed: true }));
        });
      },
      last.current.menu ? 100 : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, view, enabled, home, head, attempt]);
  return { ...read, refresh: () => retry((n) => n + 1) };
}

export function ThreadResources({
  menu: initial,
  library,
  home,
  named = false,
  pending,
  disabled,
  close,
  apply,
  retry,
}: {
  menu?: ResourceChoices;
  library?: { trees: Map<string, HostedTree>; load(tree: string): Promise<ResourceChoices> };
  named?: boolean;
  home?: string | null;
  pending: boolean;
  disabled: boolean;
  close(): void;
  apply(choice: string, expected: string, tree?: string): void;
  retry(): void;
}) {
  // A large catalog can exceed the resource frame. Resolve an omitted
  // tree through this Thread and submit the exact page the owner reviewed.
  const [focused, focus] = useState<{ source: string; tree: string; menu: ResourceChoices }>();
  const [loading, wait] = useState(false);
  const [unavailable, fail] = useState(false);
  const page = initial && focused?.source === initial.revision ? focused : undefined;
  const menu = page?.menu ?? initial;
  const [edit, choose] = useState<{ revision: string; id: string }>();
  const known = new Set(menu?.options.map((o) => o.tree));
  const more = library && {
    trees: [...library.trees.values()].filter((t) => !known.has(t.id)),
    select: async (tree: string) => {
      if (loading || !initial || disabled) return;
      wait(true);
      fail(false);
      try {
        const result = await library.load(tree);
        const option =
          result.options.find((o) => o.tree === tree && !o.profile) ??
          result.options.find((o) => o.tree === tree);
        if (
          !option ||
          result.selected !== initial.selected ||
          result.inherited !== initial.inherited ||
          result.source !== initial.source
        )
          throw Error('Working Tree unavailable.');
        focus({ source: initial.revision, menu: result, tree });
        choose({ revision: result.revision, id: option.id });
      } catch {
        fail(true);
        retry();
      } finally {
        wait(false);
      }
    },
  };
  const stale = !!edit && edit.revision !== menu?.revision;
  const reset = !stale && edit?.id === 'inherit';
  const choice = !edit || stale ? menu?.selected : reset ? menu?.inherited : edit.id;
  const defaults = home ? 'Session defaults' : 'Personal defaults';
  const inherited =
    reset || ((!edit || stale) && menu?.source !== 'thread' && menu?.source !== 'unavailable');
  const pin = !edit && inherited && choice;
  const perCommand = !!(
    named &&
    inherited &&
    !home &&
    menu?.options.some((o) => !o.profile && o.id === choice)
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className='max-h-[88dvh] overflow-y-auto sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>Thread resources</DialogTitle>
          <DialogDescription>
            Changes apply on every device. Selecting a Computer doesn’t start it or move running commands.
          </DialogDescription>
        </DialogHeader>
        {pending && (
          <p role='status' className='rounded-lg bg-muted px-3 py-2 text-sm'>
            The pending request keeps its original target.
          </p>
        )}
        {menu ? (
          <>
            <div className='flex min-h-7 items-center justify-between gap-2 text-xs text-muted-foreground'>
              <span>{inherited ? defaults : 'This Thread'}</span>
              {!reset && (menu.source === 'thread' || menu.source === 'unavailable' || edit) && (
                <Button
                  variant='ghost'
                  disabled={disabled || loading}
                  onClick={() => {
                    fail(false);
                    choose({ revision: menu.revision, id: 'inherit' });
                  }}
                >
                  {menu.inherited
                    ? home
                      ? 'Use Session defaults'
                      : 'Use personal defaults'
                    : 'Clear selection'}
                </Button>
              )}
            </div>
            {stale && (
              <p role='alert' className='text-sm text-destructive'>
                Resources changed. Review the new choices before applying.
              </p>
            )}
            {menu.source === 'unavailable' && !edit && (
              <p role='alert' className='text-sm text-destructive'>
                The previous selection is unavailable. Choose another target.
              </p>
            )}
            {reset && !choice && (
              <p className='text-sm text-muted-foreground'>
                No default is available. Work that needs a Working Tree will wait for a selection.
              </p>
            )}
            {unavailable && (
              <p role='alert' className='text-sm text-destructive'>
                That Working Tree is unavailable. Choose again.
              </p>
            )}
            {loading && (
              <p role='status' className='text-sm'>
                Checking Working Tree…
              </p>
            )}
            <ResourceFields
              more={more}
              menu={menu}
              choice={choice}
              perCommand={perCommand}
              disabled={disabled || loading}
              select={(id) => {
                fail(false);
                choose({ revision: menu.revision, id });
              }}
            />
          </>
        ) : (
          <div className='flex items-center justify-between gap-3 text-sm'>
            Resources unavailable.{' '}
            <Button disabled={disabled} variant='outline' onClick={retry}>
              Retry
            </Button>
          </div>
        )}
        <div className='flex justify-end gap-2'>
          <Button variant='outline' onClick={close}>
            Cancel
          </Button>
          <Button
            disabled={disabled || !menu || loading || unavailable || stale || (!edit && !pin)}
            onClick={() => {
              if (edit && !stale && page) apply(edit.id, edit.revision, page.tree);
              else if (edit && !stale) apply(edit.id, edit.revision);
              else if (pin && menu) apply(pin, menu.revision);
            }}
          >
            {pin ? (perCommand ? 'Pin files only' : 'Pin to Thread') : 'Apply to Thread'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
