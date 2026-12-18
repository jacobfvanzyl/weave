import { useRef, useState } from 'react';
import { inTrial, switchPairing } from '@/app/pairing-profile';
import { platform } from '@/app/platform';
import { composerDrafts } from '@/chat/composer-drafts';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

export function PairingSwitch({ busy }: { busy?: boolean }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string>();
  // Web development sessions use ephemeral keys. Only native devices
  // can switch and come back to both identities.
  if (platform().kind === 'web') return null;
  const label = inTrial ? 'Return to main pairing' : 'Open cloud trial';
  const change = () => {
    for (const draft of composerDrafts.values()) {
      if (draft.selection?.items.length || draft.unsent?.length) {
        setError('Send or remove unsent messages and attachments before switching.');
        return;
      }
    }
    try {
      switchPairing();
    } catch {
      setError('Weave couldn’t save the change. Your current pairing is still open.');
    }
  };
  return (
    <div className='grid gap-2'>
      <AlertDialog>
        <AlertDialogTrigger render={<Button type='button' variant='outline' className='w-full pointer-coarse:min-h-11' disabled={busy} />}>
          {label}
        </AlertDialogTrigger>
        <AlertDialogContent initialFocus={cancel} className='max-h-[calc(var(--app-height)-2rem)] w-[calc(100%-2rem)] overflow-y-auto'>
          <AlertDialogHeader>
            <AlertDialogTitle>{label}?</AlertDialogTitle>
            <AlertDialogDescription>
              {inTrial
                ? 'Weave will reopen with your main pairing. The trial key stays on this device until you forget it.'
                : 'The trial uses a separate device key. Your main pairing stays on this device. Use only synthetic data during the trial.'}
              {' '}Switching reloads this window. Save open edits first. Threads and Processes keep running.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancel} className='pointer-coarse:min-h-11'>Cancel</AlertDialogCancel>
            <AlertDialogAction className='pointer-coarse:min-h-11' onClick={change}>{label}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {error && <p role='alert' className='text-xs text-destructive'>{error}</p>}
    </div>
  );
}
