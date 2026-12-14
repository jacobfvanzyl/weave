import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { threadController, type AppController } from '@/app/app-controller';
import { InboxThread, type RequestTarget, useVisibleRequests } from '@/app/inbox-context';
import type { TranscriptEntry } from '@/chat/acp-transcript';
import { ElicitationView } from '@/chat/elicitation-view';
import { ToolCallView } from '@/chat/tool-call-view';
import type { InboxItem } from '@/host/protocol';
import { findRequest, pendingId, requestKey, requestOffline, requestPlace } from '@/session/inbox';
import { RequestDeadline } from './request-deadline';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';
import { Spinner } from './ui/spinner';

/** An occurrence with no Block. Mount only its existing card. No Session, composer or history. */
function SingleRequest({ controller, entry }: { controller: AppController; entry: TranscriptEntry }) {
  const viewport = useRef<HTMLDivElement>(null);
  const id = pendingId(entry);
  useVisibleRequests(viewport, id);
  return (
    <div ref={viewport} className="mt-2 min-h-0 overflow-y-auto overscroll-contain">
      <div data-request-id={id}>
        <RequestDeadline pendingId={id} />
        {entry.kind === 'tool' && <ToolCallView tool={entry} onPermission={controller.actions.respondToPermission} />}
        {entry.kind === 'elicitation' && <ElicitationView entry={entry} onRespond={controller.actions.respondToElicitation} />}
      </div>
    </div>
  );
}

type Intent = { id: string };
type Lookup = { intent: Intent; item?: InboxItem; failed?: boolean };

/** A tap is a reference, never an answer. Check it with both the Dispatcher and
 * the current Host. Cancelling or replacing a tap abandons its late replies. */
export function useInboxNavigation(controller: AppController, reveal: (selection: string, block?: string) => void) {
  const { actions, model } = controller;
  const { dispatcher, inbox } = model;
  const [intent, setIntent] = useState<Intent>();
  const [lookup, setLookup] = useState<Lookup>();
  const heading = useRef<HTMLHeadingElement>(null);
  const open = (id: string) => setIntent({ id });
  const dismiss = useCallback(() => setIntent(undefined), []);
  useEffect(() => {
    if (!model.starting && (!dispatcher || dispatcher.status === 'revoked')) dismiss();
  }, [model.starting, dispatcher, dismiss]);
  const current = !model.starting && dispatcher?.status === 'connected' && inbox?.current;
  const candidate = intent && inbox?.items.find((entry) => entry.id === intent.id);
  const get = actions.getInboxItem;
  useEffect(() => {
    if (!intent || !current || !get) {
      setLookup(undefined);
      return;
    }
    let live = true;
    void get(intent.id).then(
      (item) => { if (live) setLookup({ intent, item }); },
      () => { if (live) setLookup({ intent, failed: true }); },
    );
    return () => { live = false; };
  }, [intent, current, get, candidate?.live]);

  const result = lookup?.intent === intent ? lookup : undefined;
  const item = result?.item;
  const listed = item && candidate && candidate.id === item.id && candidate.hostId === item.hostId
    && candidate.request.threadId === item.request.threadId && candidate.request.pendingId === item.request.pendingId
    && candidate.request.kind === item.request.kind ? candidate : undefined;
  const gone = result && !result.failed && (!item || item.resolvedAt != null || !listed);
  const host = listed ? model.hosts.find((entry) => entry.id === listed.hostId) : undefined;
  const starting = model.starting || dispatcher?.status === 'connecting' || host?.status === 'connecting' || inbox?.loading;
  const offline = !starting && (!current || result?.failed || (listed && (!item?.live || requestOffline(model, listed))));
  const key = current && listed && !offline && !gone && !starting ? requestKey(listed) : undefined;
  const inspect = actions.inspectRequest;
  useEffect(() => {
    if (!key || !inspect) return;
    inspect(key);
    return () => inspect(undefined);
  }, [key, inspect]);
  const thread = key ? model.open?.[key] : undefined;
  const failure = key && model.threadErrors?.[key];
  const ready = thread && thread.attached && !thread.loading;
  const match = ready && item ? findRequest(thread.transcript, item.request.pendingId) : undefined;
  const place = match && item && requestPlace(model, item);
  const routed = useRef<Intent>(undefined);
  useEffect(() => {
    if (!intent || !place || routed.current === intent) return;
    routed.current = intent;
    reveal(place.selection, place.block);
  }, [intent, place, reveal]);
  const target = useMemo<RequestTarget | undefined>(() => {
    if (!match || !key || !item || !place) return;
    return {
      key, transcriptId: match.transcript.threadId, entryId: match.entry.id, pendingId: item.request.pendingId,
      reached: dismiss,
    };
  }, [key, item, match?.entry.id, match?.transcript.threadId, !!place, dismiss]);
  const context = { target, items: current ? inbox?.items : undefined, markSeen: actions.markInboxSeen };

  let dialog;
  if (intent && !place) {
    const resolved = gone || (ready && !match);
    const preview = key && match && !failure;
    const title = resolved ? 'No longer waiting' : offline ? 'Request offline' : failure ? 'Request unavailable'
      : preview ? (item?.request.kind === 'permission' ? 'Permission requested' : 'Question') : 'Checking request';
    const detail = resolved ? 'This request has already ended.'
      : offline ? 'Reconnect to check whether this request is still waiting.'
      : failure || (preview ? [model.threads.find((row) => row.key === key)?.title, host?.name].filter(Boolean).join(' · ') : 'Checking the latest state with Weave.');
    dialog = (
      <Dialog open onOpenChange={(shown) => { if (!shown) dismiss(); }}>
        <DialogContent key={intent.id} initialFocus={heading} className={preview ? 'flex max-h-[80dvh] flex-col gap-1 sm:max-w-xl' : undefined}>
          <DialogTitle ref={heading} tabIndex={-1} className="flex items-center gap-2 pr-8 outline-none">
            {!resolved && !offline && !failure && !preview && <Spinner aria-hidden className="size-4" />}
            {title}
          </DialogTitle>
          <DialogDescription className="truncate">{detail}</DialogDescription>
          {preview && (
            <InboxThread.Provider value={key}>
              <SingleRequest key={intent.id} controller={threadController(controller, key)} entry={match.entry} />
            </InboxThread.Provider>
          )}
          {!resolved && (offline || failure) && (
            <Button variant="secondary" className="justify-self-start" onClick={() => {
              void actions.refresh?.();
              open(intent.id);
            }}>Try again</Button>
          )}
        </DialogContent>
      </Dialog>
    );
  }
  return { open, dismiss, context, dialog };
}
