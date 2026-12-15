// One of a Bot's earlier threads, to read (WVE-178): its transcript with no composer. The store
// shows it beside what's on screen (`peekThread`); a thread that had closed is opened in its agent
// to be read, which is the only way a Host gives its transcript, and closes again once nothing
// needs it.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { AppController } from '@/app/app-controller';
import { platform } from '@/app/platform';
import { ChatPane } from '@/chat/chat-pane';
import { draftPrompt } from '@/chat/citation';
import { composerDrafts, watchComposerDraft, type DraftAttachment } from '@/chat/composer-drafts';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

const noop = () => {};

function DraftText({ text, items }: { text: string; items?: DraftAttachment[] }) {
  const [result, setResult] = useState<'copied' | 'failed'>();
  const copy = async () => {
    try {
      await platform().writeClipboard(text);
      setResult('copied');
    } catch {
      setResult('failed');
    }
  };
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 2500);
    return () => clearTimeout(timer);
  }, [result]);
  return (
    <div className='flex items-start gap-2 py-1'>
      <div className='min-w-0 flex-1 wrap-anywhere'>
        <p className='whitespace-pre-wrap select-text'>{text}</p>
        {!!items?.length && <p className='text-muted-foreground'>{items.map((item) => item.name).join(' · ')}</p>}
        <span role='status' className={result === 'failed' ? 'text-destructive' : 'sr-only'}>
          {result === 'failed' ? 'Couldn’t copy. Select the text to copy it manually.' : result ? 'Draft copied.' : ''}
        </span>
      </div>
      {text && <Button type='button' size='sm' variant='outline' className='pointer-coarse:min-h-11' aria-label='Copy draft text'
        onClick={() => void copy()}>{result === 'copied' ? 'Copied' : 'Copy'}</Button>}
    </div>
  );
}

/** A Bot may have rotated while this device was away. Let the person recover
 * their own text without writing to either the old or the current thread. */
function EarlierDrafts({ threadKey }: { threadKey: string }) {
  const watch = useCallback((notify: () => void) => watchComposerDraft(threadKey, notify), [threadKey]);
  const draft = useSyncExternalStore(watch, () => composerDrafts.get(threadKey));
  const text = draft && draftPrompt(draft);
  if (!draft || !(text || draft.selection?.items.length || draft.unsent?.length)) return null;
  return (
    <section aria-label='Unsent drafts' tabIndex={0}
      className='mx-3 max-h-[min(10rem,24dvh)] shrink-0 overflow-y-auto overscroll-contain rounded-lg bg-muted/60 px-3 py-2 text-xs/relaxed focus-visible:ring-2 focus-visible:ring-ring'>
      <h3 className='font-medium'>Unsent on this device</h3>
      {(text || !!draft.selection?.items.length) && <DraftText text={text ?? ''} items={draft.selection?.items} />}
      {draft.unsent?.map((message) => <DraftText key={message.id} text={draftPrompt(message)} items={message.items} />)}
    </section>
  );
}

export function ThreadReader({ controller, threadKey, title, description, onClose }: {
  controller: AppController;
  /** The thread to read, by key; none closes it. */
  threadKey?: string;
  title: string;
  description?: string;
  onClose(): void;
}) {
  const { model, actions } = controller;
  useEffect(() => {
    if (!threadKey) return;
    actions.peekThread?.(threadKey);
    return () => actions.peekThread?.(undefined);
  }, [threadKey]);
  const open = threadKey ? model.open?.[threadKey] : undefined;
  const failure = threadKey ? model.threadErrors?.[threadKey] : undefined;
  return (
    <Dialog open={threadKey !== undefined} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent data-slot='thread-reader' className='flex h-[min(44rem,calc(100dvh-2rem))] w-[min(48rem,calc(100%-2rem))] max-w-none flex-col gap-2 p-0 sm:max-w-3xl'>
        <DialogHeader className='px-4 pt-4'>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description ?? 'To read: this thread has ended, and its Bot carries on in a newer one.'}</DialogDescription>
        </DialogHeader>
        {threadKey && <EarlierDrafts key={threadKey} threadKey={threadKey} />}
        {failure && !open && <Alert variant='destructive' className='mx-4 w-auto'><AlertDescription>{failure}</AlertDescription></Alert>}
        <div className='flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-xl border-t border-border'>
          {open
            ? <ChatPane key={open.key} model={open.transcript} loading={open.loading} readOnly
                actions={{ send: noop, cancelTurn: noop, respondToPermission: noop, respondToElicitation: noop, setMode: noop, setConfigOption: noop }} />
            : (
              <div className='flex flex-1 items-center justify-center text-xs text-muted-foreground'>
                <Spinner aria-hidden className='mr-1.5 h-4 w-5' />Opening the thread…
              </div>
            )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
