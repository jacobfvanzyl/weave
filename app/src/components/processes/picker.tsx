import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowLeft01Icon,
  ComputerTerminal01Icon,
  RefreshIcon,
  ArrowRight01Icon,
  ComputerIcon,
} from '@hugeicons/core-free-icons';
import {
  CommandRefusal,
  processSelection,
  selectedProcess,
  type NativeThreads,
  type CommandAction,
  type CommandInfo,
  type NamedComputer,
  type TreeAttachment,
} from '@/host/native-threads';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Textarea } from '../ui/textarea';
import { Spinner } from '../ui/spinner';
import { StateMark, time } from './status';
import { ComputeReviews } from './reviews';
import type { CloudProject } from '@/host/cloud-projects';
import { useProjects } from '../cloud-projects';
import { cn } from '@/lib/utils';
type Props = {
  client: NativeThreads;
  project?: CloudProject;
  onPick(id: string): void;
  onClose(): void;
  visible?: Set<string>;
};

export function ProcessLauncher({
  client,
  selected,
  onOpen,
}: {
  client: NativeThreads;
  selected?: string;
  onOpen(key: string): void;
}) {
  const [open, show] = useState(false);
  return (
    <div className='px-2 py-1'>
      <button
        className='flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm hover:bg-accent aria-[current=page]:bg-sidebar-accent'
        aria-current={selectedProcess(selected) ? 'page' : undefined}
        onClick={() => show(true)}
      >
        <HugeiconsIcon icon={ComputerTerminal01Icon} className='size-4 text-muted-foreground' /> Computers
      </button>
      {open && (
        <ProcessPicker
          client={client}
          onClose={() => show(false)}
          onPick={(id) => {
            show(false);
            onOpen(processSelection(id));
          }}
        />
      )}
    </div>
  );
}

function activity(c: CommandInfo) {
  return ['queued', 'starting', 'running', 'publishing', 'stopping'].includes(c.state);
}

export function ProcessPicker({ client, visible, onPick, onClose, project }: Props) {
  const [chosen, choose] = useState<string>();
  const [machines, setMachines] = useState<NamedComputer[]>([]);
  const [history, setHistory] = useState<CommandInfo[]>([]);
  const [copies, setCopies] = useState<TreeAttachment[]>([]);
  const [more, older] = useState<number | null>(null);
  const [loading, load] = useState(true);
  const [saving, save] = useState(false);
  const [error, fail] = useState('');
  const [version, refresh] = useState(0);
  const [tree, setTree] = useState(project?.id ?? '');
  const projects = useProjects(client);
  const selected = machines.find((c) => c.id === chosen);
  const generation = useRef(0);
  const reload = () => refresh((n) => n + 1);

  useEffect(() => {
    const request = ++generation.current;
    load(true);
    fail('');
    if (client.service().projects) void client.projects.refresh().catch(() => {});
    void Promise.all([
      client.command({ kind: 'inventory' }),
      client.command({ kind: 'attachments' }),
      client.command({ kind: 'commands', computer: chosen }),
    ])
      .then(([inventory, mounts, page]) => {
        if (request !== generation.current) return;
        if (inventory.kind !== 'inventory' || mounts.kind !== 'attachments' || page.kind !== 'commands')
          throw Error('Invalid Computer inventory.');
        setMachines(inventory.computers);
        setCopies(mounts.attachments);
        setHistory(page.commands);
        older(page.before);
      })
      .catch((e) => {
        if (request === generation.current) fail(String(e));
      })
      .finally(() => {
        if (request === generation.current) load(false);
      });
    return () => {
      generation.current++;
    };
  }, [client, chosen, version]);
  async function next() {
    if (!more || loading) return;
    const request = generation.current;
    load(true);
    try {
      const page = await client.command({ kind: 'commands', computer: chosen, before: more });
      if (request !== generation.current || page.kind !== 'commands') return;
      setHistory((old) => old.concat(page.commands));
      older(page.before);
    } catch (e) {
      if (request === generation.current) fail(String(e));
    } finally {
      if (request === generation.current) load(false);
    }
  }
  const rows = history.filter((p) => !chosen || p.computer === chosen);
  const attached = copies.filter((a) => a.computer === chosen);
  const label = (id: string | null) =>
    !id
      ? 'Computer only'
      : id === 'working'
        ? (projects?.byId.get(id)?.name ?? 'Original Working Tree')
        : (projects?.byId.get(id)?.name ??
          copies.find((c) => c.tree === id)?.name ??
          (project?.id === id ? project.name : id));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className='flex max-h-[89dvh] min-w-0 flex-col gap-4 overflow-y-auto sm:max-w-lg'>
        <DialogHeader className='gap-1.5'>
          <div className='flex min-w-0 items-center gap-2 pr-7'>
            {chosen && (
              <Button
                variant='ghost'
                size='icon'
                aria-label='All Computers'
                disabled={saving}
                onClick={() => choose(undefined)}
              >
                <HugeiconsIcon icon={ArrowLeft01Icon} />
              </Button>
            )}
            <DialogTitle className='min-w-0 flex-1 truncate text-left'>{chosen ?? 'Computers'}</DialogTitle>
            <Button
              variant='ghost'
              size='icon'
              aria-label='Refresh Computers'
              disabled={loading || saving}
              onClick={reload}
            >
              {loading ? <Spinner aria-label='Loading Computers' /> : <HugeiconsIcon icon={RefreshIcon} />}
            </Button>
          </div>
          <DialogDescription className='text-left text-xs/relaxed'>
            {selected
              ? description(selected)
              : chosen
                ? 'Computer unavailable. Return to the list to choose a different one.'
                : project
                  ? 'Choose where to work on ' + project.name + '.'
                  : 'Choose a Computer to run a command or open a Terminal.'}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role='alert' className='text-sm text-destructive wrap-anywhere'>
            {error}
          </p>
        )}
        {!chosen ? (
          <div className='divide-y rounded-xl border bg-card'>
            {machines.map((c) => {
              const count = copies.filter((a) => a.computer === c.id).length;
              const running = rows.filter((p) => p.computer === c.id && activity(p)).length;
              return (
                <button
                  key={c.id}
                  className='flex w-full min-w-0 items-center gap-3 px-3 py-3 text-left first:rounded-t-xl last:rounded-b-xl hover:bg-muted/60'
                  onClick={() => choose(c.id)}
                >
                  <span className='relative flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted'>
                    <HugeiconsIcon icon={ComputerIcon} className='size-5' />
                    <span
                      className={cn(
                        'absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-card',
                        c.available ? 'bg-emerald-500' : 'bg-muted-foreground',
                      )}
                    />
                  </span>
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate text-sm font-medium'>{c.id}</span>
                    <span className='block truncate text-xs text-muted-foreground'>
                      {c.os} · {c.arch} {count > 0 && ' · ' + count + ' attached'}
                      {running > 0 && ' · ' + running + ' active'}
                    </span>
                  </span>
                  <span className='text-xs text-muted-foreground'>
                    {!c.available ? 'Offline' : c.managed ? 'On demand' : 'Online'}
                  </span>
                  <HugeiconsIcon icon={ArrowRight01Icon} className='size-4 text-muted-foreground' />
                </button>
              );
            })}
            {!machines.length && !loading && !error && (
              <p className='p-4 text-sm text-muted-foreground'>No Computers registered.</p>
            )}
          </div>
        ) : (
          selected && (
            <Launch
              key={selected.id}
              machine={selected}
              client={client}
              onPick={onPick}
              disabled={loading || !!error}
              tree={tree}
              setTree={setTree}
              attached={attached}
              choices={projects?.items ?? (project ? [project] : [])}
              busy={saving}
              save={save}
              reload={reload}
            />
          )
        )}
        {!chosen && <ComputeReviews client={client} onDecision={reload} />}
        {rows.length > 0 && (
          <section aria-label='Command activity' className='grid min-w-0 gap-1'>
            <h3 className='text-xs font-medium text-muted-foreground'>Recent commands</h3>
            {rows.map((c) => (
              <button
                key={c.id}
                disabled={visible?.has(c.id)}
                title={c.id}
                className='flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-muted/50 disabled:opacity-60'
                onClick={() => onPick(c.id)}
              >
                <HugeiconsIcon
                  icon={ComputerTerminal01Icon}
                  className='size-4 shrink-0 text-muted-foreground'
                />
                <span className='min-w-0 flex-1'>
                  <span className='block truncate text-sm font-medium'>{c.name}</span>
                  <span className='block truncate text-xs text-muted-foreground'>
                    {!chosen && c.computer + ' · '}
                    {label(c.tree)} · {time(c.createdAt)}
                  </span>
                </span>
                {visible?.has(c.id) ? <span className='text-xs'>In Session</span> : <StateMark info={c} />}
              </button>
            ))}
          </section>
        )}
        {more && (
          <Button variant='ghost' disabled={loading || saving} onClick={() => void next()}>
            Older commands
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}

function description(c: NamedComputer) {
  if (!c.available) return 'This Computer is offline. Saved output is still available.';
  return c.managed
    ? 'Wakes on demand and stops when idle. ' +
        (c.limitCents != null
          ? '$' + (c.limitCents / 100).toFixed(2) + ' monthly limit, plus storage and metering lag.'
          : '')
    : 'Commands run as your OS account and can access files outside the Working Tree.';
}
type LaunchProps = {
  machine: NamedComputer;
  client: NativeThreads;
  tree: string;
  setTree(t: string): void;
  choices: CloudProject[];
  attached: TreeAttachment[];
  busy: boolean;
  disabled: boolean;
  save(x: boolean): void;
  reload(): void;
  onPick(id: string): void;
};
type Operation = Extract<CommandAction, { kind: 'exec' | 'attach' | 'detach' }>;
function Launch({
  machine,
  client,
  tree,
  setTree,
  choices,
  attached,
  busy,
  disabled,
  save,
  reload,
  onPick,
}: LaunchProps) {
  const [command, setCommand] = useState('');
  const [pty, setPty] = useState(false);
  const [pending, setPending] = useState<Operation>();
  const [error, fail] = useState('');
  const submitting = useRef(false);
  const computer = machine.id;
  const copy = attached.find((a) => a.tree === tree);
  const ids = new Set(['working', ...choices.map((p) => p.id), ...attached.map((t) => t.tree)]);
  if (tree) ids.add(tree);
  const locked = busy || disabled || !!pending;
  async function perform(action: Operation) {
    if (submitting.current) return;
    submitting.current = true;
    save(true);
    fail('');
    setPending(action);
    try {
      const r = await client.command(action);
      setPending(undefined);
      if (r.kind === 'execution') onPick(r.info.id);
      else reload();
    } catch (e) {
      if (e instanceof CommandRefusal) setPending(undefined);
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
      save(false);
    }
  }
  const shell = command.trim() ? command : pty ? 'bash -i' : '';
  return (
    <form
      className='grid min-w-0 gap-3.5'
      aria-label='Run command'
      onSubmit={(e) => {
        e.preventDefault();
        if (!shell || locked || !machine.available) return;
        void perform({
          kind: 'exec',
          key: crypto.randomUUID(),
          computer,
          command: shell,
          pty,
          tree: tree || null,
          waitMs: 0,
        });
      }}
    >
      <div className='grid min-w-0 gap-1.5'>
        <label htmlFor='compute-tree' className='text-xs font-medium'>
          Working Tree
        </label>
        <div className='flex min-w-0 flex-wrap gap-1.5'>
          <select
            id='compute-tree'
            className='h-9 min-w-24 flex-1 truncate rounded-lg border border-input bg-background px-2 text-sm pointer-coarse:h-11'
            value={tree}
            onChange={(e) => {
              setTree(e.target.value);
              fail('');
            }}
            disabled={locked}
          >
            <option value=''>Computer only</option>
            {[...ids].map((id) => (
              <option key={id} value={id}>
                {id === 'working'
                  ? (choices.find(p=>p.id===id)?.name ?? 'Original Working Tree')
                  : (choices.find((p) => p.id === id)?.name ??
                    attached.find((a) => a.tree === id)?.name ??
                    id)}
              </option>
            ))}
          </select>
          {tree && (
            <Button
              type='button'
              variant='outline'
              disabled={locked || !machine.available || copy?.busy}
              className='pointer-coarse:h-11'
              onClick={() => void perform({ kind: 'attach', computer, tree, key: crypto.randomUUID() })}
            >
              {copy?.explicit ? 'Sync' : 'Attach'}
            </Button>
          )}
          {copy && (
            <Button
              type='button'
              variant='outline'
              disabled={locked || copy.busy}
              className='pointer-coarse:h-11'
              onClick={() => void perform({ kind: 'detach', computer, tree, key: crypto.randomUUID() })}
            >
              Detach
            </Button>
          )}
        </div>
        <p className='text-xs/relaxed text-muted-foreground'>
          {!tree
            ? 'Uses private storage here. No files sync to Weave.'
            : copy
              ? (copy.busy ? 'In use' : copy.explicit ? 'Attached' : 'Attached on demand') +
                ' · Revision ' +
                copy.revision +
                ' · Changes sync when the command ends.'
              : 'Run to attach automatically, or attach now without running a command.'}
        </p>
      </div>
      <label className='grid min-w-0 gap-1.5 text-xs font-medium'>
        Command
        <Textarea
          value={command}
          disabled={locked}
          onChange={(e) => {
            setCommand(e.target.value);
            fail('');
          }}
          placeholder={pty ? 'bash -i' : 'uname -sm'}
          spellCheck={false}
          autoCapitalize='off'
          autoCorrect='off'
          className='min-h-20 resize-y font-mono text-sm font-normal'
        />
      </label>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <label className='flex items-center gap-2 py-1 text-sm'>
          <input
            type='checkbox'
            className='size-4 accent-primary'
            disabled={locked}
            checked={pty}
            onChange={(e) => setPty(e.target.checked)}
          />
          Interactive Terminal
        </label>
        <Button
          type='submit'
          className='pointer-coarse:h-11'
          disabled={locked || !machine.available || !shell}
          busy={busy}
        >
          <HugeiconsIcon icon={ComputerTerminal01Icon} />
          {pty ? 'Open Terminal' : 'Run'}
        </Button>
      </div>
      {error && (
        <div role='alert' className='text-sm text-destructive wrap-anywhere'>
          {error}
          {pending && (
            <div className='mt-1 grid gap-2 text-foreground'>
              No receipt yet. Retry checks the same request and prevents duplicate work.
              <Button type='button' variant='outline' disabled={busy} onClick={() => void perform(pending)}>
                Retry request
              </Button>
            </div>
          )}
        </div>
      )}
    </form>
  );
}
