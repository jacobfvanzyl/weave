import { useEffect, useId, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { SecurityCheckIcon } from '@hugeicons/core-free-icons';
import type { AppController } from '@/app/app-controller';
import { inTrial } from '@/app/pairing-profile';
import { PairingSwitch } from '@/components/pairing-switch';
import { dragsWindow, platform } from '@/app/platform';
import { useSoftKeyboard } from '@/app/use-soft-keyboard';
import { QuickNote } from '@/components/quick-note';
import { SetupCommand } from '@/components/setup-command';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { pairingLink, websocketUrl } from '@/host/storage';
import { cn } from '@/lib/utils';
import icon from '../../assets/app-icon.svg';

type Offer = { url: string; code: string };

/** What a new pairing calls this device until the person names it. */
const defaultDeviceName = () => {
  if (platform().kind === 'mac') return 'Mac';
  const idiom = document.documentElement.dataset.deviceIdiom;
  return idiom === 'phone' ? 'iPhone' : idiom === 'pad' ? 'iPad' : 'Browser';
};

/** Show the destination the store will use, even after the person edits an offered URL. */
const destination = (value: string) => {
  try {
    const address = new URL(websocketUrl(value));
    if (address.username || address.password || address.hash) return undefined;
    return address;
  } catch {
    return undefined;
  }
};

/** The QR link, or exactly the line printed below it by the CLI. This only fills the fields. */
function pastedOffer(value: string): Offer | undefined {
  const text = value.trim();
  const link = pairingLink(text);
  if (link) return link;
  const command = /^weave\s+dispatcher\s+connect\s+(\S+)\s+([a-zA-Z0-9-]+)$/.exec(text);
  if (command && destination(command[1])) return { url: command[1], code: command[2] };
}

const field = 'grid min-w-0 gap-1.5';
const control = 'h-10 scroll-mt-8 scroll-mb-3 rounded-lg px-3 max-[360px]:px-2 pointer-coarse:h-11 md:text-sm';

/**
 * Pairs only on explicit submission. This device has one pairing, shared with the CLI on a Mac.
 * A new link never authorizes replacing it by itself.
 */
export function PairDispatcherForm({ controller, offer, onPaired, onBusy, className }: {
  controller: AppController;
  offer?: Offer;
  onPaired?(): void;
  onBusy?(busy: boolean): void;
  className?: string;
}) {
  const { model, actions } = controller;
  const current = model.dispatcher?.status !== 'revoked' ? model.dispatcher : undefined;
  const [url, setUrl] = useState(offer?.url ?? '');
  const [code, setCode] = useState(offer?.code ?? '');
  const [name, setName] = useState(defaultDeviceName);
  const [error, setError] = useState<string>();
  const [pairing, setPairing] = useState(false);
  const [checked, setChecked] = useState(!!offer);
  const [fromOffer, setFromOffer] = useState(!!offer);
  const input = useRef<HTMLInputElement>(null);
  const failure = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) failure.current?.focus(); }, [error]);
  const keyboard = useSoftKeyboard();
  useEffect(() => {
    const pane = input.current?.closest('[data-pairing-pane]');
    if (!keyboard || !pane) return;
    // The sheet keeps shrinking after the keyboard first appears.
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      if (focused && pane.contains(focused)) focused.scrollIntoView({ block: 'nearest' });
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [keyboard]);
  const invalidId = useId();
  const codeHint = useId();
  const codeError = useId();
  const address = url.trim() ? destination(url) : undefined;
  const invalid = checked && !!url.trim() && !address;
  const invalidCode = /[^a-zA-Z0-9\s-]/.test(code);
  const ready = !!(url.trim() && code.replaceAll(/[\s-]/g, '') && !invalidCode && name.trim());

  const fill = (next: Offer) => {
    setUrl(next.url);
    setCode(next.code);
    setFromOffer(true);
    setChecked(true);
    setError(undefined);
  };
  useEffect(() => {
    if (offer) fill(offer);
  }, [offer]);

  const pair = async (event: FormEvent) => {
    event.preventDefault();
    if (pairing || !ready) return;
    if (!address) {
      setChecked(true);
      input.current?.focus();
      return;
    }
    setError(undefined);
    setPairing(true);
    onBusy?.(true);
    try {
      await actions.pairDispatcher({ url: url.trim(), code: code.trim(), name: name.trim() });
      setUrl('');
      setCode('');
      onPaired?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPairing(false);
      onBusy?.(false);
    }
  };

  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const next = pastedOffer(event.clipboardData.getData('text/plain'));
    if (next) {
      event.preventDefault();
      fill(next);
    }
  };

  const enterUrl = (value: string) => {
    // Don't send a link's code to a different address by accident.
    if (fromOffer) setCode('');
    setFromOffer(false);
    setChecked(false);
    setError(undefined);
    setUrl(value);
  };
  const checkUrl = () => {
    // Autofill and some keyboards insert a complete command without a paste event.
    const next = pastedOffer(url);
    if (next) fill(next);
    else setChecked(true);
  };

  const idiom = document.documentElement.dataset.deviceIdiom;
  const touch = idiom === 'phone' || idiom === 'pad';
  return (
    <form aria-label='Pair with the Dispatcher' aria-busy={pairing} className={cn('grid min-w-0 gap-4 [@media(max-height:640px)]:gap-3', className)} onSubmit={pair}>
      {inTrial && <p className='text-sm/relaxed text-muted-foreground'>Paste the trial pairing link or enter the address and one-time code. Use synthetic data only.</p>}
      {!inTrial && (!fromOffer || !address) && (
        <div className='grid min-w-0 gap-2 text-xs/relaxed'>
          <p className='font-medium'>Run this on the Dispatcher’s computer</p>
          <SetupCommand command='weave pair' />
          <p className='text-muted-foreground'>
            {touch ? 'Scan its QR code with Camera or paste the connection command below.'
              : 'Paste the resulting connection command below or enter the URL and code separately.'}
          </p>
        </div>
      )}
      {fromOffer && address && (
        <div className='grid min-w-0 gap-1 rounded-lg border border-border bg-muted/40 p-3 text-xs/relaxed wrap-anywhere'>
          <p className='font-medium'>Pair with <strong className='font-semibold'>{address.hostname}</strong>{address.port && ` on port ${address.port}`}?</p>
          <p className='text-muted-foreground'>{inTrial ? 'Confirm the trial address before pairing.' : <>Check that this address matches the one shown by <code>weave pair</code>.</>}</p>
        </div>
      )}
      <fieldset className='grid min-w-0 gap-3' disabled={pairing}>
        <div className={field}>
          <Label htmlFor='pair-url'>URL</Label>
          <Input ref={input} id='pair-url' className={control} required inputMode='url' autoComplete='off' autoCapitalize='off' autoCorrect='off' spellCheck={false}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? invalidId : undefined}
            value={url} placeholder='Pairing link, command or URL' onPaste={paste} onBlur={checkUrl} onChange={(event) => enterUrl(event.target.value)} />
          {invalid && <p id={invalidId} role='alert' className='text-xs/relaxed text-destructive'>Enter the Dispatcher address from <code>weave pair</code> or paste its full connection command.</p>}
        </div>
        <div className={field}>
          <div className='flex items-center justify-between gap-2'>
            <Label htmlFor='pair-code'>Code</Label>
            <span className='text-xs text-muted-foreground' id={codeHint}>One use · 5 minutes</span>
          </div>
          <Input id='pair-code' required autoComplete='one-time-code' autoCapitalize='characters' autoCorrect='off' spellCheck={false}
            aria-invalid={invalidCode || undefined} aria-describedby={invalidCode ? codeError : codeHint}
            className={cn(control, 'font-mono max-[360px]:tracking-tight')}
            value={code} placeholder='One-time code' onPaste={paste} onChange={(event) => { setCode(event.target.value); setError(undefined); }} />
          {invalidCode && <p id={codeError} role='alert' className='text-xs/relaxed text-destructive'>Enter the letters and numbers from the pairing code.</p>}
        </div>
        <div className={field}>
          <Label htmlFor='pair-name'>Device name</Label>
          <Input id='pair-name' className={control} required autoComplete='off' value={name}
            onChange={(event) => { setName(event.target.value); setError(undefined); }} />
        </div>
      </fieldset>
      {!fromOffer && ready && address && (
        <p className='text-xs/relaxed text-muted-foreground wrap-anywhere'>
          Pair with <strong className='font-medium text-foreground'>{address.hostname}</strong>{address.port && ` on port ${address.port}`}?
        </p>
      )}
      {current && !inTrial && (
        <p className='text-xs/relaxed text-muted-foreground wrap-anywhere'>
          This replaces your pairing with <strong className='font-medium text-foreground'>{current.name}</strong>{platform().kind === 'mac' ? ' in Weave and the CLI on this Mac.' : ' on this device.'}
        </p>
      )}
      {error && (
        <Alert ref={failure} tabIndex={-1} variant='destructive'>
          <AlertTitle>Couldn't pair</AlertTitle>
          <AlertDescription className='select-text wrap-anywhere'>{error}</AlertDescription>
          {fromOffer && <div className='col-span-full mt-2 grid min-w-0 gap-1.5 text-foreground'>
            <p>For a fresh code, run this on the Dispatcher’s computer.</p>
            <SetupCommand command='weave pair' />
          </div>}
        </Alert>
      )}
      {current && inTrial && <p className='text-xs text-muted-foreground'>Forget the current trial pairing in Connections before pairing again.</p>}
      <Button type='submit' className='h-10 w-full gap-2 rounded-lg text-sm pointer-coarse:h-11' busy={pairing} disabled={!ready || invalid || (inTrial && !!current)}>
        {pairing ? 'Pairing…' : 'Pair'}
      </Button>
    </form>
  );
}

/** Until paired, or after revocation. Keep the form reachable above a phone's keyboard. */
export function PairingScreen({ controller, offer }: { controller: AppController; offer?: Offer }) {
  const [busy, setBusy] = useState(false);
  const revoked = controller.model.dispatcher?.status === 'revoked' ? controller.model.dispatcher : undefined;
  const error = revoked?.error ?? controller.model.error;
  return (
    <main className='flex h-(--app-height) min-h-0 flex-col bg-background'>
      <div {...dragsWindow()} aria-hidden className='h-[calc(env(safe-area-inset-top)+1rem)] shrink-0 sm:h-[calc(env(safe-area-inset-top)+var(--title-bar-height))]' />
      <div data-pairing-pane className='flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] max-[360px]:px-3'>
        <div className='mx-auto my-auto grid w-full max-w-md gap-5 py-3 sm:pb-12 [@media(max-height:640px)]:gap-3 [@media(max-height:640px)]:py-1'>
          <header className='flex flex-col items-center justify-center gap-3 text-center [@media(max-height:640px)]:flex-row'>
            <img src={icon} alt='Weave' className='size-14 rounded-2xl shadow-sm ring-1 ring-border [@media(max-height:640px)]:size-10 [@media(max-height:640px)]:rounded-xl' />
            <div className='grid gap-1.5'>
              <h1 className='font-heading text-xl font-semibold tracking-tight sm:text-2xl'>{inTrial ? 'Pair with the cloud trial' : revoked ? 'Pair this device again' : 'Pair with your Dispatcher'}</h1>
              <p className='text-sm text-muted-foreground [@media(max-height:640px)]:sr-only'>{inTrial ? 'Your main pairing stays on this device.' : 'One pairing connects Weave to your Hosts.'}</p>
            </div>
          </header>
          {!offer && <QuickNote search />}
          {error && <Alert><AlertDescription className='wrap-anywhere'>{error}</AlertDescription></Alert>}
          <PairDispatcherForm className='rounded-2xl border border-border bg-card p-4 shadow-sm max-[360px]:p-3 sm:p-5' controller={controller} offer={offer} onBusy={setBusy} />
          <PairingSwitch busy={busy} />
          <div className='flex items-center justify-center gap-1.5 text-xs text-muted-foreground'>
            <HugeiconsIcon icon={SecurityCheckIcon} strokeWidth={1.75} className='size-4 shrink-0 text-icon-muted' aria-hidden />
            <p>Your private key stays on this device.</p>
          </div>
        </div>
      </div>
    </main>
  );
}
