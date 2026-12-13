// Viewing a window or dedicated desktop is an explicit choice on this device. The Host's layout
// remembers the chosen source. Stream tickets, viewing state and control never go in it.
import { Spinner } from '@/components/ui/spinner';
import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, AppWindowMacIcon, Cancel01Icon, Cursor01Icon, GridViewIcon, KeyboardIcon, Layers01Icon, MonitorDotIcon, PowerIcon, Undo03Icon, ZoomInIcon } from '@hugeicons/core-free-icons';
import type { BlockContext, BlockType } from '@/components/session/blocks';
import { ApplicationPicker } from '@/components/session/application-picker';
import { ScreenKeyboard } from '@/components/session/screen-keyboard';
import { ScreenNotice, ScreenPermissionHelp } from '@/components/session/screen-notice';
import { WindowPicker } from '@/components/session/window-picker';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { SessionBlock } from '@/host/protocol';
import { cn } from '@/lib/utils';
import { screenBlock, screenOf, screenSource } from '@/session/blocks';
import { describeDisplay, onOwnDisplay, placementOf, setPlacement, usePlacement } from '@/screen/display';
import { describeMeasured, measuring, setMeasuring } from '@/screen/measure';
import { type ScreenProps, windowName } from '@/screen/screens';
import { useScreen } from '@/screen/use-screen';
import { useScreenInput } from '@/screen/use-screen-input';

function ZoomMenu({ scale, onChange }: { scale: number; onChange(scale: number): void }) {
  const zoomed = scale > 1;
  const percent = Math.round(scale * 100);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant={zoomed ? 'secondary' : 'ghost'} size='icon' aria-label={zoomed ? `Zoom view, ${percent}%` : 'Zoom view'}
        title={`Zoom view · ${percent}%`} className={cn(zoomed && 'w-auto min-w-10 px-1.5 text-xs tabular-nums')} />}>
        {zoomed ? `${percent}%` : <HugeiconsIcon icon={ZoomInIcon} strokeWidth={1.8} />}
      </DropdownMenuTrigger>
      <DropdownMenuContent portalLabel='View size' align='end' className='w-48 pointer-coarse:[&_[role=menuitemradio]]:min-h-11'>
        <DropdownMenuRadioGroup value={percent} onValueChange={(value) => onChange(Number(value) / 100)} aria-label='View size'>
          {[100, 150, 200, 300, 400].map((size) => (
            <DropdownMenuRadioItem value={size} key={size} closeOnClick>{size === 100 ? 'Fit to Block' : `${size}%`}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <p className='px-2 py-1.5 text-xs/relaxed text-muted-foreground'>Pinch to zoom. Drag or use the arrow keys to move around. Only your view changes.</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function OwnDisplayMark({ blockId }: { blockId: string }) {
  const display = usePlacement(blockId);
  if (!onOwnDisplay(display)) return null;
  return (
    <span role='img' data-slot='screen-own-display' aria-label='On a virtual display' title='On a virtual display' className='inline-flex shrink-0 text-primary'>
      <HugeiconsIcon icon={MonitorDotIcon} strokeWidth={2} className='size-3.5' />
    </span>
  );
}

type ViewProps = { block: SessionBlock; context: BlockContext };

function ScreenBody({ block, context }: ViewProps) {
  const { controller, session } = context;
  const source = screenOf(block);
  const host = controller.model.hosts.find(({ id }) => id === session.hostId);
  const [picking, setPicking] = useState(false);
  const close = <Button size='sm' variant='outline' onClick={context.onRemove}>Close Block</Button>;
  const list = controller.actions.listScreens;
  if (!source) return (
    <div className='relative flex-1'>
      <ScreenNotice title='Choose a new Screen Block' actions={close}>This Block has no valid source.</ScreenNotice>
    </div>
  );
  const desktop = source.desktop;
  const kept = !!source.binding;
  const available = host?.canScreens && !host.screenIssue && (!desktop || host.canScreenDesktop)
    && (!kept || (host.canAppWindows && host.canScreenDisplays));
  const choose = kept
    ? context.onChooseApp && <Button size='sm' variant='outline' onClick={context.onChooseApp}>Choose a window…</Button>
    : !desktop && list && <Button size='sm' variant='outline' onClick={() => setPicking(true)}>Pick another window</Button>;
  const primary = (
    <Button className='h-8 px-3 pointer-coarse:h-10' onClick={() => context.onViewing?.(true)}>
      {desktop ? 'Open desktop' : kept ? 'Open window' : 'View window'}
    </Button>
  );
  const name = host?.name ?? 'Mac';
  return (
    <div className='@container/screen relative flex min-h-0 min-w-0 flex-1 flex-col' data-slot='screen-block'>
      {!available ? (
        <ScreenNotice desktop={desktop} title={host?.status === 'connected' ? 'Screen sharing unavailable' : `Waiting for ${name}`} actions={close}>
          {host?.status === 'connected'
            ? host?.screenIssue ?? 'Update weave and install weave-screen beside it on the Mac, then restart the Host.'
            : 'The picture will be available when the Host reconnects.'}
        </ScreenNotice>
      ) : context.appView?.kind === 'keeping' ? (
        <ScreenNotice title={`Keeping this window on ${name}…`} busy />
      ) : context.appView?.kind === 'failed' ? (
        <ScreenNotice title='Couldn’t keep this window' actions={<>{choose}{close}</>}>{context.appView.message}</ScreenNotice>
      ) : !context.viewing || (!desktop && !source.pid) ? (
        <ScreenNotice desktop={desktop} title={desktop ? 'Virtual Desktop' : windowName(source)}
          actions={<>{(desktop || !!source.pid) && primary}{!kept && choose}</>}>
          {desktop
            ? `An extra display in the current login on ${name}. Viewers can see anything macOS puts there. Your Mac may rearrange windows. Control starts off.`
            : kept ? `Open only this window on ${name}. Control starts off. Close the Block to return the window to your Mac.`
            : !source.pid ? 'Pick the window again to verify which app owns it.'
              : `View this window on ${name}${source.ownDisplay ? ' on a display of its own' : ' in place'}. Control starts off.`}
        </ScreenNotice>
      ) : (
        <LiveScreen key={screenSource(session.hostId, block)} block={block} context={context} source={source}
          choose={choose} hostName={name} canControl={!!host.canScreenInput} canDisplay={!!host.canScreenDisplays} />
      )}
      {picking && list && !kept && (
        <WindowPicker host={name} load={() => list(session.hostId)} onClose={() => setPicking(false)} onPick={(window) => {
          setPicking(false);
          context.onProps?.(screenBlock(window, block.id).props ?? {});
        }} />
      )}
    </div>
  );
}

/** A normal first frame takes a moment. Offer retry only if it stalls. */
function WaitingForPicture({ desktop, target, retry }: { desktop: boolean; target: string; retry: React.ReactNode }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(timer);
  }, []);
  return <ScreenNotice desktop={desktop} title={`Waiting for the ${target}…`} busy actions={slow && retry} />;
}

type LiveProps = ViewProps & {
  source: ScreenProps;
  hostName: string;
  canControl: boolean;
  canDisplay: boolean;
  choose: React.ReactNode;
};

/** Unmounting this component closes the stream and releases control, even if the same Block remains. */
function LiveScreen({ block, context, source, hostName, canControl, canDisplay, choose }: LiveProps) {
  const { controller, session } = context;
  const { actions } = controller;
  const desktop = Boolean(source.desktop);
  const group = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [control, setControl] = useState<'off' | 'pending' | 'on' | 'released' | 'timeout'>('off');
  const [typing, setTyping] = useState(false);
  const [picking, setPicking] = useState<'bring' | 'return' | 'apps'>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const controlButton = useRef<HTMLButtonElement>(null);
  const { state, placed, scale, setScale, measured, retry, display, ownDisplay, local, input, send, managed, title, keyboardReady, applications } = useScreen(box, canvas, {
    hostId: session.hostId, props: source, canScreens: true, canOwnDisplay: canDisplay, canDesktop: desktop,
    attach: actions.attachScreen, connect: actions.connectScreen, decoder: actions.screenDecoder,
    holdSize: typing || !!picking,
    controlling: control === 'pending' || control === 'on',
    onControl: (granted) => setControl((was) => {
      if (was !== 'pending' && was !== 'on') return was;
      return granted ? 'on' : 'released';
    }),
  });
  useEffect(() => {
    setPlacement(block.id, display);
    return () => setPlacement(block.id, undefined);
  }, [block.id, display]);

  const [dismissed, setDismissed] = useState<string>();
  const live = state.kind === 'showing' || state.kind === 'waiting';
  // The Host accepts window and app requests only after the display has been created.
  const desktopReady = desktop && live && display?.virtual;
  const enabled = canControl && input?.available === true && state.kind === 'showing';
  const inputOn = enabled && control === 'on';
  const requesting = control === 'pending';
  const holding = inputOn || requesting;
  const stop = () => {
    if (holding) send({ focus: { focused: false } });
    setControl('off');
    setTyping(false);
  };
  const leave = () => {
    stop();
    controlButton.current?.focus({ preventScroll: true });
  };
  const { focused } = useScreenInput(box, { enabled: inputOn, placed, send, onEscape: leave });
  useEffect(() => {
    if (!enabled) setControl('off');
    if (!inputOn) setTyping(false);
    if (!desktopReady || (picking === 'apps' && !applications)) setPicking(undefined);
  }, [enabled, inputOn, desktopReady, picking, applications]);
  useEffect(() => {
    if (!requesting) return;
    const timer = setTimeout(() => {
      send({ focus: { focused: false } });
      setControl('timeout');
    }, 5000);
    return () => clearTimeout(timer);
  }, [requesting, send]);
  useEffect(() => {
    if (inputOn) box.current?.focus({ preventScroll: true });
  }, [inputOn]);
  useEffect(() => {
    if (!holding) return;
    const release = () => {
      send({ focus: { focused: false } });
      setControl('off');
      setTyping(false);
    };
    const elsewhere = (event: Event) => {
      if (event.target instanceof Node && !group.current?.contains(event.target)) release();
    };
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', release);
    document.addEventListener('pointerdown', elsewhere, true);
    document.addEventListener('focusin', elsewhere, true);
    return () => {
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', release);
      document.removeEventListener('pointerdown', elsewhere, true);
      document.removeEventListener('focusin', elsewhere, true);
    };
  }, [holding, send]);
  const displayNote = ownDisplay && display && !display.virtual
    ? display.reason || 'The window is still in its original position.'
    : !ownDisplay && display?.virtual
      ? 'Another view moved this window to a display of its own. It returns when all views disconnect.'
      : undefined;
  const desktopEmpty = desktop && managed && !managed.windows.length;
  const inputNote = canControl && input && !input.available && !desktopEmpty ? input.reason || 'Control is unavailable on this Mac.' : undefined;
  const controlNote = control === 'released' ? 'Control was released. Select Control to take over again.'
    : control === 'timeout' ? 'The Mac didn’t confirm control. Try again.' : undefined;
  const selectWindow = inputOn && !keyboardReady;
  const note = managed?.error || displayNote || inputNote || controlNote ||
    (typing && selectWindow ? 'Select a window on the desktop to type.' : undefined);
  const again = <Button size='sm' variant='outline' onClick={retry}>Try again</Button>;
  const disconnect = () => context.onViewing?.(false);
  const target = desktop ? 'Virtual Desktop' : 'window';
  const over = (() => {
    switch (state.kind) {
      case 'unsupported': return <ScreenNotice title='Video decoding unavailable' desktop={desktop}>This device needs a web view with H.264 or HEVC decoding.</ScreenNotice>;
      case 'permission': return <ScreenNotice title={source.binding ? 'Check Mac permissions' : 'Allow Screen Recording'} desktop={desktop} actions={again}>
        {state.message}<ScreenPermissionHelp />
      </ScreenNotice>;
      case 'closed': return source.binding ? (
        <ScreenNotice title='Window no longer assigned' actions={choose}>
          This Mac stopped keeping the window for this Session. Choose an open window to continue.
        </ScreenNotice>
      ) : <ScreenNotice title={desktop ? 'Desktop closed' : 'Window closed'} desktop={desktop}
        actions={desktop ? again : choose}>{desktop ? 'Open the desktop again to continue.' : `${source.app || 'The app'} no longer has this window.`}</ScreenNotice>;
      case 'failed':
      case 'unavailable': return <ScreenNotice title={`Can’t show this ${target}`} desktop={desktop} actions={<>{again}{choose}</>}>{state.message}</ScreenNotice>;
      case 'paused': return <ScreenNotice title='Paused while Weave is in the background' desktop={desktop} />;
      case 'connecting': return <ScreenNotice title={`Connecting to ${hostName}…`} desktop={desktop} busy />;
      case 'reconnecting': return <ScreenNotice title={`Reconnecting to ${hostName}…`} desktop={desktop} busy actions={again}>{state.message}</ScreenNotice>;
      case 'waiting': return state.hidden
        ? <ScreenNotice desktop={desktop} title='Window hidden' actions={choose}>Show this window on {hostName} to continue.</ScreenNotice>
        : <WaitingForPicture desktop={desktop} target={target} retry={again} />;
      case 'showing': return null;
    }
  })();

  return (
    <div ref={group} className='relative flex min-h-0 min-w-0 flex-1 flex-col'
      onKeyDown={(event) => {
        if (!holding || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        leave();
      }}>
      <div className='flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto overscroll-x-contain border-b px-1.5 py-1 text-xs [scrollbar-width:none] pointer-coarse:[&_button]:min-h-9 @max-[18rem]/screen:gap-0 pointer-coarse:[&_button]:min-w-9' role='group' aria-label='Screen controls'>
        <span className='mr-auto flex min-w-0 flex-1 items-center gap-1.5 truncate px-1 text-muted-foreground' title={title || hostName}>
          {requesting ? <Spinner aria-hidden className='size-4' /> : (
            <span className={cn('size-1.5 shrink-0 rounded-full', inputOn ? 'bg-warning' : live ? 'bg-green' : 'bg-muted-foreground/60')} />
          )}
          <span className='truncate @max-[18rem]/screen:sr-only' role='status'>
            {requesting ? 'Requesting…' : inputOn ? 'Control on' : desktop && managed?.windows.length ? `${managed.windows.length} ${managed.windows.length === 1 ? 'window' : 'windows'}` : 'View only'}
            {selectWindow && !typing && <span className='@max-[37rem]/screen:sr-only'> · Select a window to type</span>}
          </span>
        </span>
        {desktopReady && actions.listScreens && (
          <Button variant='outline' className='@max-[27rem]/screen:px-1.5' aria-label='Bring a window here' title='Bring a window here'
            onClick={() => { stop(); setDismissed(undefined); setPicking('bring'); }}>
            <HugeiconsIcon icon={Add01Icon} strokeWidth={1.9} /><span className={cn('@max-[16rem]/screen:hidden', !desktopEmpty && '@max-[21rem]/screen:hidden')}>Bring<span className='@max-[27rem]/screen:hidden'> a window</span></span>
          </Button>
        )}
        {desktopReady && !!managed?.windows.length && (managed.windows.length === 1 ? (
          <Button variant='ghost' size='icon' aria-label='Restore windows' title='Return the window to its original position'
            onClick={() => { stop(); setDismissed(undefined); send({ restore: {} }); }}>
            <HugeiconsIcon icon={Undo03Icon} strokeWidth={1.8} />
          </Button>
        ) : (
          <DropdownMenu onOpenChange={(open) => { if (open) { stop(); setDismissed(undefined); } }}>
            <DropdownMenuTrigger render={<Button variant='ghost' size='icon' aria-label='Manage windows' title='Arrange or return windows' />}>
              <HugeiconsIcon icon={GridViewIcon} strokeWidth={1.8} />
            </DropdownMenuTrigger>
            <DropdownMenuContent portalLabel='Window actions' align='end' className='w-52 pointer-coarse:[&_[role=menuitem]]:min-h-11'>
              <DropdownMenuItem onClick={() => send({ tile: {} })}>
                <HugeiconsIcon icon={GridViewIcon} strokeWidth={1.8} />Tile windows
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => send({ cascade: {} })}>
                <HugeiconsIcon icon={Layers01Icon} strokeWidth={1.8} />Cascade windows
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {actions.listScreens && <DropdownMenuItem onClick={() => setPicking('return')}>
                <HugeiconsIcon icon={AppWindowMacIcon} strokeWidth={1.8} />Return a window…
              </DropdownMenuItem>}
              <DropdownMenuItem onClick={() => send({ restore: {} })}>
                <HugeiconsIcon icon={Undo03Icon} strokeWidth={1.8} />Return all windows
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
        {!holding && (state.kind === 'showing' || (state.kind === 'waiting' && state.resizing)) &&
          <ZoomMenu scale={scale} onChange={setScale} />}
        {inputOn && (
          <Button variant={typing ? 'secondary' : 'ghost'} size='icon' aria-label='Type text' aria-pressed={typing} title='Type text'
            onClick={() => { setTyping(!typing); if (typing) box.current?.focus({ preventScroll: true }); }}>
            <HugeiconsIcon icon={KeyboardIcon} strokeWidth={1.8} />
          </Button>
        )}
        {canControl && live && (
          <Button ref={controlButton} variant={holding ? 'secondary' : 'ghost'} disabled={!enabled} aria-pressed={inputOn}
            aria-label={requesting ? 'Cancel request' : inputOn ? 'Stop controlling' : 'Control'}
            title={holding ? 'Stop controlling (Esc)' : input?.reason || 'Send clicks and keys to this view'}
            className='@max-[21rem]/screen:px-1.5'
            onClick={() => {
              if (holding) return stop();
              setDismissed(undefined);
              setControl('pending');
              send({ focus: { focused: true } });
            }}>
            <HugeiconsIcon icon={Cursor01Icon} strokeWidth={1.8} />
            <span className={holding ? '@max-[20rem]/screen:hidden' : '@max-[21rem]/screen:hidden'}>{requesting ? 'Cancel' : inputOn ? 'Stop' : 'Control'}</span>
          </Button>
        )}
        <Button variant='ghost' size='icon' aria-label='Disconnect screen' title={source.binding ? 'Stop viewing. Keep this window in the Session.' : 'Disconnect screen'} onClick={disconnect}>
          <HugeiconsIcon icon={PowerIcon} strokeWidth={1.8} />
        </Button>
      </div>
      {typing && inputOn && <ScreenKeyboard send={send} ready={keyboardReady} close={() => {
        setTyping(false);
        box.current?.focus({ preventScroll: true });
      }} />}
      {/* Size the stream from this viewport alone. A status change during resize
          must not itself resize the desktop or take the size from another viewer. */}
      <div className='relative flex min-h-0 min-w-0 flex-1 flex-col'>
        <div ref={box} data-slot='screen' role={inputOn ? 'application' : 'group'} aria-label={desktop ? 'Virtual Desktop' : `Window ${windowName(source)}`}
          tabIndex={inputOn || (scale > 1 && !holding) ? 0 : undefined} data-focused={focused || undefined}
          aria-description={scale > 1 && !holding ? 'Arrow keys move the view. Escape fits it to the Block.' : undefined}
          className={cn('relative min-h-0 min-w-0 flex-1 overflow-hidden bg-black/90 outline-none',
            state.kind === 'showing' && 'touch-none select-none',
            !holding && scale > 1 && 'cursor-grab focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing',
            inputOn && 'ring-2 ring-warning ring-inset')}>
          <canvas ref={canvas} data-slot='screen-canvas' aria-hidden
            className={cn('absolute', (state.kind !== 'showing' || !placed || local) && 'invisible')}
            style={placed ? { left: placed.left, top: placed.top, width: placed.width, height: placed.height } : undefined} />
          {over}
          {measured && state.kind === 'showing' && (
            <p data-slot='screen-measured' data-screen-over className='absolute right-1 bottom-1 left-1 rounded bg-black/75 px-1.5 py-0.5 font-mono text-xs text-white'>
              {describeMeasured(measured, describeDisplay(display))}
            </p>
          )}
        </div>
        {live && note && note !== dismissed && (
          <div data-slot='screen-note' data-screen-over role='status'
            className='absolute inset-x-1.5 top-1.5 mx-auto flex max-h-[50%] w-fit max-w-[calc(100%-0.75rem)] items-start gap-1 overflow-y-auto overscroll-contain rounded-lg border bg-popover py-1 pr-1 pl-2.5 text-xs/relaxed text-popover-foreground shadow-md'>
            <span className='min-w-0 flex-1 py-0.5 wrap-anywhere'>{note}</span>
            <Button size='icon-xs' variant='ghost' className='sticky top-0 pointer-coarse:size-9' aria-label='Dismiss' onClick={() => setDismissed(note)}>
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
            </Button>
          </div>
        )}
      </div>
      {desktopReady && picking === 'apps' && applications && (
        <ApplicationPicker host={hostName} applications={applications}
          onWindows={() => setPicking('bring')} onClose={() => setPicking(undefined)} />
      )}
      {desktopReady && picking && picking !== 'apps' && actions.listScreens && (
        <WindowPicker host={hostName} load={() => actions.listScreens!(session.hostId)} managed={managed?.windows ?? []}
          onApplications={picking === 'bring' && applications ? () => setPicking('apps') : undefined}
          returning={picking === 'return'} onClose={() => setPicking(undefined)} onPick={(chosen) => {
            setPicking(undefined);
            const target = { window: chosen.id, pid: chosen.pid };
            send(picking === 'return' ? { returnWindow: target } : { bring: target });
          }} />
      )}
    </div>
  );
}

export const screenBlockType: BlockType = {
  icon: AppWindowMacIcon,
  title: (block) => {
    const props = screenOf(block);
    return props ? windowName(props) : 'Screen';
  },
  mark: (block) => <OwnDisplayMark blockId={block.id} />,
  actions: (block, context) => {
    const on = measuring();
    const props = screenOf(block);
    const host = context.controller.model.hosts.find(({ id }) => id === context.session.hostId);
    const current = placementOf(block.id);
    const display = props && !props.desktop && props.pid && host?.canScreenDisplays && !host.screenIssue && context.onProps
      ? [{
          title: props.ownDisplay
            ? current?.virtual === false ? 'Keep the window in place' : "Move back to the Mac's screen"
            : current?.virtual ? 'Use a separate display when reopening' : 'Move to a display of its own',
          run: () => {
            const { ownDisplay, ...rest } = props;
            context.onProps?.(ownDisplay ? rest : { ...rest, ownDisplay: true });
          },
        }]
      : [];
    return [...display, { title: on ? 'Hide measurements' : 'Show measurements', run: () => setMeasuring(!on) }];
  },
  Body: ScreenBody,
};

/** Placement belongs to the whole Session. Disconnecting only affects this device. */
export const appBlockType: BlockType = {
  icon: AppWindowMacIcon,
  title: (block) => {
    const props = screenOf(block);
    return props ? windowName(props) : 'App window';
  },
  actions: (_block, context) => [
    ...(context.onChooseApp && context.appView?.kind !== 'keeping'
      ? [{ title: 'Replace app window…', run: context.onChooseApp }] : []),
    { title: 'Return window to Mac', run: context.onRemove },
    { title: measuring() ? 'Hide measurements' : 'Show measurements', run: () => setMeasuring(!measuring()) },
  ],
  Body: ScreenBody,
};
