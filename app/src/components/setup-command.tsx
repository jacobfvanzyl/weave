import { useEffect, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AlertCircleIcon, CommandLineIcon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons';
import { platform } from '@/app/platform';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Only fixed setup commands go on the clipboard. A link or an offer contains a one-time code. */
type Command = 'weave pair' | 'weave dispatcher status' | 'weave daemon status' | 'weave hosts add' | 'weave screens permissions --request';

export function SetupCommand({ command }: { command: Command }) {
  const [result, setResult] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (result !== 'copied') return;
    const timer = setTimeout(() => setResult(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await platform().writeClipboard(command);
      setResult('copied');
    } catch {
      setResult('failed');
    }
  };
  return (
    <div className='grid min-w-0 gap-1.5'>
      <div className='flex min-w-0 items-center gap-2 rounded-lg border border-border bg-input-background py-1 pr-1 pl-3'>
        <HugeiconsIcon icon={CommandLineIcon} className='size-4 shrink-0 text-icon-muted' strokeWidth={1.75} aria-hidden />
        <code className='min-w-0 flex-1 text-xs/relaxed text-foreground select-all'>{command}</code>
        <Button type='button' variant='ghost' size='icon-lg' aria-label={`Copy ${command}`} title={result === 'copied' ? 'Copied' : 'Copy command'}
          className={cn('text-muted-foreground pointer-coarse:size-11', result === 'copied' && 'text-success', result === 'failed' && 'text-destructive')}
          onClick={() => void copy()}>
          <HugeiconsIcon icon={result === 'copied' ? Tick02Icon : result === 'failed' ? AlertCircleIcon : Copy01Icon} strokeWidth={1.75} aria-hidden />
        </Button>
      </div>
      <span role='status' className={result === 'failed' ? 'text-xs/relaxed text-destructive' : 'sr-only'}>
        {result === 'failed' ? 'Couldn’t copy. Select the command and copy it manually.' : result === 'copied' ? 'Command copied.' : ''}
      </span>
    </div>
  );
}
