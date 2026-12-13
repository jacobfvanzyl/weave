import type { ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { type Folder01Icon, UnfoldMoreIcon } from '@hugeicons/core-free-icons';
import { cn } from '@/lib/utils';

// The fields the app's dialogs share.

/** A native select, which gives iOS its own picker. */
export function NativeSelect({ className, ...props }: React.ComponentProps<'select'>) {
  return (
    <span className='relative flex w-full min-w-0 items-center'>
      <select
        className={cn(
          'peer h-9 w-full min-w-0 appearance-none truncate rounded-lg border border-input bg-input-background pl-2.5 pr-8 text-base outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-60 md:text-sm/relaxed pointer-coarse:h-11 forced-colors:appearance-auto',
          className,
        )}
        {...props}
      />
      <HugeiconsIcon icon={UnfoldMoreIcon} strokeWidth={2} aria-hidden
        className='pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground peer-disabled:opacity-60 forced-colors:hidden' />
    </span>
  );
}

/** A field that shows a choice and opens its picker in place of the form. */
export function PickerField({ id, icon, iconClassName, title, onOpen, children }: {
  id: string;
  icon: typeof Folder01Icon;
  /** The icon's colour, as a Project's green; muted when none. */
  iconClassName?: string;
  title?: string;
  onOpen(): void;
  children: ReactNode;
}) {
  return (
    <button
      id={id}
      type='button'
      title={title}
      aria-describedby={`${id}-value`}
      className='flex h-9 w-full min-w-0 items-center gap-2 rounded-lg border border-input bg-input-background px-2.5 text-left text-base pointer-coarse:h-11 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 md:text-sm/relaxed'
      onClick={onOpen}
    >
      <HugeiconsIcon icon={icon} strokeWidth={1.75} className={cn('size-3.5 shrink-0', iconClassName ?? 'text-muted-foreground')} aria-hidden />
      <span id={`${id}-value`} className='flex min-w-0 flex-1 items-baseline gap-1.5'>{children}</span>
      <HugeiconsIcon icon={UnfoldMoreIcon} strokeWidth={2} className='size-3.5 shrink-0 text-muted-foreground' aria-hidden />
    </button>
  );
}

/** The directory a path is in, for showing beside its name. */
export const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 1));
