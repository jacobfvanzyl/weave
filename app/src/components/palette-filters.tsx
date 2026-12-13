import { HugeiconsIcon } from '@hugeicons/react';
import { FilterIcon, Link01Icon, PinIcon, PinOffIcon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { filters, type WorkFilter } from '@/session/work-index';

export function PaletteFilters({ selected, apply, copy, pin }: {
  selected: WorkFilter[];
  apply(filter?: WorkFilter): void;
  copy?(): void;
  pin?: { pinned: boolean; toggle(): void };
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size='icon-lg' variant={selected.length ? 'secondary' : 'ghost'} aria-label='Filter results' title='Filter results' />}>
        <HugeiconsIcon icon={FilterIcon} strokeWidth={1.8} className={selected.length ? 'text-primary' : 'text-muted-foreground'} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' portalLabel='Search filters' className='min-w-44 pointer-coarse:[&_[role^=menuitem]]:min-h-10'>
        {pin && (
          <DropdownMenuItem onClick={pin.toggle}>
            <HugeiconsIcon icon={pin.pinned ? PinOffIcon : PinIcon} strokeWidth={1.8} aria-hidden />
            {pin.pinned ? 'Unpin search from Home' : 'Pin search to Home'}
          </DropdownMenuItem>
        )}
        {copy && (
          <>
            <DropdownMenuItem onClick={copy}>
              <HugeiconsIcon icon={Link01Icon} strokeWidth={1.8} aria-hidden />
              Copy search link
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {selected.length > 0 && <DropdownMenuItem onClick={() => apply()}>Clear filters</DropdownMenuItem>}
        {(['is:', 'type:'] as const).map((group) => (
          <div key={group} role='group' aria-label={group === 'is:' ? 'Activity' : 'Kind'}>
            {group === 'type:' && <DropdownMenuSeparator />}
            {(Object.keys(filters) as WorkFilter[]).filter((key) => key.startsWith(group)).map((key) => (
              <DropdownMenuCheckboxItem key={key} checked={selected.includes(key)} closeOnClick onCheckedChange={() => apply(key)}>
                {filters[key]}
              </DropdownMenuCheckboxItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
