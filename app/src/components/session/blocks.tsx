// The Block types this app draws (ADR 0031, WVE-203): a name and a mark for a Block's rail, and
// what fills the Block. A Block of a type that isn't here shows its type and props as text, the
// floor every device has (ADR 0018).
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { NativeThread } from '@/components/native-thread';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, BubbleChatIcon, ComputerTerminal01Icon } from '@hugeicons/core-free-icons';
import { type AppController, type OpenSession, type TerminalSummary, type ThreadSummary, durableRoute, threadController, threadKey } from '@/app/app-controller';
import { useCommand } from '@/app/commands';
import { openExternal } from '@/app/external-links';
import { platform } from '@/app/platform';
import { useSoftKeyboard } from '@/app/use-soft-keyboard';
import { ActivityIndicator } from '@/components/activity-indicator';
import { PathLabel } from '@/components/path-label';
import { hasRelated } from '@/components/related-threads';
import { ThreadView, askThread } from '@/components/thread-view';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { BlockAction } from '@/components/session/tab-blocks';
import type { SessionBlock } from '@/host/protocol';
import { cn } from '@/lib/utils';
import { APP_BLOCK, NATIVE_BLOCK, nativeOf, REMOTE_THREAD_BLOCK, SCREEN_BLOCK, TERMINAL_BLOCK, THREAD_BLOCK, terminalOf, threadReference } from '@/session/blocks';
import { FONT_SIZE, loadFontSize, onFontSize, setFontSize, type SurfaceState, type TerminalNotice, terminalName, terminalState } from '@/terminal/terminals';
import { useWebTerminal } from '@/terminal/web/use-web-terminal';
import { useTerminalFind } from '@/terminal/web/terminal-find';
import type { AppView } from '@/app/app-window-views';
import { appBlockType, screenBlockType } from '@/components/session/screen-block';

/** What a Block is drawn with: the app, its Session, and how it stands in the layout. */
export type BlockContext = {
  controller: AppController;
  session: OpenSession;
  /** It has the keyboard. */
  focused: boolean;
  /** One explicit keyboard jump, separate from selecting a Block with a pointer. */
  focusRequest?: number;
  /** Shows another thread of the Session, as the one a thread continues in. */
  onOpenThread(key: string): void;
  /** Takes the Block out of the layout, as for one whose thread or terminal is gone. */
  onRemove(): void;
  onCloseRemote?(key: string, name: string, durable: boolean): void;
  onCheckTerminals(): void;
  /** An App Block keeps its assignment while its view and control can stop independently. */
  appView?: AppView;
  onChooseApp?(): void;
  /** Consent to view only this source, held by this device. */
  viewing?: boolean;
  onViewing?(enabled: boolean): void;
  /** The person explicitly picked a new source or placement, shared through the layout. */
  onProps?(props: NonNullable<SessionBlock['props']>): void;
  onSwipeBack?(): void;
};

export type BlockType = {
  /** Its type's icon, as a tab shows the Block it names. */
  icon?: Parameters<typeof HugeiconsIcon>[0]['icon'];
  /** What the Block's rail calls it. */
  title(block: SessionBlock, context: Pick<BlockContext, 'controller' | 'session'>): string;
  /** A mark of what it's doing, beside its name. */
  mark?(block: SessionBlock, context: Pick<BlockContext, 'controller' | 'session'>): ReactNode;
  /** What its rail's menu offers: what's the type's own, every Block having the rest as icons. */
  actions?(block: SessionBlock, context: BlockContext): BlockAction[];
  /**
   * Renames what the Block shows, from its name in the rail, where the name is the person's to
   * give: a thread's. A terminal's follows what's in it, so it has none.
   */
  rename?(block: SessionBlock, context: Pick<BlockContext, 'controller' | 'session'>): ((name: string) => void | Promise<void>) | undefined;
  Body(props: { block: SessionBlock; context: BlockContext }): ReactNode;
};

const Notice = ({ children, action }: { children: ReactNode; action?: ReactNode }) => (
  <div className='flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground'>
    <p>{children}</p>
    {action}
  </div>
);

const summaryOf = (block: SessionBlock, { controller, session }: Pick<BlockContext, 'controller' | 'session'>): ThreadSummary | undefined => {
  const ref = threadReference(block, session.hostId);
  return ref ? controller.model.threads.find(({ key }) => key === threadKey(ref.hostId, ref.threadId)) : undefined;
};

const thread: BlockType = {
  icon: BubbleChatIcon,
  title: (block, context) => {
    const summary = summaryOf(block, context);
    if (block.type !== REMOTE_THREAD_BLOCK) return summary?.title || 'New thread';
    const ref = threadReference(block, context.session.hostId);
    const host = context.controller.model.hosts.find(({ id }) => id === ref?.hostId);
    if (ref && ref.hostId === durableRoute(ref.threadId)) {
      const compute = context.controller.model.hosts.find(({ id }) => id === block.props?.computeHostId);
      return 'Durable · ' + (typeof block.props?.name === 'string' ? block.props.name : 'Thread')
        + (compute ? ' · Tools on ' + compute.name : '');
    }
    return (host?.name || 'Remote') + ' · ' + (summary?.title || 'Thread');
  },
  mark: (block, context) => {
    const summary = summaryOf(block, context);
    return <ActivityIndicator activity={summary?.activity} unread={summary ? context.controller.model.unread.has(summary.key) : false} />;
  },
  // Only a local Block owns its Thread. Stopping remote work takes an explicit action.
  actions: (block, context) => {
    const summary = summaryOf(block, context);
    if (!summary || !context.controller.model.open?.[summary.key]) return [];
    return [
      ...(hasRelated(summary, context.controller.model.threads)
        ? [{ title: 'Related threads…', run: () => askThread(summary.key, 'related') }] : []),
      { title: 'Copy thread link', run: () => askThread(summary.key, 'copyLink') },
      { title: 'Thread status', run: () => askThread(summary.key, 'status') },
      block.type === REMOTE_THREAD_BLOCK
        ? { title: 'Close thread…', destructive: true, run: () => context.onCloseRemote?.(summary.key,
          context.controller.model.hosts.find(({ id }) => id === summary.hostId)?.name ?? 'the other Host',
          summary.hostId === durableRoute(summary.threadId)) }
        : { title: 'Delete thread…', destructive: true, run: () => askThread(summary.key, 'delete') },
    ];
  },
  // An open thread's title, for every client, where its Host renames them. Nothing typed keeps the one it has.
  rename: (block, context) => {
    const summary = summaryOf(block, context);
    const host = context.controller.model.hosts.find(({ id }) => id === summary?.hostId);
    if (!summary || !host?.canRename || summary.state !== 'open') return undefined;
    return (title) => title.trim() ? context.controller.actions.renameThread(summary.key, title) : undefined;
  },
  Body({ block, context }) {
    const { controller, session } = context;
    const ref = threadReference(block, session.hostId);
    if (!ref) return <Notice>This Block names no thread.</Notice>;
    const key = threadKey(ref.hostId, ref.threadId);
    const open = controller.model.open?.[key];
    const host = controller.model.hosts.find(({ id }) => id === ref.hostId)
      ?? controller.model.durableRoutes?.find(({ id }) => id === ref.hostId);
    if (!host && ref.hostId === durableRoute(ref.threadId)) {
      return <Notice>{controller.model.threadErrors?.[key] ?? 'Durable Thread unavailable.'}</Notice>;
    }
    if (!host && block.type === REMOTE_THREAD_BLOCK) return <Notice>The owning Host is unavailable.</Notice>;
    if (open) {
      return (
        <ThreadView controller={threadController(controller, key)} thread={open} focused={context.focused} focusRequest={context.focusRequest} chrome='block'
          onOpenThread={context.onOpenThread} onSwipeBack={context.onSwipeBack} onDeleted={context.onRemove} />
      );
    }
    const failure = controller.model.threadErrors?.[key];
    if (failure) {
      return <Notice action={<Button size='sm' variant='outline' onClick={context.onRemove}>Remove from the layout</Button>}>{failure}</Notice>;
    }
    if (host && host.status !== 'connected') return <Notice>{host.name} isn't connected.</Notice>;
    return <Notice><Spinner className='mr-1.5 w-5 h-4' aria-hidden />Opening the thread…</Notice>;
  },
};

/** Activity in a Terminal title, with the command or status available to assistive technology. */
export function TerminalMark({ terminal }: { terminal: TerminalSummary }) {
  const state = terminalState(terminal);
  if (state.kind === 'idle') return null;
  const mark = state.kind === 'running'
    ? 'wave'
    : state.kind === 'exited'
      ? state.code === 0 ? 'bg-success' : 'bg-destructive'
      : { working: 'wave', blocked: 'bg-warning', error: 'bg-destructive', done: 'bg-success' }[state.state];
  return (
    <span className='inline-flex shrink-0 items-center' title={state.text}>
      {mark === 'wave' ? <Spinner className='size-4' aria-hidden /> : <span aria-hidden className={cn('size-1.5 rounded-full', mark)} />}
      <span className='sr-only'>{state.text}</span>
    </span>
  );
}

/** The keys for the text size of this device's terminals, while one has the keyboard. */
function useFontSizeCommands(focused: boolean, size: number) {
  useCommand('terminal.larger', () => setFontSize(size + FONT_SIZE.step), focused && size < FONT_SIZE.max);
  useCommand('terminal.smaller', () => setFontSize(size - FONT_SIZE.step), focused && size > FONT_SIZE.min);
  useCommand('terminal.actualSize', () => setFontSize(FONT_SIZE.initial), focused && size !== FONT_SIZE.initial);
}

type DrawnProps = {
  terminal: TerminalSummary;
  attach: AppController['actions']['attachTerminal'];
  focused: boolean;
};

/** What a program in a terminal asked the device to show, for a few seconds. */
function useNotice() {
  const [notice, setNotice] = useState<TerminalNotice>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  return [notice, setNotice] as const;
}

/** How a drawn terminal's stream stands, above it: connecting, why it isn't there, or what its program said. */
function TerminalStatus({ state, notice, retry }: { state: SurfaceState; notice?: TerminalNotice; retry(): void }) {
  const status = state.kind === 'connecting'
    ? <><Spinner className='size-4' aria-hidden /> Connecting to the terminal…</>
    : state.kind === 'attached' && state.restore === 'vt'
      ? "This Host's terminals use another Ghostty, so the history from before attaching isn't here."
      : state.kind === 'exited'
        ? `The terminal ended${state.exitCode !== undefined ? ` with exit code ${state.exitCode}` : ''}.`
        : state.kind === 'failed'
          ? state.message
          : notice?.kind === 'notification'
            ? [notice.title, notice.body].filter(Boolean).join(': ')
            : notice?.kind === 'clipboard'
              ? 'Copied to the clipboard.'
              : undefined;
  if (!status) return null;
  return (
    <p role='status' data-slot='terminal-status'
      className='flex shrink-0 items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground'>
      {status}
      {state.kind === 'failed' && <Button size='xs' variant='outline' className='ml-auto' onClick={retry}>Try again</Button>}
    </p>
  );
}

const BAR_KEYS = [
  { title: 'esc', key: 'Escape', label: 'Escape' },
  { title: 'ctrl', key: 'Control', label: 'Control' },
  { title: 'tab', key: 'Tab', label: 'Tab' },
  { title: '←', key: 'ArrowLeft', label: 'Left' },
  { title: '↓', key: 'ArrowDown', label: 'Down' },
  { title: '↑', key: 'ArrowUp', label: 'Up' },
  { title: '→', key: 'ArrowRight', label: 'Right' },
] as const;

/** How long an arrow is held before it repeats, and how often it does, in milliseconds. */
const REPEAT = { after: 400, every: 70 };

/**
 * Esc, Ctrl, Tab and the arrows over a software keyboard, which has none of them, and a key that
 * hides it, which the iPhone's lacks. Ctrl is for the next key, from the bar or the keyboard.
 * Arrows repeat while held. A press leaves the keyboard with the terminal.
 */
function TerminalKeyBar({ control, press }: { control: boolean; press(key: string): void }) {
  const repeating = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stop = () => clearTimeout(repeating.current);
  useEffect(() => stop, []);
  const down = (key: string) => (event: ReactPointerEvent) => {
    event.preventDefault();
    stop();
    press(key);
    if (!key.startsWith('Arrow')) return;
    const again = () => {
      press(key);
      repeating.current = setTimeout(again, REPEAT.every);
    };
    repeating.current = setTimeout(again, REPEAT.after);
  };
  const button = 'h-9 min-w-0 flex-1 rounded-md bg-secondary text-sm text-secondary-foreground select-none touch-manipulation active:bg-accent aria-pressed:bg-primary aria-pressed:text-primary-foreground';
  return (
    <div role='toolbar' aria-label='Terminal keys' data-slot='terminal-key-bar' className='flex shrink-0 gap-1.5 bg-background p-1.5'
      // The terminal keeps the keyboard: a tap here mustn't move it. WebKit moves it on the mouse
      // press it makes after a touch ends, which only cancelling the touch's end stops.
      onTouchEnd={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}>
      {BAR_KEYS.map(({ title, key, label }) => (
        <button key={key} type='button' tabIndex={-1} aria-label={label} aria-pressed={key === 'Control' ? control : undefined} className={button}
          onPointerDown={down(key)} onPointerUp={stop} onPointerCancel={stop} onPointerLeave={stop}>
          {title}
        </button>
      ))}
      <button type='button' tabIndex={-1} aria-label='Hide keyboard' className={button} onPointerDown={down('Hide')}>
        <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} className='mx-auto size-4' />
      </button>
    </div>
  );
}

/** A terminal drawn in the page, on a canvas, by libghostty-vt in WebAssembly (ADR 0032, WVE-205), on every device in the app's shell. */
function PageTerminal({ terminal, attach, focused }: DrawnProps) {
  const host = useRef<HTMLDivElement>(null);
  const fontSize = useSyncExternalStore(onFontSize, loadFontSize);
  const [notice, setNotice] = useNotice();
  const { state, focus, retry, view, focused: typing, control, keys } = useWebTerminal(host, {
    terminalId: terminal.id,
    fontSize,
    attach,
    onNotice: setNotice,
    // The shell opens it in the browser: the app's own window goes nowhere.
    open: (address) => { void openExternal(address); },
    copy: (text) => platform().writeClipboard(text),
    notify: (title, body) => platform().notify?.({ title: title || terminalName(terminal), body }),
  });
  const keyboard = useSoftKeyboard();
  const find = useTerminalFind(view, focused);
  const searching = !!find;
  useFontSizeCommands(focused, fontSize);
  useEffect(() => {
    if (state.kind !== 'attached' || !focused || searching) return;
    // Tabbing into a rail or opening a menu selects its Block too. Leave the
    // keyboard with that control until the person enters the terminal.
    if (document.activeElement?.closest('[data-slot="block-rail"], [role="dialog"], [role="menu"]')) return;
    focus();
  }, [state.kind, focused, focus, searching]);
  return (
    <>
      <TerminalStatus state={state} notice={notice} retry={retry} />
      {/* Keep Find over the canvas so opening it never resizes the program's grid. */}
      <div className='relative flex min-h-0 min-w-0 flex-1 overflow-hidden'>
        <div ref={host} data-slot='page-terminal' role='group' aria-label={`Terminal ${terminalName(terminal)}`}
          className='relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[#1e1e2e]' />
        {find}
      </div>
      {typing && keyboard && <TerminalKeyBar control={control} press={keys} />}
    </>
  );
}

/** A terminal as text, where the device doesn't draw them: what it is and what it's running. */
function TerminalText({ terminal }: { terminal: TerminalSummary }) {
  const state = terminalState(terminal);
  return (
    <div data-slot='terminal-text' className='flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 p-4 text-center text-xs text-muted-foreground'>
      <p className='font-mono text-sm text-foreground'>{terminalName(terminal)}</p>
      {terminal.pwd && <PathLabel path={terminal.pwd} />}
      <p>{state.kind === 'idle' ? (terminal.process ? `Running ${terminal.process}.` : 'Nothing is running in it.') : `${state.text}.`}</p>
      <p className='max-w-xs'>A browser doesn't draw terminals, so it shows what this one is doing. It runs on, and draws in the app on the Mac, the iPad and the iPhone.</p>
    </div>
  );
}

const terminalIn = (block: SessionBlock, session: OpenSession) => session.terminals?.find(({ id }) => id === terminalOf(block));

const terminal: BlockType = {
  icon: ComputerTerminal01Icon,
  title: (block, { session }) => {
    const found = terminalIn(block, session);
    return found ? terminalName(found) : 'Terminal';
  },
  mark: (block, { session }) => {
    const found = terminalIn(block, session);
    return found ? <TerminalMark terminal={found} /> : null;
  },
  actions: (block, { session }) => {
    const found = terminalIn(block, session);
    // Every terminal on this device, where the device draws them.
    if (!found || platform().terminals === 'text') return [];
    const size = loadFontSize();
    return [
      ...(size < FONT_SIZE.max ? [{ title: 'Larger text', run: () => setFontSize(size + FONT_SIZE.step) }] : []),
      ...(size > FONT_SIZE.min ? [{ title: 'Smaller text', run: () => setFontSize(size - FONT_SIZE.step) }] : []),
    ];
  },
  Body({ block, context }) {
    const { session, controller } = context;
    const found = terminalIn(block, session);
    if (!session.terminals) return <Notice><Spinner className='mr-1.5 w-5 h-4' aria-hidden />Listing the terminals…</Notice>;
    if (!found) return <Notice action={<Button size='sm' variant='outline' onClick={context.onCheckTerminals}>Check again</Button>}>Waiting for the Host to confirm this terminal.</Notice>;
    const drawn = platform().terminals;
    if (drawn === 'text') return <TerminalText terminal={found} />;
    return <PageTerminal terminal={found} attach={controller.actions.attachTerminal} focused={context.focused} />;
  },
};

/** The text floor: a Block of a type this app doesn't have, as its type and props. */
const unknown: BlockType = {
  title: (block) => block.type,
  Body({ block }) {
    return (
      <div data-slot='unknown-block' className='min-h-0 flex-1 overflow-auto p-3 text-xs'>
        <p className='text-muted-foreground'>This app has no Block of this type, so here is what it holds.</p>
        <p className='mt-2 font-mono text-foreground'>{block.type}</p>
        <pre className='mt-1 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground'>{JSON.stringify(block.props ?? {}, null, 2)}</pre>
      </div>
    );
  },
};

const native: BlockType = {
  icon: BubbleChatIcon,
  title: (block) => 'Thread ' + (nativeOf(block)?.slice(-7) ?? ''),
  Body: ({ block, context }) => <NativeThread id={nativeOf(block) ?? ''} model={context.controller.model} block />,
};

const types = new Map<string, BlockType>([[NATIVE_BLOCK, native], [THREAD_BLOCK, thread], [REMOTE_THREAD_BLOCK, thread], [TERMINAL_BLOCK, terminal], [SCREEN_BLOCK, screenBlockType], [APP_BLOCK, appBlockType]]);

/** Adds a Block type, or replaces one: its reverse-DNS name, and how it's drawn. */
export const registerBlockType = (type: string, definition: BlockType) => { types.set(type, definition); };

/** How a Block's type is drawn; the text floor for one the app doesn't have. */
export const blockType = (type: string): BlockType => types.get(type) ?? unknown;
