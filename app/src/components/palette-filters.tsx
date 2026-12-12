import { HugeiconsIcon } from '@hugeicons/react';
import { CheckmarkCircle02Icon, FilterIcon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { filters, type WorkFilter } from '@/session/work-index';

export function PaletteFilters({ selected, apply }: { selected: WorkFilter[]; apply(filter?: WorkFilter): void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size='icon-lg' variant={selected.length ? 'secondary' : 'ghost'} aria-label='Filter results' title='Filter results' />}>
        <HugeiconsIcon icon={FilterIcon} strokeWidth={1.8} className={selected.length ? 'text-primary' : 'text-muted-foreground'} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='min-w-40'>
        {selected.length > 0 && <DropdownMenuItem onClick={() => apply()}>Clear filters</DropdownMenuItem>}
        {(['is:', 'type:'] as const).map((group) => (
          <div key={group} role='group' aria-label={group === 'is:' ? 'Activity' : 'Kind'}>
            {group === 'type:' && <DropdownMenuSeparator />}
            {(Object.keys(filters) as WorkFilter[]).filter((key) => key.startsWith(group)).map((key) => (
              <DropdownMenuItem key={key} onClick={() => apply(key)}>
                {filters[key]}
                {selected.includes(key) && <HugeiconsIcon icon={CheckmarkCircle02Icon} strokeWidth={1.8} className='ml-auto size-4 text-primary' />}
              </DropdownMenuItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
