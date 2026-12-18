import { useEffect, useId, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowLeft01Icon, ComputerIcon, Delete02Icon, RefreshIcon, ServerStack01Icon } from '@hugeicons/core-free-icons';
import type { AppController, DispatcherSummary, HostSummary } from '@/app/app-controller';
import { inTrial } from '@/app/pairing-profile';
import { PairingSwitch } from '@/components/pairing-switch';
import { platform } from '@/app/platform';
import { ScreenPermissionHelp } from '@/components/session/screen-notice';
import { PairDispatcherForm } from '@/components/pair-dispatcher';
import { SetupCommand } from '@/components/setup-command';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

const statusNames = {
  connected: 'Connected', connecting: 'Connecting', reconnecting: 'Reconnecting', unreachable: 'Unreachable',
  disconnected: 'Disconnected', refused: 'Refused', revoked: 'Revoked', incompatible: 'Incompatible',
};
const touch = 'pointer-coarse:min-h-11 pointer-coarse:min-w-11';

function Status({ status }: { status: DispatcherSummary['status'] | HostSummary['status'] }) {
  const retrying = status === 'connecting' || status === 'reconnecting';
  return (
    <span role='status' className='inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'>
      {retrying
        ? <Spinner className='size-4' aria-hidden />
        : <span aria-hidden className={cn('size-1.5 rounded-full', status === 'connected' ? 'bg-success' : status === 'unreachable' ? 'bg-warning' : 'bg-destructive')} />}
      {statusNames[status]}
    </span>
  );
}

function Retry({ label, pending, disabled, onClick }: { label: string; pending: boolean; disabled: boolean; onClick(): void }) {
  return (
    <Button variant='outline' aria-label={label} busy={pending} className={cn('w-fit gap-1.5', touch)} disabled={disabled} onClick={onClick}>
      {!pending && <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.75} aria-hidden />}
      {pending ? 'Reconnecting…' : 'Reconnect'}
    </Button>
  );
}

function DispatcherRow({ dispatcher, busy, onRetry }: {
  dispatcher: DispatcherSummary;
  busy?: string;
  onRetry(): void;
}) {
  const { status, name, url, error } = dispatcher;
  const retry = status !== 'connected' && status !== 'connecting';
  return (
    <section aria-label='Dispatcher' className='grid min-w-0 gap-3 rounded-xl border border-border bg-work-background p-3'>
      <div className='grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2.5 gap-y-0.5'>
        <span className='row-span-2 grid size-9 max-[370px]:row-span-1 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary'>
          <HugeiconsIcon icon={ServerStack01Icon} className='size-5' strokeWidth={1.75} aria-hidden />
        </span>
        <div className='flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1'>
          <h3 className='min-w-0 text-sm font-medium wrap-anywhere'>Dispatcher on {name}</h3>
          <Status status={status === 'reconnecting' ? 'unreachable' : status} />
        </div>
        <span className='text-xs text-muted-foreground select-text wrap-anywhere max-[370px]:col-span-full max-[370px]:mt-1'>{url}</span>
      </div>
      {retry && (
        <div className='grid min-w-0 gap-2 border-t border-border pt-3'>
          {error && <p className='select-text wrap-anywhere'>{error}</p>}
          <p className='text-muted-foreground'>
            {status === 'reconnecting' && 'Weave will keep trying. Check your network and the Dispatcher’s status on its computer.'}
            {status === 'incompatible' && 'Update Weave or the Dispatcher, then try again.'}
            {status === 'refused' && 'Pair again with a fresh code from the Dispatcher’s computer.'}
          </p>
          {status === 'reconnecting' && <SetupCommand command='weave dispatcher status' />}
          <Retry label='Reconnect to the Dispatcher' pending={busy === 'dispatcher'} disabled={!!busy} onClick={onRetry} />
        </div>
      )}
    </section>
  );
}

type CheckAccess = NonNullable<AppController['actions']['screenPermissions']>;

/** Ask for the two flags only when the person asks. Only the CLI on that Mac may prompt. */
function ScreenAccess({ host, check }: { host: HostSummary; check: CheckAccess }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [access, setAccess] = useState<Awaited<ReturnType<CheckAccess>>>();
  const read = async () => {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      setAccess(await check(host.id));
    } catch (cause) {
      setAccess(undefined);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  const label = access || error ? 'Check again' : 'Check access';
  const ready = access?.screenRecording && access.accessibility;
  return (
    <section aria-label={`Screen sharing on ${host.name}`} className='mt-0.5 grid min-w-0 gap-1'>
      <div className='flex min-w-0 flex-wrap items-center justify-between gap-1'>
        <span className='text-muted-foreground'>{host.canScreenDesktop ? 'Windows and Virtual Desktop' : 'Window sharing'}</span>
        <Button variant='outline' size='sm' busy={pending} className='pointer-coarse:h-9'
          aria-label={`${label} on ${host.name}`} onClick={() => void read()}>
          {label}
        </Button>
      </div>
      {host.screenIssue && <p className='wrap-anywhere text-muted-foreground'>{host.screenIssue}</p>}
      {error && <p role='alert' className='wrap-anywhere text-destructive'>{error}</p>}
      {access && <div role='status' className='min-w-0 rounded-lg bg-muted/40 px-2.5 py-2 text-xs/relaxed'>
        <div className='flex flex-wrap justify-between gap-x-2'>Screen Recording <span className={access.screenRecording ? 'text-success' : 'text-warning'}>{access.screenRecording ? 'Allowed' : 'Needed to view'}</span></div>
        <div className='flex flex-wrap justify-between gap-x-2'>Accessibility <span className={access.accessibility ? 'text-success' : 'text-warning'}>{access.accessibility ? 'Allowed' : 'Needed to move and control'}</span></div>
        {!ready && <ScreenPermissionHelp />}
      </div>}
    </section>
  );
}

/** A Host that hasn't joined again needs attention on its own computer. A dropped client connection can be retried here. */
function HostRow({ host, agents, away, busy, onRetry, checkAccess }: {
  checkAccess?: CheckAccess;
  host: HostSummary;
  agents: string[];
  away: boolean;
  busy?: string;
  onRetry(): void;
}) {
  const { status, name, error } = host;
  const retry = !away && (status === 'disconnected' || status === 'incompatible');
  return (
    <li className='flex min-w-0 items-start gap-2.5 py-3'>
      <span className='grid size-8 shrink-0 place-items-center rounded-lg bg-muted/50 text-icon-muted'>
        <HugeiconsIcon icon={ComputerIcon} className='size-4' strokeWidth={1.75} aria-hidden />
      </span>
      <div className='grid min-h-8 min-w-0 flex-1 content-center gap-1'>
        <div className='flex flex-wrap items-center justify-between gap-x-2 gap-y-1'>
          <span className='min-w-0 text-sm font-medium wrap-anywhere'>{name}</span>
          <Status status={status} />
        </div>
        {status === 'connected' && agents.length > 0 && (
          <p className='line-clamp-2 text-muted-foreground wrap-anywhere' title={agents.join(', ')}>{agents.join(', ')}</p>
        )}
        {!away && status === 'connected' && host.canScreens && checkAccess && <ScreenAccess host={host} check={checkAccess} />}
        {error && status !== 'connected' && <p className='text-muted-foreground select-text wrap-anywhere'>{error}</p>}
        {!away && status === 'incompatible' && <p className='text-muted-foreground'>Update Weave or this Host, then try again.</p>}
        {!away && status === 'reconnecting' && !error && <p className='text-muted-foreground'>Weave is trying to reconnect.</p>}
        {retry && <Retry label={`Reconnect to ${name}`} pending={busy === `host:${host.id}`} disabled={!!busy} onClick={onRetry} />}
      </div>
    </li>
  );
}

function ForgetDispatcher({ dispatcher, busy, onForget }: { dispatcher: DispatcherSummary; busy?: string; onForget(): void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant='ghost' aria-label='Forget the Dispatcher' disabled={!!busy}
        className={cn(touch, 'gap-1.5 text-muted-foreground hover:text-destructive')} />}>
        {busy === 'forget' ? <Spinner aria-hidden /> : <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.75} aria-hidden />}
        Forget
      </AlertDialogTrigger>
      <AlertDialogContent initialFocus={cancel} className='max-h-[calc(var(--app-height)-2rem)] w-[calc(100%-2rem)] overflow-y-auto wrap-anywhere'>
        <AlertDialogHeader>
          <AlertDialogTitle>Forget the Dispatcher on {dispatcher.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {inTrial ? 'This deletes only the trial key. Your main pairing stays on this device.' : platform().kind === 'mac'
              ? 'This deletes the key shared by Weave and the CLI on this Mac. Both will need to pair again.'
              : 'This deletes the key on this device. You’ll need to pair again to reach your Hosts.'}
            {' '}Threads and Processes keep running.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {!inTrial && <p className='text-xs/relaxed text-muted-foreground'>
          To remove this device from the Dispatcher too, run <code className='select-text'>weave devices revoke &lt;id&gt;</code> on its computer.
        </p>}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} className={touch}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={touch} variant='destructive' onClick={onForget}>Forget Dispatcher</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Pair in a separate view so a link always opens on its destination, even with a long list of Hosts. */
export function HostsDialog({ controller, open, onOpenChange, offer }: {
  controller: AppController;
  open: boolean;
  onOpenChange(open: boolean): void;
  offer?: { url: string; code: string };
}) {
  const { model, actions } = controller;
  const { dispatcher, hosts } = model;
  const { refresh } = actions;
  const away = dispatcher?.status !== 'connected';
  const [pairing, setPairing] = useState<boolean>();
  const [pendingOffer, setPendingOffer] = useState(offer);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const title = useRef<HTMLHeadingElement>(null);
  const hostsHeading = useId();
  const paired = dispatcher && dispatcher.status !== 'revoked' ? dispatcher : undefined;
  const showPairing = !paired || (!inTrial && (pairing ?? dispatcher?.status === 'refused'));
  const online = hosts.filter((host) => host.status === 'connected').length;
  const locked = busy === 'pair' || busy === 'forget';

  useEffect(() => {
    if (!open) {
      setPairing(undefined);
      setPendingOffer(undefined);
      setError(undefined);
    }
  }, [open]);
  useEffect(() => {
    if (offer) {
      setPendingOffer(offer);
      setPairing(true);
      setError(undefined);
    }
  }, [offer]);
  useEffect(() => { title.current?.focus(); }, [showPairing]);

  const perform = async (what: string, work: () => void | Promise<void>) => {
    if (busy) return;
    setError(undefined);
    setBusy(what);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };
  const back = () => {
    setPendingOffer(undefined);
    setPairing(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!locked) onOpenChange(next); }}>
      <DialogContent initialFocus={title} showCloseButton={!locked}
        className='flex max-h-[calc(var(--app-height)-2rem)] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 data-nested-dialog-open:brightness-50 sm:max-w-lg'>
        <DialogHeader className='min-h-13 shrink-0 flex-row items-center gap-1 px-4 pr-12 sm:px-5 sm:pr-12'>
          {showPairing && paired && (
            <Button variant='ghost' size='icon' className={cn(touch, '-ml-2 text-muted-foreground')} disabled={locked}
              aria-label='Back to connections' title='Back to connections' onClick={back}>
              <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={1.75} aria-hidden />
            </Button>
          )}
          <DialogTitle ref={title} tabIndex={-1} className='text-base outline-none'>{inTrial ? 'Cloud trial' : 'Connections'}</DialogTitle>
          <DialogDescription className='sr-only'>Manage this device’s pairing and check which Hosts are reachable.</DialogDescription>
        </DialogHeader>
        {showPairing ? (
          <div data-pairing-pane className='grid min-h-0 min-w-0 gap-3 overflow-y-auto overscroll-contain px-4 pb-4 max-[360px]:px-3 sm:px-5 sm:pb-5'>
            {dispatcher && (dispatcher.status === 'refused' || dispatcher.status === 'revoked') && (
              <Alert className='border-warning/40'>
                <AlertTitle>{statusNames[dispatcher.status]}</AlertTitle>
                <AlertDescription className='wrap-anywhere'>{dispatcher.error || 'Get a new code to pair this device again.'}</AlertDescription>
              </Alert>
            )}
            <PairDispatcherForm controller={controller} offer={pendingOffer} onBusy={(pending) => setBusy(pending ? 'pair' : undefined)} onPaired={back} />
            <PairingSwitch busy={!!busy} />
          </div>
        ) : (
          <>
            <div className='grid min-h-0 min-w-0 gap-4 overflow-y-auto overscroll-contain px-4 pb-3 sm:px-5'>
              <PairingSwitch busy={!!busy} />
              <DispatcherRow dispatcher={paired} busy={busy} onRetry={() => void perform('dispatcher', actions.reconnectDispatcher)} />
              <section aria-labelledby={hostsHeading} className='grid min-w-0 gap-1'>
                <div className='flex items-center gap-2'>
                  <h3 id={hostsHeading} className='font-semibold'>Hosts</h3>
                  {hosts.length > 0 && <span className='text-muted-foreground'>{away ? 'Last listed' : `${online} of ${hosts.length} connected`}</span>}
                  {!away && refresh && <Button variant='ghost' size='icon' className={cn(touch, 'ml-auto text-muted-foreground')} busy={busy === 'refresh'} disabled={!!busy}
                    aria-label='Refresh Hosts' title='Refresh Hosts' onClick={() => void perform('refresh', refresh)}>
                    {busy !== 'refresh' && <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.75} aria-hidden />}
                  </Button>}
                </div>
                {hosts.length > 0 ? (
                  <ul aria-labelledby={hostsHeading} className='min-w-0 divide-y divide-border'>
                    {hosts.map((host) => (
                      <HostRow key={host.id} host={host} checkAccess={actions.screenPermissions} agents={(model.agents[host.id] ?? []).map(({ name }) => name)} away={away} busy={busy}
                        onRetry={() => void perform(`host:${host.id}`, () => actions.reconnectHost(host.id))} />
                    ))}
                  </ul>
                ) : away ? <p className='text-muted-foreground'>Hosts will appear when the Dispatcher reconnects.</p> : (
                  <div className='grid gap-2 pt-1 pb-2'>
                    <p className='text-muted-foreground'>No Host has joined yet. Run this on the Dispatcher’s computer or a computer paired with it.</p>
                    <SetupCommand command='weave hosts add' />
                  </div>
                )}
                {!away && hosts.some(({ status }) => status === 'unreachable') && (
                  <div className='grid gap-2 pb-2'>
                    <p className='text-muted-foreground'>Weave checks again automatically. To check an unreachable Host, run this on that computer.</p>
                    <SetupCommand command='weave daemon status' />
                  </div>
                )}
              </section>
            </div>
            {error && <Alert variant='destructive' className='mx-4 mb-3 max-h-28 w-auto overflow-y-auto'>
              <AlertDescription className='wrap-anywhere'>{error}</AlertDescription>
            </Alert>}
            <div className='flex shrink-0 items-center justify-between gap-2 border-t border-border p-3 sm:px-4'>
              <ForgetDispatcher dispatcher={paired} busy={busy} onForget={() => void perform('forget', actions.forgetDispatcher)} />
              {!inTrial && <Button variant='outline' className={touch} disabled={!!busy} onClick={() => { setError(undefined); setPairing(true); }}>Pair again</Button>}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
