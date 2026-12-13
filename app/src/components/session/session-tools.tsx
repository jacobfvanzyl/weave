import { useEffect, useRef } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons';
import { type CommandId, keysLabel, onCommand, runCommand, tabDigits, useCommandsOn } from '@/app/commands';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { SessionTab } from '@/host/protocol';

/** Keep the bar, keyboard and palette in agreement even after the person rearranges the tabs. */
export function useNumberedTabs(tabs: readonly SessionTab[], show: (id: string) => void) {
  const latest = useRef({ tabs, show });
  latest.current = { tabs, show };
  useEffect(() => {
    if (tabs.length < 2) return;
    const stops = tabDigits.filter((n) => n <= tabs.length || n === 9).map((n) =>
      onCommand(`tab.go${n}`, () => {
        const target = latest.current.tabs.at(n === 9 ? -1 : n - 1);
        if (target) latest.current.show(target.id);
      }));
    return () => stops.forEach((stop) => stop());
  }, [tabs.length]);
}

/** Return the index for a tablist key. The originating tab may have been picked by pointer. */
export function tabIndexFor(key: string, at: number, length: number) {
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  if (key === 'ArrowLeft') return (at + length - 1) % length;
  if (key === 'ArrowRight') return (at + 1) % length;
  if (key === 'Enter' || key === ' ') return at;
}

const groups: CommandId[][] = [
  ['tab.balance'],
  ['work.waiting', 'history.back', 'history.forward', 'home.open', 'palette.open', 'settings.open'],
];

/** Tab and navigation commands that stay available with the sidebar hidden. */
export function SessionTools() {
  const commands = useCommandsOn();
  const menus = groups.map((group) => group.flatMap((id) => commands.find((command) => command.id === id) ?? [])).filter((items) => items.length);
  return (
    <div className='ml-auto flex shrink-0 items-center gap-1 text-muted-foreground'>
      {menus.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size='icon' variant='ghost' aria-label='Session menu' title='Session menu' className='rounded-full pointer-coarse:size-11' />}>
            <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} className='size-4' />
          </DropdownMenuTrigger>
          <DropdownMenuContent portalLabel='Session actions' align='end' className='min-w-56'>
            {menus.map((items, index) => (
              <DropdownMenuGroup key={items[0].id}>
                {index > 0 && <DropdownMenuSeparator />}
                {items.map((command) => (
                  <DropdownMenuItem key={command.id} onClick={() => setTimeout(() => runCommand(command.id), 0)}>
                    {command.title}
                    {command.keys && <DropdownMenuShortcut>{keysLabel(command.keys)}</DropdownMenuShortcut>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
