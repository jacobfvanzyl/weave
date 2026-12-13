import { type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AppWindowMacIcon, MonitorDotIcon } from '@hugeicons/core-free-icons';
import { SetupCommand } from '@/components/setup-command';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

export function ScreenNotice({ desktop, title, children, busy, actions }: {
  desktop?: boolean;
  title: string;
  busy?: boolean;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div data-slot='screen-notice' data-screen-over className='absolute inset-0 flex overflow-auto bg-background px-4 py-3'>
      <div className='m-auto flex max-w-80 min-w-0 flex-col items-center gap-2 text-center'>
        <div className='mb-1 grid size-11 shrink-0 place-items-center rounded-2xl border border-primary/15 bg-primary/10 text-primary'>
          {busy ? <Spinner aria-hidden className='h-5 w-7' /> : <HugeiconsIcon icon={desktop ? MonitorDotIcon : AppWindowMacIcon} className='size-6' strokeWidth={1.6} />}
        </div>
        <h3 className='max-w-full text-sm font-medium wrap-anywhere'>{title}</h3>
        {children && <div className='text-xs/relaxed wrap-anywhere text-muted-foreground'>{children}</div>}
        {actions && <div className='mt-1 flex flex-wrap justify-center gap-1.5 pointer-coarse:[&_button]:min-h-10'>{actions}</div>}
      </div>
    </div>
  );
}

/** Prompts are a local decision at the Mac. This button copies instructions and runs nothing. */
export function ScreenPermissionHelp() {
  return (
    <div className='mt-2 grid gap-2 text-xs'>
      Run this on the Mac to review access.
      <SetupCommand command='weave screens permissions --request' />
    </div>
  );
}
