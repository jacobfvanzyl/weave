import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ComputerTerminal01Icon } from '@hugeicons/core-free-icons';
import { dragsWindow } from '@/app/platform';
import { processId, threadId, type NativeThreads, type ProcessInfo } from '@/host/native-threads';
import { ProcessView, acceptsInput, finished } from '@/host/process-view';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Spinner } from '../ui/spinner';
import { Output, OutputBuffer, Screen } from './output';
import { Properties, StateMark, cost, time } from './status';

type Props = { client?: NativeThreads; id: string; leading?: ReactNode; block?: boolean };
type View = { observer: ProcessView; info?: ProcessInfo; buffer: OutputBuffer; connection?: string };
type Task = 'handoff' | 'details' | 'stop' | 'extend';

export function ProcessPane(props: Props) {
  if (!props.client?.managed || !processId(props.id))
    return (
      <div className='flex items-center gap-2 p-4 text-sm text-muted-foreground'>
        {props.leading}Command unavailable. Check the Dispatcher connection.
      </div>
    );
  return <Attached key={props.id} {...props} client={props.client} />;
}

function Attached({ id, client, leading, block }: Props & { client: NativeThreads }) {
  const [view, update] = useState<View>();
  const [failure, fail] = useState('');
  const [gap, missing] = useState(false);
  const [text, edit] = useState('');
  const [task, show] = useState<Task>();
  const [busy, wait] = useState(false);
  const [target, choose] = useState('');
  const [hours, change] = useState('1');
  const names = useSyncExternalStore(client.subscribe, client.titles);
  const bots = useSyncExternalStore(client.subscribe, client.bots);
  const name = (key: string) => bots.get(key) ?? names.get(key) ?? 'Thread ' + key.slice(-7);
  const epoch = useRef(0);
  useEffect(() => {
    const buffer = new OutputBuffer();
    const observer = new ProcessView(client, id, {
      status(info) {
        update((v) => v && { ...v, info });
      },
      connection(connection) {
        update((v) => v && { ...v, connection });
      },
      failed: fail,
      page(page) {
        if (page.gap) missing(true);
        buffer.push(page);
      },
    });
    update({ observer, buffer });
    edit('');
    fail('');
    missing(false);
    show(undefined);
    const visibility = () => void observer.visibility(!document.hidden);
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      observer.close();
    };
  }, [client, id]);
  const p = view?.info;
  const offline = !!view?.connection;
  const disabled = busy || offline;
  const active = p && ['starting', 'running', 'queued'].includes(p.state);
  const warning = p && p.state === 'running' && p.warningAt && Date.now() >= p.warningAt;
  const send = async (action: Parameters<ProcessView['send']>[0]) => {
    if (!view || disabled) return;
    fail('');
    wait(true);
    try {
      if (await view.observer.send(action)) {
        show(undefined);
        if (action.kind === 'input') edit('');
      }
    } finally {
      wait(false);
    }
  };
  const open = (kind: Task) => {
    if (!p) return;
    fail('');
    epoch.current = p.epoch;
    choose(p.threadId ?? '');
    change('1');
    show(kind);
  };
  const close = () => {
    if (!busy) show(undefined);
  };
  const alert = failure && (
    <p role='alert' className='px-3 py-1.5 text-xs text-destructive wrap-anywhere'>
      {failure}{' '}
      <Button size='sm' variant='ghost' onClick={() => fail('')}>
        Dismiss
      </Button>
    </p>
  );
  return (
    <section
      className='flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background'
      aria-label={p?.mode === 'terminal' ? 'Terminal' : 'Command'}
    >
      <header
        {...(!block && dragsWindow())}
        className={
          'flex shrink-0 items-center gap-2 border-b px-2 ' +
          (block
            ? 'h-10'
            : 'h-[calc(env(safe-area-inset-top)+var(--title-bar-height))] pt-[env(safe-area-inset-top)]')
        }
      >
        {leading}
        <HugeiconsIcon icon={ComputerTerminal01Icon} className='size-4 shrink-0 text-muted-foreground' />
        <h2 className='min-w-0 flex-1 truncate text-sm font-medium' title={id}>
          {p?.name ?? 'Command'}
        </h2>
        {p && (
          <>
            <StateMark info={p} />
            <Button variant='ghost' size='sm' onClick={() => open('details')}>
              Details
            </Button>
          </>
        )}
      </header>
      {offline && (
        <div role='alert' className='px-3 py-1 text-xs text-destructive wrap-anywhere'>
          {view?.connection} {p && 'Showing last confirmed state.'}
          <Button variant='ghost' size='sm' onClick={() => void view?.observer.refresh()}>
            Reconnect
          </Button>
        </div>
      )}
      {!task && alert}
      {p && view ? (
        <>
          <div className='flex max-h-[32%] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 overflow-y-auto border-b px-3 py-2 text-xs'>
            <span className='min-w-0 flex-1 basis-36 truncate text-muted-foreground' title={p.computer}>
              <span className='font-medium text-foreground'>{p.computer}</span> ·{' '}
              {p.tree === 'computer-only'
                ? 'Computer only'
                : (client.projects?.get()?.byId.get(p.tree)?.name ?? p.tree)}
            </span>
            {p.tree !== 'computer-only' && p.published !== null && (
              <span className='text-muted-foreground'>Published revision {p.published}</span>
            )}
            {p.deadline && p.state === 'running' && (
              <>
                <span className={warning ? 'font-medium text-destructive' : 'text-muted-foreground'}>
                  {p.keepAlive ? 'Renews' : 'Stops'} {time(p.deadline)}
                </span>
                {p.hourMicros != null && (
                  <Button size='sm' variant='outline' disabled={disabled} onClick={() => open('extend')}>
                    Extend
                  </Button>
                )}
              </>
            )}
            {p.detail && (
              <p role='status' className='basis-full text-xs/relaxed wrap-anywhere'>
                {p.detail}
              </p>
            )}
            {gap && (
              <span className='basis-full text-muted-foreground'>Earlier output is no longer available.</span>
            )}
          </div>
          <div className='relative flex min-h-0 min-w-0 flex-1 flex-col'>
            {p.mode === 'terminal' ? (
              <Screen observer={view.observer} info={p} buffer={view.buffer} />
            ) : (
              <Output buffer={view.buffer} />
            )}
          </div>
          {active && (
            <div
              className={
                'grid shrink-0 gap-2 border-t px-3 pt-2 ' +
                (block ? 'pb-2' : 'pb-[max(0.5rem,env(safe-area-inset-bottom))]')
              }
            >
              {acceptsInput(p) && p.mode === 'background' && (
                <form
                  className='flex gap-2'
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send({
                      kind: 'input',
                      id,
                      key: crypto.randomUUID(),
                      text: text + '\n',
                      epoch: p.epoch,
                    });
                  }}
                >
                  <Input
                    aria-label='Command input'
                    autoCapitalize='none'
                    autoComplete='off'
                    spellCheck={false}
                    value={text}
                    disabled={disabled}
                    onChange={(e) => edit(e.target.value)}
                    placeholder='Send a line to stdin'
                  />
                  <Button type='submit' disabled={disabled}>
                    Send
                  </Button>
                </form>
              )}
              <div className='flex flex-wrap items-center gap-2 text-xs'>
                {acceptsInput(p) ? (
                  <>
                    <span className='min-w-0 flex-1 basis-32 text-muted-foreground wrap-anywhere'>
                      {p.controller ? (
                        <>
                          {p.external && p.controller.startsWith('client:')
                            ? 'External input · ' + p.external
                            : 'Pi has input · ' + name(p.controller)}
                          <br />
                          {p.mode === 'terminal' ? 'Type' : 'Send a line'} to take over.
                        </>
                      ) : (
                        'You have input'
                      )}
                    </span>
                    {p.controller ? (
                      <Button
                        variant='outline'
                        size='sm'
                        disabled={disabled}
                        onClick={() =>
                          void send({ kind: 'handoff', key: crypto.randomUUID(), id, epoch: p.epoch })
                        }
                      >
                        Take over
                      </Button>
                    ) : (
                      <Button variant='outline' size='sm' disabled={disabled} onClick={() => open('handoff')}>
                        Give Pi input
                      </Button>
                    )}
                  </>
                ) : p.mode === 'command' && p.threadId ? (
                  <>
                    <span className='text-muted-foreground'>Follows the turn</span>
                    <Button
                      variant='outline'
                      size='sm'
                      disabled={disabled}
                      onClick={() => void send({ kind: 'background', key: crypto.randomUUID(), id })}
                    >
                      Run in background
                    </Button>
                  </>
                ) : (
                  <span className='text-muted-foreground'>
                    {p.state === 'running' ? 'Output only' : 'Waiting for start'}
                  </span>
                )}
                <Button
                  className='ml-auto text-destructive'
                  variant='ghost'
                  size='sm'
                  disabled={disabled}
                  onClick={() => open('stop')}
                >
                  Stop
                </Button>
              </div>
            </div>
          )}
          {task && (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open) close();
              }}
            >
              <DialogContent className='max-h-[85dvh] overflow-y-auto'>
                <DialogHeader>
                  <DialogTitle>
                    {
                      {
                        details: 'Command details',
                        handoff: 'Give Pi input',
                        stop: 'Stop this command?',
                        extend: 'Manage time limit',
                      }[task]
                    }
                  </DialogTitle>
                  <DialogDescription className='wrap-anywhere'>
                    {task === 'details'
                      ? p.name
                      : task === 'handoff'
                        ? 'Only the selected Thread can send input until you take over.'
                        : task === 'stop'
                          ? 'This stops the work for every viewer. Weave will try to publish the final edits.'
                          : 'Extensions use the original placement and spending limit. Prices are in your account currency.'}
                  </DialogDescription>
                </DialogHeader>
                {task === 'details' && <Properties info={p} />}
                {task === 'handoff' && (
                  <label className='grid gap-2'>
                    Thread ID
                    <Input value={target} onChange={(e) => choose(e.target.value)} />
                    {threadId(target) && <span className='text-muted-foreground'>{name(target)}</span>}
                  </label>
                )}
                {task === 'extend' && (
                  <>
                    <label className='grid gap-2'>
                      Additional hours
                      <Input
                        type='number'
                        min='1'
                        max='720'
                        value={hours}
                        onChange={(e) => change(e.target.value)}
                      />
                    </label>
                    <span>
                      Reserved {cost(p.costMicros)} · {cost(p.hourMicros ?? 0)} per hour
                    </span>
                    {p.maxCostMicros != null && (
                      <span>
                        Total limit {cost(p.maxCostMicros)} · After extension{' '}
                        {cost(p.costMicros + Math.max(0, +hours) * (p.hourMicros ?? 0))}
                      </span>
                    )}
                    <Button
                      disabled={disabled || !active}
                      variant='outline'
                      onClick={() =>
                        void send({ kind: 'extend', key: crypto.randomUUID(), id, keepAlive: !p.keepAlive })
                      }
                    >
                      {p.keepAlive ? 'Disable automatic renewal' : 'Renew hourly within budget'}
                    </Button>
                  </>
                )}
                {alert}
                <div className='flex flex-wrap justify-end gap-2'>
                  <Button variant='outline' onClick={close} disabled={busy}>
                    {task === 'details' ? 'Close' : 'Cancel'}
                  </Button>
                  {task === 'stop' && (
                    <Button
                      variant='destructive'
                      busy={busy}
                      disabled={disabled || !active}
                      onClick={() => void send({ kind: 'stop', id, key: crypto.randomUUID() })}
                    >
                      Stop command
                    </Button>
                  )}
                  {task === 'handoff' && (
                    <Button
                      disabled={
                        disabled || !threadId(target) || !acceptsInput(p) || epoch.current !== p.epoch
                      }
                      busy={busy}
                      onClick={() =>
                        void send({
                          kind: 'handoff',
                          id,
                          key: crypto.randomUUID(),
                          epoch: epoch.current,
                          threadId: target,
                        })
                      }
                    >
                      Hand over
                    </Button>
                  )}
                  {task === 'extend' && (
                    <Button
                      disabled={
                        disabled ||
                        !active ||
                        !Number.isInteger(+hours) ||
                        +hours < 1 ||
                        +hours > 720 ||
                        (p.maxCostMicros != null &&
                          p.costMicros + +hours * (p.hourMicros ?? 0) > p.maxCostMicros)
                      }
                      busy={busy}
                      onClick={() =>
                        void send({ kind: 'extend', key: crypto.randomUUID(), id, hours: +hours })
                      }
                    >
                      Extend once
                    </Button>
                  )}
                </div>
              </DialogContent>
            </Dialog>
          )}
          {!block && finished(p) && <div className='h-[env(safe-area-inset-bottom)]' />}
        </>
      ) : (
        !offline && <Spinner className='m-auto' aria-label='Opening command' />
      )}
    </section>
  );
}

export function ProcessLink({ client, id }: { client: NativeThreads; id: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <Button variant='outline' size='sm' onClick={() => show(true)} title={id}>
        <HugeiconsIcon icon={ComputerTerminal01Icon} /> Open command · {id.slice(-7)}
      </Button>
      {open && (
        <Dialog open onOpenChange={show}>
          <DialogContent className='flex h-[80dvh] flex-col p-0 pt-2 sm:max-w-3xl'>
            <DialogTitle className='sr-only'>Command view</DialogTitle>
            <DialogDescription className='sr-only'>
              Closing this view leaves the command running.
            </DialogDescription>
            <div className='min-h-0 flex-1 [&_header]:pr-10'>
              <ProcessPane client={client} id={id} block />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
