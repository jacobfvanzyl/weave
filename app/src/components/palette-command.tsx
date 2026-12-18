import { HugeiconsIcon } from '@hugeicons/react';
import {
  AddSquareIcon, AlertCircleIcon, AppWindowMacIcon, ArrowDown01Icon, ArrowExpand01Icon, ArrowLeft01Icon, ArrowRight01Icon,
  ArrowUp01Icon, BotIcon, BubbleChatIcon, Cancel01Icon, CommandIcon, ComputerTerminal01Icon, Edit02Icon, FileEditIcon,
  FolderAddIcon, GitBranchPlusIcon, GridViewIcon, Home01Icon, ImageActualSizeIcon, LayoutTwoColumnIcon, LayoutTwoRowIcon, LeftToRightListNumberIcon,
  Link01Icon, MinusSignIcon, MonitorDotIcon, PictureInPictureOnIcon, PinIcon, PinOffIcon, Search01Icon, ServerStack01Icon,
  Settings02Icon, SidebarLeftIcon, StopIcon, ZoomInIcon, ZoomOutIcon,
} from '@hugeicons/core-free-icons';
import { type CommandSpec, keysLabel } from '@/app/commands';

const icons: Record<string, Parameters<typeof HugeiconsIcon>[0]['icon']> = {
  'thread.new': BubbleChatIcon, 'terminal.new': ComputerTerminal01Icon, 'screen.desktop': MonitorDotIcon,
  'tree.open': FileEditIcon, 'process.open': ComputerTerminal01Icon,
  'app.window': AppWindowMacIcon, 'screen.window': AppWindowMacIcon, 'block.add': GridViewIcon, 'session.new': AddSquareIcon,
  'worktree.new': GitBranchPlusIcon, 'bot.new': BotIcon, 'session.end': StopIcon, 'project.add': FolderAddIcon,
  'connections.open': ServerStack01Icon, 'settings.open': Settings02Icon,
  'tab.new': AddSquareIcon, 'tab.rename': Edit02Icon, 'tab.balance': GridViewIcon, 'tab.close': Cancel01Icon,
  'tab.moveLeft': ArrowLeft01Icon, 'tab.moveRight': ArrowRight01Icon,
  'block.splitRight': LayoutTwoColumnIcon, 'block.splitDown': LayoutTwoRowIcon, 'block.zoom': ArrowExpand01Icon,
  'block.float': PictureInPictureOnIcon, 'block.minimize': MinusSignIcon, 'block.close': Cancel01Icon,
  'block.focusLeft': ArrowLeft01Icon, 'block.focusRight': ArrowRight01Icon, 'block.focusUp': ArrowUp01Icon, 'block.focusDown': ArrowDown01Icon,
  'thread.find': Search01Icon, 'thread.outline': LeftToRightListNumberIcon, 'thread.changes': FileEditIcon,
  'thread.pin': PinIcon, 'thread.unpin': PinOffIcon, 'thread.copyLink': Link01Icon,
  'note.new': FileEditIcon, 'notes.recent': LeftToRightListNumberIcon,
  'home.open': Home01Icon, 'history.back': ArrowLeft01Icon, 'history.forward': ArrowRight01Icon,
  'work.waiting': AlertCircleIcon, 'sidebar.toggle': SidebarLeftIcon, 'composer.focus': Edit02Icon,
  'view.actualSize': ImageActualSizeIcon, 'view.zoomIn': ZoomInIcon, 'view.zoomOut': ZoomOutIcon,
};

export function PaletteCommand({ command, grouped, aliases }: { command: CommandSpec; grouped: boolean; aliases: boolean }) {
  return (
    <>
      <span className='order-first flex size-6 shrink-0 items-center justify-center text-muted-foreground' aria-hidden>
        <HugeiconsIcon icon={icons[command.id] ?? CommandIcon} strokeWidth={1.7} className='size-[17px]' />
      </span>
      <span className={grouped ? 'sr-only' : 'sr-only shrink-0 text-xs text-muted-foreground sm:not-sr-only'}>{command.group}</span>
      <span className='order-first min-w-0 flex-1 truncate'>{command.title}</span>
      {aliases && command.alias && <code className='shrink-0 text-xs text-muted-foreground'>{`>${command.alias}`}</code>}
      {command.keys && <kbd className='shrink-0 font-sans text-xs text-muted-foreground'>{keysLabel(command.keys)}</kbd>}
    </>
  );
}
