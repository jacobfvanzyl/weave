import { useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { PencilEdit02Icon } from '@hugeicons/core-free-icons';
import { platform } from '@/app/platform';
import { Button } from '@/components/ui/button';

export function QuickNote() {
  const [failed, setFailed] = useState(false);
  const { openCapture } = platform();
  if (!openCapture || document.documentElement.dataset.deviceIdiom !== 'pad') return null;
  return (
    <div>
      <Button
        variant='outline' size='lg' className='h-12 w-full justify-start gap-2.5 rounded-xl bg-card'
        onClick={() => {
          setFailed(false);
          void openCapture().catch(() => setFailed(true));
        }}
      >
        <HugeiconsIcon icon={PencilEdit02Icon} strokeWidth={1.75} />
        Quick note
        <span className='ml-auto text-xs font-normal text-muted-foreground'>Only on this iPad</span>
      </Button>
      {failed && <p role='alert' className='mt-2 text-sm text-destructive'>Couldn’t open this iPad’s note.</p>}
    </div>
  );
}
