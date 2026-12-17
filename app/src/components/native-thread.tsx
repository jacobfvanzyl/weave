import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Item } from '../../../protocol/thread/v2';
import { HugeiconsIcon } from '@hugeicons/react';
import { Calendar03Icon } from '@hugeicons/core-free-icons';
import { BotSchedules } from './bots/bot-schedules';
import type { AppController } from '@/app/app-controller';
import { dragsWindow, platform } from '@/app/platform';
import { type Entry, type NativeThreads, threadId } from '@/host/native-threads';
import { MessageResponse } from './ai-elements/message';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Spinner } from './ui/spinner';
import { Textarea } from './ui/textarea';
import { ProcessLink } from './processes/pane';

function Event({ item, message, client }: { item: Item; message?: Entry['message']; client: NativeThreads }) {
  // Paired AG-UI carries the conversation. Weave adds tool receipts,
  // Process links and public output that isn't part of a stock Message.
  const text = typeof message?.content === 'string' ? message.content : undefined;
  switch (item.kind) {
    case 'input':
    case 'steer':
      return <p className='ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-md bg-secondary px-4 py-2 whitespace-pre-wrap'>{text ?? item.text}</p>;
    case 'assistant': return <MessageResponse>{text ?? item.text}</MessageResponse>;
    case 'question': return <p>{text ?? item.question}</p>;
    case 'answer': return <p className='text-xs text-muted-foreground'>{item.answer.kind === 'text' ? text ?? item.answer.text : item.answer.allow ? 'Allowed' : 'Denied'}</p>;
    case 'toolProposed': return <div className='border-l-2 pl-3 text-xs text-muted-foreground'>{item.summary}</div>;
    case 'toolStarted': return item.processId ? <ProcessLink id={item.processId} client={client} /> : null;
    case 'toolEnded': return <div className='text-xs text-muted-foreground'>
      {item.outcome === 'unknown' ? 'Outcome unknown. Check the target before retrying.' : item.outcome}
      {item.content.map((content, index) => <pre className='whitespace-pre-wrap' key={index}>
        {content.kind === 'text' ? content.text : 'Attachment · ' + content.mediaType}
      </pre>)}
    </div>;
    case 'turnEnded': return item.outcome.kind === 'completed' ? null : <p className='text-xs text-muted-foreground'>
      {item.outcome.kind === 'failed' ? item.outcome.message : 'Turn ' + item.outcome.kind}
    </p>;
  }
}

type Props = { id: string; controller: AppController; leading?: ReactNode; block?: boolean };
export function NativeThread(props: Props) {
  const client = props.controller.model.native;
  if (!client || !threadId(props.id)) return <div className='flex items-center gap-2 p-4 text-sm text-muted-foreground'>
    {props.leading}Native Thread unavailable. Check the Dispatcher connection and Thread v2 support.
  </div>;
  return <Conversation key={props.id} {...props} client={client} />;
}

function Conversation({ id, client, leading, block, controller }: Props & { client: NativeThreads }) {
  const view = useMemo(() => client.view(id), [client, id]);
  const { state, entries, interrupt, online, error, sending, uncertain, accepted } = useSyncExternalStore(view.subscribe, view.snapshot);
  const [draft, write] = useState('');
  const [answer, reply] = useState('');
  const [dialog, show] = useState<'close' | 'home'>();
  const [schedules, showSchedules] = useState(false);
  const [home, choose] = useState('');
  const [copy, copiedId] = useState<string>();
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const copyId = async () => {
    try { await platform().writeClipboard(id); copiedId('ID copied'); }
    catch { copiedId(id); }
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => copiedId(undefined), 5000);
  };
  const history = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const first = entries.find(({ item }) => item.kind === 'input')?.item;
  // A restored phone view can open before the sidebar has mounted.
  useEffect(() => {
    if (!client.ids()) void client.loadBots().catch(() => {});
  }, [client]);
  const bot = useSyncExternalStore(client.subscribe, client.bots).get(id);
  const name = bot ?? (first?.kind === 'input' ? first.text : '');
  useEffect(() => { client.remember(id, name); }, [client, id, name]);
  useEffect(() => { reply(''); }, [state?.head.generation, state?.active, state?.pending]);
  useEffect(() => {
    if (accepted?.kind !== 'command') return;
    const { action } = accepted;
    if (action.kind !== 'submit' && action.kind !== 'steer') return;
    const sent = action.prompt[0];
    if (sent?.kind === 'text') write((current) => current === sent.text ? '' : current);
  }, [accepted]);
  useLayoutEffect(() => {
    if (history.current && follow.current) history.current.scrollTop = history.current.scrollHeight;
  }, [entries, state?.partial, state?.pending]);
  const disabled = !online || state?.closed || Boolean(sending || uncertain);
  const request = state?.pending && entries.find(({ item }) =>
    (item.kind === 'question' && item.requestId === state.pending || item.kind === 'toolProposed' && item.approvalId === state.pending)
    && item.turnId === state.active)?.item;
  const send = (steer: boolean) => {
    if (!draft.trim() || disabled) return;
    follow.current = true;
    view.command({ kind: steer ? 'steer' : 'submit', prompt: [{ kind: 'text', text: draft }] }, steer ? state?.active ?? undefined : undefined);
  };
  const status = !online ? (error ? 'Unavailable' : 'Connecting')
    : state?.closed ? 'Closed' : state?.pending ? 'Waiting for you' : state?.active ? 'Running' : 'Ready';
  const homeName = state?.home ? 'Home · ' + state.home : 'No home';
  return (
    <section aria-label='Thread conversation' data-interaction={view.agUI ? 'ag-ui' : 'native'} className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-sm'>
      <header {...(!block && dragsWindow())} className={'flex shrink-0 items-center gap-1.5 border-b px-2 ' + (block ? 'h-10' : 'h-[calc(env(safe-area-inset-top)+var(--title-bar-height))] pt-[env(safe-area-inset-top)]')}>
        {leading}
        <button className='min-w-0 flex-1 truncate px-1 text-left font-medium' title={'Copy ' + id} aria-label='Copy Thread ID'
          onClick={copyId}>
          {copy ?? (name || 'Thread ' + id.slice(-7))}
        </button>
        {client.managed && !state?.closed
          ? <Button variant='ghost' disabled={disabled} className='max-w-[42%] text-muted-foreground' aria-label='Change home Session'
              onClick={() => { choose(state?.home ?? ''); show('home'); }}><span className='truncate'>{homeName}</span></Button>
          : state && <span className='max-w-[42%] truncate text-xs text-muted-foreground'>{homeName}</span>}
        {client.triggers && controller.actions.botSchedules && <Button variant='ghost' size='icon' aria-label='Thread schedules' title='Thread schedules'
          onClick={() => showSchedules(true)}>
          <HugeiconsIcon icon={Calendar03Icon} strokeWidth={1.75} aria-hidden />
        </Button>}
        {client.managed && !state?.closed && <Button variant='ghost' disabled={disabled} aria-label='Close Thread' onClick={() => show('close')}>Close Thread…</Button>}
      </header>
      <div ref={history} className='min-h-0 flex-1 overflow-y-auto overscroll-contain'
        onScroll={(e) => { const el = e.currentTarget; follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48; }}>
        <div className='mx-auto flex max-w-3xl flex-col gap-4 px-5 py-6 text-sm/relaxed wrap-anywhere'>
          {!entries.length && online && !state?.closed && <div className='py-10 text-center'>
            <h2 className='font-medium'>{bot ? 'Message ' + bot : 'Start a conversation'}</h2>
            <p className='mt-1 text-xs text-muted-foreground'>A Thread can run without a Session. Set a home when the work needs one.</p>
          </div>}
          {entries.map(({ item, cursor, message }) => item === request ? null :
            <Event key={cursor.entryId} item={item} message={message} client={client} />)}
          {state?.partial && <MessageResponse isAnimating>{state.partial}</MessageResponse>}
        </div>
      </div>
      <div className={'mx-auto flex max-h-[65%] w-full max-w-3xl shrink-0 flex-col gap-2 overflow-y-auto px-3 pt-1 ' + (block ? 'pb-3' : 'pb-[max(0.75rem,env(safe-area-inset-bottom))]')}>
        {error && <div role='alert' className='text-xs text-destructive'>{error} {!online &&
          <Button variant='outline' onClick={view.connect}>Reconnect</Button>}</div>}
        {uncertain && <div role='alert' className='space-x-2 text-xs'>
          No receipt for {uncertain.key}. Check the history before retrying.
          <Button disabled={!online || state?.head.generation !== uncertain.generation} onClick={() => view.retry()}>Retry same command</Button>
          <Button variant='ghost' onClick={() => view.dismiss()}>Dismiss</Button>
        </div>}
        {state?.queued.map((q, i) => <div key={q.turnId + '/' + i} className='flex items-center gap-2 text-xs text-muted-foreground'>
          <span className='flex-1 truncate'>{q.kind === 'steer' ? 'Steering' : 'Queued'} · {q.text}</span>
          {q.kind === 'input' && <Button variant='ghost' disabled={disabled} onClick={() => view.command({ kind: 'cancel' }, q.turnId)}>Remove</Button>}
        </div>)}
        {state?.pending && !request && <p role='alert'>Waiting for the original request. Its details are unavailable.</p>}
        {request && (request.kind === 'toolProposed' || request.kind === 'question') &&
          <div className='space-y-2 rounded-xl border border-warning/50 bg-warning/5 p-3'>
            <h3 className='text-xs font-medium'>{request.kind === 'question' ? 'Question' : 'Approval required · ' + request.tool}</h3>
            {request.kind === 'toolProposed' ? <>
              <p className='max-h-36 overflow-auto whitespace-pre-wrap wrap-anywhere'>{interrupt?.message ?? request.summary}</p>
              <div className='flex gap-2'>{[true, false].map((allow) => <Button key={String(allow)} disabled={disabled} variant={allow ? 'default' : 'outline'}
                onClick={() => view.command({ kind: 'answer', requestId: request.approvalId!, answer: { kind: 'decision', allow } }, request.turnId)}>
                {allow ? 'Allow' : 'Deny'}</Button>)}</div>
            </> : <form onSubmit={(e) => {
              e.preventDefault();
              if (!disabled && answer.trim()) view.command({ kind: 'answer', requestId: request.requestId, answer: { kind: 'text', text: answer } }, request.turnId);
            }}>
              <label>{interrupt?.message ?? request.question}<Input value={answer} onChange={(e) => reply(e.target.value)} /></label>
              <Button type='submit' className='mt-2' disabled={disabled || !answer.trim()}>Answer</Button>
            </form>}
          </div>}
        <div className='rounded-2xl border bg-card p-2 shadow-xs'>
          {!state?.closed && <Textarea aria-label='Message Thread' placeholder='Send a message…' value={draft}
            className='max-h-40 min-h-14 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent'
            onChange={(e) => write(e.target.value)} onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(false); }
            }} />}
          <div className='flex items-center gap-1'>
            <span role='status' className='mr-auto flex items-center gap-1.5 pl-1 text-xs text-muted-foreground'>
              {(!online && !error || sending || state?.active && !state.pending) && <Spinner aria-hidden />}{status}
            </span>
            {state?.active && <Button variant='ghost' disabled={disabled} onClick={() => view.command({ kind: 'cancel' }, state.active!)}>Stop</Button>}
            {state?.active && !state.pending && <Button variant='outline' disabled={disabled || !draft.trim()} onClick={() => send(true)}>Steer</Button>}
            {!state?.closed && <Button disabled={disabled || !draft.trim()} onClick={() => send(false)}>{state?.active ? 'Queue' : 'Send'}</Button>}
          </div>
        </div>
      </div>
      {schedules && <Dialog open onOpenChange={showSchedules}>
        <DialogContent className='max-h-[85dvh] overflow-y-auto text-sm'>
          <DialogHeader>
            <DialogTitle>Schedules</DialogTitle>
            <DialogDescription className='truncate'>{bot ?? 'Thread ' + id.slice(-7)}</DialogDescription>
          </DialogHeader>
          <BotSchedules controller={controller} closed={state?.closed}
            bot={{ id, name: bot ?? 'this Thread', zone: Intl.DateTimeFormat().resolvedOptions().timeZone }} />
        </DialogContent>
      </Dialog>}
      {dialog && <Dialog open onOpenChange={(open) => { if (!open) show(undefined); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialog === 'close' ? 'Close Thread permanently?' : 'Home Session'}</DialogTitle>
            <DialogDescription>{dialog === 'close' ? 'This stops remaining work everywhere. The history stays readable.' :
              'A home guides future work. Pending approvals keep their original targets.'}</DialogDescription>
          </DialogHeader>
          <p className='font-mono text-xs'>{id}</p>
          {dialog === 'home' && <>
            <label className='space-y-2 text-sm'>Session ID
              <Input value={home} onChange={(e) => choose(e.target.value)} />
            </label>
          </>}
          <div className='flex justify-end gap-2'>
            <Button variant='outline' onClick={() => show(undefined)}>Cancel</Button>
            {dialog === 'home' && state?.home && <Button variant='outline' disabled={disabled} onClick={() => { view.manage({ kind: 'detachHome' }); show(undefined); }}>Detach</Button>}
            <Button disabled={disabled || dialog === 'home' && !home.trim()} variant={dialog === 'close' ? 'destructive' : 'default'}
              onClick={() => { view.manage(dialog === 'close' ? { kind: 'close' } : { kind: 'setHome', sessionId: home.trim() }); show(undefined); }}>
              {dialog === 'close' ? 'Close permanently' : 'Set home'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>}
    </section>
  );
}
