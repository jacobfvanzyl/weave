// A tab's Blocks on the Mac and the iPad (WVE-203): those docked, in rows and columns with edges
// to drag, each with its own persistent rail; those floating over them; and, at the bottom right,
// the names of the floating ones put away. A docked Block is dragged by its rail to
// another's edge or middle, or to a tab.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowExpand01Icon,
  ArrowShrink01Icon,
  Cancel01Icon,
  FileEditIcon,
  LayoutTwoColumnIcon,
  LayoutTwoRowIcon,
  LeftToRightListNumberIcon,
  Maximize01Icon,
  MinusSignIcon,
  MoreHorizontalIcon,
  PictureInPictureExitIcon,
  PictureInPictureOnIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons';
import { BlockCommands, useBlockCommands } from '@/app/block-commands';
import { keysLabel } from '@/app/commands';
import { tabIndexFor } from '@/components/session/session-tools';
import { NameInput } from '@/components/session/name-input';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { SessionBlock, SessionFloating, SessionFrame, SessionNode, SessionTab } from '@/host/protocol';
import { cn } from '@/lib/utils';
import { THREAD_BLOCK } from '@/session/blocks';
import { type Path, type Side, type Split, type Target, fitFrame, newTab, shares, tabBlocks } from '@/session/layout';

/** What a Block's rail and its edges do to the layout and the view, by Block. */
export type BlockActions = {
  focus(blockId: string): void;
  close(block: SessionBlock): void;
  zoom(blockId: string): void;
  /** Opens New Block for beside it, at the button that asked. */
  split(blockId: string, side: Side, anchor?: Element): void;
  /** Floats a docked Block over its tab, or docks a floating one. */
  float(block: SessionBlock): void;
  /** Puts a floating Block away as its name, or brings it back. */
  minimize(block: SessionBlock, minimized: boolean): void;
  move(block: SessionBlock, target: Target): void;
  resize(path: Path, sizes: number[]): void;
  frame(blockId: string, frame: SessionFrame): void;
};

export type TabProps = {
  /** The Block with the keyboard. */
  focusedId?: string;
  /** The Block filling the tab. */
  zoomedId?: string;
  actions: BlockActions;
  title(block: SessionBlock): string;
  mark(block: SessionBlock): ReactNode;
  /** Its type's icon, before its name in its rail. */
  icon?(block: SessionBlock): IconSvgElement | undefined;
  body(block: SessionBlock): ReactNode;
  /** What a Block's type offers in its rail's menu. */
  menu(block: SessionBlock): BlockAction[];
  /** Names what the Block shows, where its type's names are the person's to give. */
  rename?(block: SessionBlock): ((name: string) => void | Promise<void>) | undefined;
  /** How many Blocks the tab has: one alone has nothing to zoom over. */
  inTab: number;
  /** Whether the Block with the keyboard is marked: when the tab shows others to tell it from. */
  marksFocus: boolean;
  /**
   * A Block that stays where it is, as a Bot's Thread Block (WVE-178): not dragged, floated,
   * minimized or closed. Device-local things, focus and zoom, still work.
   */
  locked?: string;
  /** Whether a Block may be dropped at a target; anywhere when not given. */
  allows?(block: SessionBlock, target: Target): boolean;
};

/**
 * The edge of the Block with the keyboard, where its tab shows others to tell it from: its border
 * in Mocha's blue at half strength (`--block-focus`), and a ring just outside it, so nothing moves as the keyboard does.
 */
const FOCUS_EDGE = 'border-block-focus ring-1 ring-block-focus';

/**
 * A docked Block: a rounded card with a thin edge, 4px in from the tab's sides and bottom, flush
 * under the Session's rail, and 8px from the next (`Divider`). Its shadow is the background, as wide as that inset: it fills the corners
 * outside its rounding, so a terminal drawn natively beneath the page (the iPad's) shows no square
 * corners there, where the page above it is otherwise clear.
 */
const BLOCK_CARD = 'overflow-hidden rounded-xl border border-border shadow-[0_0_0_4px_var(--background)]';

/** A Block's surface, its rail's row included: a thread's is its chat's, any other's a terminal's. */
const surface = (block: SessionBlock) => block.type === THREAD_BLOCK ? 'bg-chat-background' : 'bg-block-background';

/** Something a Block's type offers of its own. */
export type BlockAction = { title: string; destructive?: boolean; run(anchor?: Element): void };

/** An icon, as the icon set gives them. */
type IconSvgElement = Parameters<typeof HugeiconsIcon>[0]['icon'];

/** The least share of a split a Block keeps when its edge is dragged. */
const MIN_SHARE = 0.1;
/** How far a Block's handle moves under the pointer before the Block is being dragged, in pixels. */
const DRAG_START = 8;
/** How much of a Block, in from each edge, docks what's dropped there beside it; its middle swaps the two. */
const EDGE = 0.25;

/** Has an element keep a pointer until it lifts, where the browser can. */
function keepPointer(element: Element, pointerId: number) {
  try {
    element.setPointerCapture?.(pointerId);
  } catch {
    // The pointer has gone already.
  }
}

type Drop = { target: Target; rect: { left: number; top: number; width: number; height: number } };

/**
 * Where a Block dragged to `x`, `y` would go: beside the docked Block there, when it's over one of
 * its edges, in its place when it's over its middle, or to a tab.
 */
function dropAt(x: number, y: number, dragged: string): Drop | undefined {
  const under = document.elementFromPoint(x, y);
  const tab = under?.closest<HTMLElement>('[data-tab-drop]');
  if (tab) {
    const rect = tab.getBoundingClientRect();
    const id = tab.dataset.tabDrop ?? '';
    return { target: id === 'new' ? { newTab: newTab() } : { tab: id }, rect };
  }
  const over = under?.closest<HTMLElement>('[data-block]');
  const anchor = over?.dataset.block;
  if (!over || !anchor || anchor === dragged) return undefined;
  const rect = over.getBoundingClientRect();
  const across = (x - rect.left) / rect.width;
  const down = (y - rect.top) / rect.height;
  const edge = Math.min(across, 1 - across, down, 1 - down);
  if (edge > EDGE) return { target: { swap: anchor }, rect };
  const side: Side = edge === across ? 'left' : edge === 1 - across ? 'right' : edge === down ? 'up' : 'down';
  const half = {
    left: { left: rect.left, top: rect.top, width: rect.width / 2, height: rect.height },
    right: { left: rect.left + rect.width / 2, top: rect.top, width: rect.width / 2, height: rect.height },
    up: { left: rect.left, top: rect.top, width: rect.width, height: rect.height / 2 },
    down: { left: rect.left, top: rect.top + rect.height / 2, width: rect.width, height: rect.height / 2 },
  }[side];
  return { target: { beside: anchor, side }, rect: half };
}

/**
 * Dragging a docked Block by its rail: past a few pixels it's being moved, a frame shows where it
 * would land, and letting go there moves it. A press that goes nowhere stays a click.
 */
function useBlockDrag(move: BlockActions['move'], allows?: TabProps['allows']) {
  const [drag, setDrag] = useState<{ block: SessionBlock; title: string; x: number; y: number; drop?: Drop }>();
  const start = (event: ReactPointerEvent, block: SessionBlock, title: string) => {
    if (event.button !== 0) return;
    // The press selects nothing, and once it's a drag the rail keeps the pointer: what it passes
    // over, a thread's text or a terminal, hears nothing of it.
    event.preventDefault();
    const handle = event.currentTarget;
    const from = { x: event.clientX, y: event.clientY };
    let moving = false;
    let latest: Drop | undefined;
    const moved = (next: PointerEvent) => {
      if (!moving && Math.hypot(next.clientX - from.x, next.clientY - from.y) < DRAG_START) return;
      if (!moving) {
        keepPointer(handle, next.pointerId);
        document.body.style.userSelect = 'none';
        document.body.style.setProperty('-webkit-user-select', 'none');
      }
      moving = true;
      latest = dropAt(next.clientX, next.clientY, block.id);
      // A target refused, as one before a Bot's Thread Block, shows nothing and takes nothing.
      if (latest && allows && !allows(block, latest.target)) latest = undefined;
      setDrag({ block, title, x: next.clientX, y: next.clientY, ...(latest ? { drop: latest } : {}) });
    };
    const done = (next: PointerEvent) => {
      window.removeEventListener('pointermove', moved);
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      document.body.style.userSelect = '';
      document.body.style.removeProperty('-webkit-user-select');
      setDrag(undefined);
      if (moving && latest && next.type === 'pointerup') move(block, latest.target);
    };
    window.addEventListener('pointermove', moved);
    window.addEventListener('pointerup', done);
    window.addEventListener('pointercancel', done);
  };
  const overlay = drag && (
    <>
      {drag.drop && (
        <div data-slot='drop-frame' aria-hidden='true' className='pointer-events-none fixed z-50 rounded-md border-2 border-primary bg-primary/15'
          style={{ left: drag.drop.rect.left, top: drag.drop.rect.top, width: drag.drop.rect.width, height: drag.drop.rect.height }} />
      )}
      <div aria-hidden='true' className='pointer-events-none fixed z-50 max-w-48 truncate rounded-md border border-border bg-popover px-2 py-1 text-xs shadow-md'
        style={{ left: drag.x + 12, top: drag.y + 12 }}>
        {drag.title}
      </div>
    </>
  );
  return { start, overlay };
}

type Drag = ReturnType<typeof useBlockDrag>;

type MenuAction = BlockAction & { takesFocus?: boolean };
type RailAction = MenuAction & {
  label: string;
  hint?: string;
  icon: IconSvgElement;
  pressed?: boolean;
  text?: string;
};

/** Count buttons at this Block's width and this pointer's target size. Keep space for a
 * readable title (two names on the phone), then give the shared controls first choice. */
function useRailRoom(picker: boolean) {
  const rail = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<Element | null>(null);
  const [slots, setSlots] = useState(Infinity);
  useLayoutEffect(() => {
    const row = rail.current;
    const button = more.current;
    if (!row || !button) return;
    const measure = () => {
      const width = row.clientWidth;
      const step = button.offsetWidth + 1;
      if (!width || step <= 1) return;
      const title = picker ? 156 : 112;
      const minimum = width >= step * 2 + 56 ? 2 : 1;
      previousFocus.current = row.contains(document.activeElement) ? document.activeElement : null;
      setSlots(Math.max(minimum, Math.floor((width - title) / step)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const resize = new ResizeObserver(measure);
    resize.observe(row);
    resize.observe(button);
    return () => resize.disconnect();
  }, [picker]);
  // A resize can move the focused button into the menu. Hand focus to its trigger.
  useLayoutEffect(() => {
    const previous = previousFocus.current;
    previousFocus.current = null;
    if (previous && !previous.isConnected && document.activeElement === document.body) more.current?.focus({ preventScroll: true });
  }, [slots]);
  return { rail, more, slots };
}

/** A Block's own tools precede the same trailing controls in every rail. The phone
 * shows one Block at a time and uses the name area to switch between them. */
export function BlockRail({ block, among, floating = false, drag, onHandle, ...props }: TabProps & {
  block: SessionBlock;
  /** The Blocks to pick between on the phone, this one among them. */
  among?: SessionBlock[];
  floating?: boolean;
  drag?: Drag;
  onHandle?(event: ReactPointerEvent): void;
}) {
  const { actions, title, mark } = props;
  const name = title(block);
  const zoomed = props.zoomedId === block.id;
  const pinned = props.locked === block.id;
  const handle = !pinned && Boolean(onHandle ?? drag);
  const picker = !!among && among.length > 1;
  const { rail, more, slots } = useRailRoom(picker);
  const commands = useBlockCommands();
  const [renaming, setRenaming] = useState<string>();
  const rename = props.rename?.(block);
  const editing = rename && renaming === block.id;
  const [menuOpen, setMenuOpen] = useState(false);
  const takesFocus = useRef(false);
  useEffect(() => {
    if (picker) rail.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [block.id, picker, editing]);

  const tools: RailAction[] = [];
  if (commands['thread.changes']) tools.push({
    title: 'Review changes…', label: 'Review thread changes', text: 'Changes', icon: FileEditIcon, run: commands['thread.changes'],
  });
  if (commands['thread.outline']) tools.push({
    title: 'Thread outline…', label: 'Thread outline', hint: `Thread outline (${keysLabel('Mod+Shift+O')})`,
    icon: LeftToRightListNumberIcon, run: commands['thread.outline'],
  });
  if (commands['thread.find']) tools.push({
    title: block.type === THREAD_BLOCK ? 'Find in thread…' : 'Find in terminal…', label: 'Find in Block',
    hint: `Find (${keysLabel('Mod+F')})`, icon: Search01Icon, run: commands['thread.find'], takesFocus: true,
  });

  const layout: RailAction[] = [];
  if (!among) {
    if (!floating) layout.push(
      { title: 'Split Right', label: `Split ${name} right`, icon: LayoutTwoColumnIcon, run: (at) => actions.split(block.id, 'right', at), takesFocus: true },
      { title: 'Split Down', label: `Split ${name} down`, icon: LayoutTwoRowIcon, run: (at) => actions.split(block.id, 'down', at), takesFocus: true },
    );
    if (!pinned) layout.push({
      title: floating ? 'Dock' : 'Float', label: floating ? `Dock ${name}` : `Float ${name}`,
      icon: floating ? PictureInPictureExitIcon : PictureInPictureOnIcon, run: () => actions.float(block),
    });
    if (floating && !pinned) layout.push({ title: 'Minimize', label: `Minimize ${name}`, icon: MinusSignIcon, run: () => actions.minimize(block, true) });
    if (props.inTab > 1 || zoomed) layout.push({
      title: zoomed ? 'Unzoom' : 'Zoom', label: zoomed ? `Unzoom ${name}` : `Zoom ${name}`,
      icon: zoomed ? ArrowShrink01Icon : ArrowExpand01Icon, pressed: zoomed, run: () => actions.zoom(block.id),
    });
  }
  const close: RailAction | undefined = pinned ? undefined : {
    title: 'Close', label: `Close ${name}`, icon: Cancel01Icon, run: () => actions.close(block), destructive: true,
  };

  // Keep Split Right and Split Down together. At the smallest widths More alone
  // still reaches every action, including Close, without scrolling past the title.
  const showClose = close && slots >= 2;
  const room = slots - (showClose ? 2 : 1);
  const layoutCount = layout.length <= room ? layout.length : room >= 2 ? 2 : 0;
  const toolCount = layoutCount === layout.length ? Math.max(0, room - layoutCount) : 0;
  const own: MenuAction[] = [];
  if (rename) own.push({ title: 'Rename Block…', run: () => setRenaming(block.id), takesFocus: true });
  if (commands['composer.focus']) own.push({ title: 'Focus the Composer', run: commands['composer.focus'], takesFocus: true });
  own.push(...props.menu(block));
  const groups = [tools.slice(toolCount), own, layout.slice(layoutCount), close && !showClose ? [close] : []].filter((items) => items.length);
  const buttonSize = among ? 'size-11 rounded-lg' : 'rounded-md pointer-coarse:size-10';
  const button = (item: RailAction) => (
    <Button key={item.title} size='icon' variant='ghost' aria-label={item.label} title={item.hint ?? item.title}
      aria-pressed={item.pressed} onClick={(event) => item.run(event.currentTarget)}
      className={cn(buttonSize, 'focus-visible:ring-inset', item.text && '@[36rem]/rail:w-auto @[36rem]/rail:gap-1.5 @[36rem]/rail:px-2')}>
      <HugeiconsIcon icon={item.icon} strokeWidth={1.8} />
      {item.text && <span className='hidden @[36rem]/rail:inline'>{item.text}</span>}
    </Button>
  );

  // The name and empty space are the handle. A menu in a portal also bubbles through this row.
  const grab = (event: ReactPointerEvent) => {
    if (!handle || editing) return;
    if (event.target instanceof Element && event.target.closest('button, input, [role="menu"]')) return;
    if (onHandle) onHandle(event);
    else drag?.start(event, block, name);
  };
  const typeIcon = props.icon?.(block);
  return (
    <div ref={rail} data-slot='block-rail' onPointerDown={grab}
      className={cn('@container/rail flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border/60 px-1 text-xs text-muted-foreground',
        among ? 'h-11' : 'h-9 bg-muted/15 pointer-coarse:h-11', among && surface(block), handle && 'cursor-grab touch-none')}>
      {picker && !editing ? (
        <div role='tablist' aria-label='Blocks in this tab' className='flex h-full min-w-0 flex-1 items-stretch overflow-x-auto overscroll-x-contain [scrollbar-width:none]'>
          {among.map((listed, index) => {
            const selected = listed.id === block.id;
            return (
              <div key={listed.id} role='tab' tabIndex={selected ? 0 : -1} aria-selected={selected} title={title(listed)}
                className={cn('flex min-w-0 cursor-default items-center gap-1.5 border-b-2 border-transparent px-2 text-muted-foreground outline-none focus-visible:bg-accent',
                  among.length === 2 ? 'flex-1 justify-center' : 'max-w-[65%] shrink-0', selected && 'border-primary text-foreground')}
                onClick={() => actions.focus(listed.id)}
                onDoubleClick={() => { if (props.rename?.(listed)) setRenaming(listed.id); }}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
                  const to = tabIndexFor(event.key, index, among.length);
                  if (to === undefined) return;
                  event.preventDefault();
                  actions.focus(among[to].id);
                  event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
                }}>
                {mark(listed)}
                <span className='truncate'>{title(listed)}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div data-slot='block-title' title={name} className='flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden pl-1.5 font-medium text-foreground'>
          {typeIcon && <HugeiconsIcon icon={typeIcon} strokeWidth={2} aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground @max-[9rem]/rail:hidden' />}
          {mark(block)}
          {editing
            ? <NameInput label='Block name' name={name} maxLength={200} className='w-44' onKeep={rename} onDone={() => setRenaming(undefined)} />
            : <span className='truncate' onDoubleClick={() => { if (rename) setRenaming(block.id); }}>{name}</span>}
        </div>
      )}
      {tools.length > 0 && toolCount > 0 && (
        <div data-slot='block-tools' role='group' aria-label={`Tools for ${name}`} className='flex shrink-0 items-center gap-px border-r pr-1'>
          {tools.slice(0, toolCount).map(button)}
        </div>
      )}
      <div data-slot='block-actions' className='flex shrink-0 items-center gap-px'>
        {layout.slice(0, layoutCount).map(button)}
        <DropdownMenu open={menuOpen} onOpenChange={(open) => {
          if (open) takesFocus.current = false;
          setMenuOpen(open);
        }}>
          <DropdownMenuTrigger disabled={!groups.length} render={<Button ref={more} size='icon' variant='ghost' aria-label={`${name} actions`} title='More'
            className={cn(buttonSize, 'focus-visible:ring-inset')} />}>
            <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
          </DropdownMenuTrigger>
          <DropdownMenuContent portalLabel='Block actions' finalFocus={() => !takesFocus.current} align='end'
            className='w-auto min-w-44 pointer-coarse:[&_[role=menuitem]]:min-h-11'>
            {groups.map((items, index) => (
              <DropdownMenuGroup key={items[0].title}>
                {index > 0 && <DropdownMenuSeparator />}
                {items.map((item) => (
                  <DropdownMenuItem key={item.title} variant={item.destructive ? 'destructive' : undefined} onClick={() => {
                    takesFocus.current = !!item.takesFocus;
                    // Let the menu item finish handling the press before moving focus
                    // into an existing field or a second menu anchored to this trigger.
                    const anchor = more.current ?? undefined;
                    if (item.takesFocus) queueMicrotask(() => item.run(anchor));
                    else item.run(anchor);
                  }}>{item.title}</DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {showClose && button(close)}
      </div>
    </div>
  );
}

/** What fills a Block under its rail. */
const Body = ({ block, body }: { block: SessionBlock; body: TabProps['body'] }) => (
  <div data-block-id={block.id} tabIndex={-1} className='flex min-h-0 min-w-0 flex-1 flex-col'>
    {body(block)}
  </div>
);

/** A Block in its place in the tab's tree, or the one zoomed to fill the tab. */
function DockedBlock({ block, drag, floating, ...props }: TabProps & { block: SessionBlock; drag?: Drag; floating?: boolean }) {
  const { actions, focusedId } = props;
  const focused = block.id === focusedId;
  return (
    <div role='group' data-slot='docked-block' data-block={block.id} data-focused={focused || undefined}
      data-focus-edge={(focused && props.marksFocus) || undefined} aria-label={`Block, ${props.title(block)}`}
      className={cn('group/block relative isolate flex min-h-0 min-w-0 flex-1 flex-col', BLOCK_CARD, surface(block), focused && props.marksFocus && FOCUS_EDGE)}
      onFocusCapture={() => { if (!focused) actions.focus(block.id); }}
      onPointerDownCapture={() => { if (!focused) actions.focus(block.id); }}>
      <BlockCommands>
        <BlockRail {...props} block={block} drag={drag} floating={floating} />
        <Body key={block.id} block={block} body={props.body} />
      </BlockCommands>
    </div>
  );
}

/**
 * The gap between two docked Blocks of a split, 8px, dragged to share their space out again: a
 * line shows in it under the pointer, and while it's dragged. Above the Blocks' shadows, which
 * fill the gap with the background.
 */
function Divider({ row, onDrag, onDone }: { row: boolean; onDrag(position: { x: number; y: number }): void; onDone(): void }) {
  const [dragging, setDragging] = useState(false);
  return (
    <div role='separator' aria-orientation={row ? 'vertical' : 'horizontal'} aria-label='Resize Blocks' data-slot='block-divider'
      className={cn(
        "relative z-10 shrink-0 touch-none after:pointer-events-none after:absolute after:rounded-full after:content-[''] hover:after:bg-border",
        row ? 'w-2 cursor-col-resize after:inset-y-2 after:left-[3px] after:w-0.5' : 'h-2 cursor-row-resize after:inset-x-2 after:top-[3px] after:h-0.5',
        dragging && 'after:bg-primary hover:after:bg-primary',
      )}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => { if (dragging) onDrag({ x: event.clientX, y: event.clientY }); }}
      onPointerUp={() => {
        if (!dragging) return;
        setDragging(false);
        onDone();
      }}
      onPointerCancel={() => setDragging(false)}>
      {/* A little wider than the gap, so a finger finds it. */}
      <span aria-hidden='true' className={cn('absolute z-10', row ? '-inset-x-0.5 inset-y-0' : 'inset-x-0 -inset-y-0.5')} />
    </div>
  );
}

function SplitView({ node, path, drag, ...props }: TabProps & { node: Split; path: Path; drag?: Drag }) {
  const row = node.kind === 'row';
  const container = useRef<HTMLDivElement>(null);
  // The shares while an edge is dragged, until the layout has them.
  const [live, setLive] = useState<number[]>();
  const saved = shares(node);
  useEffect(() => setLive(undefined), [saved.join(' ')]);
  const sizes = live?.length === saved.length ? live : saved;
  const dragEdge = (index: number, position: { x: number; y: number }) => {
    const rect = container.current?.getBoundingClientRect();
    if (!rect) return;
    const at = row ? (position.x - rect.left) / rect.width : (position.y - rect.top) / rect.height;
    const before = sizes.slice(0, index - 1).reduce((sum, size) => sum + size, 0);
    const pair = sizes[index - 1] + sizes[index];
    const least = Math.min(MIN_SHARE, pair / 2);
    const first = Math.min(pair - least, Math.max(least, at - before));
    setLive(sizes.map((size, child) => child === index - 1 ? first : child === index ? pair - first : size));
  };
  return (
    <div ref={container} data-slot='block-split' className={cn('flex min-h-0 min-w-0 flex-1', row ? 'flex-row' : 'flex-col')}>
      {node.children.map((child, index) => (
        <Fragment key={index}>
          {index > 0 && <Divider row={row} onDrag={(position) => dragEdge(index, position)} onDone={() => { if (live) props.actions.resize(path, live); }} />}
          <div className='flex min-h-0 min-w-0' style={{ flex: `${sizes[index]} 1 0%` }}>
            <NodeView {...props} node={child} path={[...path, index]} drag={drag} />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

function NodeView({ node, path, drag, ...props }: TabProps & { node: SessionNode; path: Path; drag?: Drag }) {
  if (node.kind === 'block') return <DockedBlock {...props} block={{ id: node.id, type: node.type, ...(node.props ? { props: node.props } : {}) }} drag={drag} />;
  if (node.kind === 'row' || node.kind === 'column') return <SplitView {...props} node={node} path={path} drag={drag} />;
  return null;
}

/** A Block over the tab's docked ones: its rail moves it, and its corner sizes it. */
function FloatingBlock({ item, bounds, ...props }: TabProps & { item: SessionFloating; bounds(): DOMRect | undefined }) {
  const { actions, focusedId } = props;
  const { block } = item;
  const [live, setLive] = useState<SessionFrame>();
  useEffect(() => setLive(undefined), [item.frame.x, item.frame.y, item.frame.width, item.frame.height]);
  const frame = live ?? item.frame;
  const focused = block.id === focusedId;
  const track = (event: ReactPointerEvent, change: (from: SessionFrame, dx: number, dy: number) => SessionFrame) => {
    const rect = bounds();
    if (!rect || event.button !== 0) return;
    event.preventDefault();
    const from = frame;
    const origin = { x: event.clientX, y: event.clientY };
    let latest: SessionFrame | undefined;
    const handle = event.currentTarget;
    const moved = (next: PointerEvent) => {
      if (!latest) keepPointer(handle, next.pointerId);
      latest = fitFrame(change(from, (next.clientX - origin.x) / rect.width, (next.clientY - origin.y) / rect.height));
      setLive(latest);
    };
    const done = () => {
      window.removeEventListener('pointermove', moved);
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      if (latest) actions.frame(block.id, latest);
    };
    window.addEventListener('pointermove', moved);
    window.addEventListener('pointerup', done);
    window.addEventListener('pointercancel', done);
  };
  const style: CSSProperties = { left: `${frame.x * 100}%`, top: `${frame.y * 100}%`, width: `${frame.width * 100}%`, height: `${frame.height * 100}%` };
  return (
    <div role='group' data-slot='floating-block' data-focused={focused || undefined} data-focus-edge={(focused && props.marksFocus) || undefined}
      aria-label={`Floating, ${props.title(block)}`} style={style}
      className={cn(
        'group/block absolute z-10 flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-border shadow-xl',
        surface(block),
        focused && props.marksFocus && FOCUS_EDGE,
      )}
      onFocusCapture={() => { if (!focused) actions.focus(block.id); }}
      onPointerDownCapture={() => { if (!focused) actions.focus(block.id); }}>
      <BlockCommands>
        <BlockRail {...props} block={block} floating
          onHandle={(event) => track(event, (from, dx, dy) => ({ ...from, x: from.x + dx, y: from.y + dy }))} />
        <Body key={block.id} block={block} body={props.body} />
      </BlockCommands>
      <div role='separator' aria-label={`Resize ${props.title(block)}`} className='absolute right-0 bottom-0 z-10 size-4 cursor-nwse-resize touch-none'
        onPointerDown={(event) => track(event, (from, dx, dy) => ({ ...from, width: from.width + dx, height: from.height + dy }))} />
    </div>
  );
}

/**
 * The floating Blocks put away, one above another at the tab's bottom right: each its mark and
 * name, which brings it back where it floated.
 */
function MinimizedBlocks({ blocks, ...props }: TabProps & { blocks: SessionBlock[] }) {
  if (blocks.length === 0) return null;
  return (
    <div role='group' aria-label='Minimized Blocks' data-slot='minimized-blocks' className='absolute right-2 bottom-2 z-20 flex max-w-64 flex-col items-end gap-1'>
      {blocks.map((block) => {
        const name = props.title(block);
        return (
          <button key={block.id} type='button' data-slot='minimized-block' aria-label={`Maximize ${name}`} title='Maximize'
            className='flex h-7 max-w-full items-center gap-1.5 rounded-md border border-border bg-popover pr-1.5 pl-2 text-xs text-foreground shadow-md outline-none hover:bg-accent focus-visible:bg-accent'
            onClick={() => props.actions.minimize(block, false)}>
            {props.mark(block)}
            <span className='truncate'>{name}</span>
            <HugeiconsIcon icon={Maximize01Icon} strokeWidth={2} className='size-3.5 shrink-0 text-icon-muted' />
          </button>
        );
      })}
    </div>
  );
}

/**
 * A tab: its docked Blocks, those floating over them and the names of those put away, or the one
 * Block zoomed to fill it. `empty` shows in a tab with nothing docked.
 */
export function TabBlocks({ tab, empty, ...props }: TabProps & { tab: SessionTab; empty: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const drag = useBlockDrag(props.actions.move, props.allows);
  const zoomed = props.zoomedId ? tabBlocks(tab).find(({ id }) => id === props.zoomedId) : undefined;
  const floating = tab.floating ?? [];
  return (
    // Inset from the window's edges, so the Blocks' rounded corners show.
    <div ref={body} data-slot='session-tab' role='tabpanel' className='relative flex min-h-0 min-w-0 flex-1 p-1 pt-0'>
      {zoomed
        ? <DockedBlock {...props} block={zoomed} floating={floating.some((item) => item.block.id === zoomed.id)} />
        : tab.root
          ? <NodeView {...props} node={tab.root} path={[]} drag={drag} />
          : empty}
      {!zoomed && floating.filter(({ minimized }) => !minimized).map((item) => (
        <FloatingBlock key={item.block.id} {...props} item={item} bounds={() => body.current?.getBoundingClientRect()} />
      ))}
      <MinimizedBlocks {...props} blocks={floating.filter(({ minimized, block }) => minimized && block.id !== zoomed?.id).map(({ block }) => block)} />
      {drag.overlay}
    </div>
  );
}
