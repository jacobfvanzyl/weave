import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, ComputerTerminal01Icon, RefreshIcon } from '@hugeicons/core-free-icons';
import {
  processSelection,
  selectedProcess,
  type NativeThreads,
  type ProcessInfo,
  type ProcessResult,
  type ResourceChoices,
} from '@/host/native-threads';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Spinner } from '../ui/spinner';
import { StateMark } from './status';
import { ComputeReviews } from './reviews';
import type { CloudProject } from '@/host/cloud-projects';
import { ProjectField } from '../cloud-projects';
import { ResourceFields } from '../resource-choices';

type Props = { client: NativeThreads; project?:CloudProject; onPick(id: string): void; onClose(): void; visible?: Set<string> };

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
        <HugeiconsIcon icon={ComputerTerminal01Icon} className='size-4 text-muted-foreground' /> Processes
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

export function ProcessPicker({ client, visible, onPick, onClose, project }: Props) {
  const [creating, create] = useState(!!project);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className='flex max-h-[85dvh] flex-col overflow-y-auto sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>{creating ? 'New Process' : 'Processes'}</DialogTitle>
          <DialogDescription>
            {creating
              ? 'Check the Computer and Working Tree before starting.'
              : 'Opening or closing a view leaves the work running.'}
          </DialogDescription>
        </DialogHeader>
        {creating ? (
          <Launch client={client} initial={project} onPick={onPick} back={() => create(false)} />
        ) : (
          <Inventory client={client} visible={visible} onPick={onPick} create={() => create(true)} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Inventory({ client, visible, onPick, create }: Omit<Props, 'onClose'> & { create(): void }) {
  const [rows, setRows] = useState<ProcessInfo[]>([]);
  const [before, older] = useState<number | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, fail] = useState<string>();
  const [query, search] = useState('');
  const generation = useRef(0);
  async function list(cursor?: number) {
    const request = ++generation.current;
    setBusy(true);
    fail(undefined);
    try {
      const reply = await client.process({ kind: 'list', before: cursor });
      if (reply.kind !== 'list' || request !== generation.current) return;
      setRows((previous) => (cursor ? previous.concat(reply.processes) : reply.processes));
      older(reply.before);
    } catch (e) {
      if (request === generation.current) fail(String(e));
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }
  useEffect(() => {
    void list();
    return () => {
      generation.current++;
    };
  }, [client]);
  const shown = rows.filter((p) =>
    [p.name, p.computer, p.tree, p.id, p.state].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <div className='flex items-center gap-2'>
        <Input
          placeholder='Find a Process'
          aria-label='Find a Process'
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <Button variant='ghost' size='icon' aria-label='Refresh Processes' onClick={() => void list()} disabled={busy}>
          <HugeiconsIcon icon={RefreshIcon} />
        </Button>
        <Button onClick={create}>
          <HugeiconsIcon icon={Add01Icon} /> New Process
        </Button>
      </div>
      <ComputeReviews client={client} onDecision={() => void list()} />
      {error && (
        <p role='alert' className='text-destructive'>
          {error}
        </p>
      )}
      <div className='min-h-0 overflow-y-auto'>
        {shown.map((p) => (
          <button
            key={p.id}
            disabled={visible?.has(p.id)}
            title={p.id}
            className='flex w-full items-center gap-2 rounded-lg p-2 text-left hover:bg-accent disabled:opacity-50'
            onClick={() => onPick(p.id)}
          >
            <span className='min-w-0 flex-1'>
              <span className='block truncate text-sm font-medium'>{p.name}</span>
              <span className='block truncate text-muted-foreground'>
                {p.computer} · {p.tree} · {p.id.slice(-7)}
              </span>
            </span>
            {visible?.has(p.id) ? 'In Session' : <StateMark info={p} />}
          </button>
        ))}
        {!busy && !error && !shown.length && (
          <p className='py-6 text-center text-muted-foreground'>
            {rows.length ? 'No matches in these results' : 'No Processes yet'}
          </p>
        )}
        {before && (
          <Button variant='ghost' disabled={busy} onClick={() => void list(before)}>
            Older Processes
          </Button>
        )}
        {busy && <Spinner aria-label='Loading Processes' className='mx-auto my-3' />}
      </div>
    </>
  );
}

function Launch({ client, onPick, back,initial }: Pick<Props, 'client' | 'onPick'> & { initial?: CloudProject; back(): void }) {
  const [project,setProject] = useState(initial);
  const send = (action:Parameters<NativeThreads['process']>[0])=>project?client.process(action,project.id):client.process(action);
  const [mode, change] = useState<ProcessInfo['mode']>('command');
  const [program, edit] = useState('');
  const [menu, setMenu] = useState<ResourceChoices>();
  const [choice, select] = useState<string | null>();
  const [attempt, retry] = useState(0);
  const [unavailable, deny] = useState(false);
  useEffect(() => {
    let live = true;
    deny(false);
    void send({ kind: 'resources' })
      .then((result) => {
        if (live && result.kind === 'resources') {
          setMenu(result.choices);
          select(result.choices.selected);
        }
      })
      .catch(() => {
        if (live) deny(true);
      });
    return () => {
      live = false;
    };
  }, [client, attempt,project]);
  const [name, title] = useState('');
  const [plan, preview] = useState<Extract<ProcessResult, { kind: 'plan' }>>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState<string>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function submit() {
    if (busy || (!plan && (!menu || !choice))) return;
    fail(undefined);
    wait(true);
    try {
      if (plan) {
        const reply = await send({ kind: 'start', id: plan.id, approval: plan.approval });
        if (mounted.current && reply.kind === 'status') onPick(reply.process.id);
      } else {
        const reply = await send({
          kind: 'plan',
          key: crypto.randomUUID(),
          name: name.trim() || undefined,
          choice,
          expected: menu?.revision,
          ...(mode === 'terminal'
            ? { shell: program.trim() || undefined }
            : { command: program, background: mode === 'background' }),
        });
        if (reply.kind === 'plan') preview(reply);
      }
    } catch (e) {
      fail(String(e) + (plan ? ' Check Processes or retry this same approval to avoid starting twice.' : ''));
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
      {plan ? (
        <div className='rounded-lg bg-muted p-3 text-sm/relaxed whitespace-pre-wrap wrap-anywhere'>{project&&<p className='mb-2 font-medium'>{project.name}</p>}{plan.summary}</div>
      ) : (
        <>
          <div className='flex flex-wrap gap-1' role='group' aria-label='Process type'>
            {(['command', 'background', 'terminal'] as const).map((id) => (
              <Button
                key={id}
                type='button'
                aria-pressed={mode === id}
                variant={mode === id ? 'secondary' : 'ghost'}
                disabled={busy}
                onClick={() => {
                  if ((mode === 'terminal') !== (id === 'terminal')) edit('');
                  change(id);
                }}
              >
                {{ command: 'Command', background: 'Background', terminal: 'Terminal' }[id]}
              </Button>
            ))}
          </div>
          {mode === 'terminal' ? (
            <label className='grid gap-1.5'>
              Shell
              <Input
                value={program}
                placeholder='bash, sh or zsh'
                onChange={(e) => edit(e.target.value)}
                disabled={busy}
              />
            </label>
          ) : (
            <label className='grid gap-1.5'>
              Command
              <Textarea
                autoCapitalize='none'
                spellCheck={false}
                className='font-mono'
                value={program}
                required
                onChange={(e) => edit(e.target.value)}
                disabled={busy}
              />
            </label>
          )}
          <label className='grid gap-1.5'>
            Name
            <Input
              value={name}
              maxLength={80}
              placeholder='Optional'
              onChange={(e) => title(e.target.value)}
              disabled={busy}
            />
          </label>
          <ProjectField client={client} project={project} disabled={busy} choose={p=>{
            select(undefined);setMenu(undefined);fail(undefined);setProject(p);
          }}/>
          {menu ? (
            <ResourceFields menu={menu} choice={choice} select={select} disabled={busy} />
          ) : unavailable ? (
            <p role='alert'>Resource choices unavailable. Check the Dispatcher and pilot version.</p>
          ) : (
            <Spinner aria-label='Loading resources' />
          )}
        </>
      )}
      {error && (
        <p role='alert' className='text-destructive'>
          {error}
        </p>
      )}
      <div className='flex justify-end gap-2'>
        {!plan && (unavailable || error || menu?.options.length === 0) && (
          <Button
            type='button'
            variant='ghost'
            disabled={busy}
            onClick={() => {
              setMenu(undefined);
              select(undefined);
              fail(undefined);
              retry((n) => n + 1);
            }}
          >
            Refresh choices
          </Button>
        )}
        <Button
          type='button'
          variant='outline'
          disabled={busy}
          onClick={() => {
            fail(undefined);
            if (plan) preview(undefined);
            else back();
          }}
        >
          Back
        </Button>
        <Button
          busy={busy}
          type='submit'
          disabled={!plan && (!menu || !choice || (mode !== 'terminal' && !program.trim()))}
        >
          {plan ? 'Approve and start' : 'Review placement'}
        </Button>
      </div>
    </form>
  );
}
