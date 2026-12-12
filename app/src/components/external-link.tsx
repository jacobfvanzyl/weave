import { useEffect, useState } from 'react';
import { onLinkFailure, openExternal } from '@/app/external-links';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';

const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

/** Show both the host and the exact URL an agent supplied before opening it. */
export function LinkConfirmation({ isOpen, onClose, url }: { isOpen: boolean; onClose(): void; url: string }) {
  return (
    <AlertDialog open={isOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className='wrap-anywhere'>Open a link to {hostOf(url)}?</AlertDialogTitle>
          <AlertDialogDescription className='max-h-[40dvh] overflow-auto break-all font-mono text-xs select-text'>{url}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel autoFocus>Don't open</AlertDialogCancel>
          <AlertDialogAction onClick={() => { onClose(); void openExternal(url); }}>Open</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function LinkFailure() {
  const [failed, setFailed] = useState(false);
  useEffect(() => onLinkFailure(() => setFailed(true)), []);
  return (
    <AlertDialog open={failed} onOpenChange={setFailed}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Couldn’t open this link</AlertDialogTitle>
          <AlertDialogDescription>Check the address and try again. Weave can open web and email links.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction onClick={() => setFailed(false)}>OK</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
