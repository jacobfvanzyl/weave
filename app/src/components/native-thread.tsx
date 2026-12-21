import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { BotIcon, ComputerIcon } from '@hugeicons/core-free-icons';
import { useProjects } from './cloud-projects';
import { NewNamedThread } from './native-threads';
import { Calendar03Icon, Delete02Icon, FileEditIcon, LeftToRightListNumberIcon, Link01Icon, MoreHorizontalIcon, Search01Icon } from '@hugeicons/core-free-icons';
import { BotSchedules } from './bots/bot-schedules';
import type { AppController } from '@/app/app-controller';
import { dragsWindow, platform } from '@/app/platform';
import { useWorkspace } from '@/app/workspace';
import { type NativeThreads, type NativeView, selection, threadId } from '@/host/native-threads';
import { hydrate, resources, sendMessage, treeAccess } from '@/host/thread-resources';
import { choiceLabel, ThreadResources, useThreadResources } from './resource-choices';
import { ChatPane, type ChatPaneActions } from '@/chat/chat-pane';
import { liveTranscript, transcript, type Material } from '@/chat/native-transcript';
import { hasEdits, reportedEdits, type ReportedEdit } from '@/chat/changes';
import { ChangesSheet } from '@/review/changes-sheet';
import type { ReviewCitation } from '@/chat/citation';
import { FileViewer } from '@/review/file-viewer';
import { useBlockCommand } from '@/app/block-commands';
import { ThreadAnnotations } from '@/review/thread-annotations';
import { PhotoDraft } from '@/chat/image-gallery';
import type { ComposerHandle } from '@/chat/composer';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Spinner } from './ui/spinner';
import { ProcessLink } from './processes/pane';

type Props = { id: string; controller: AppController; leading?: ReactNode; block?: boolean; focused?: boolean; focusRequest?: number };
export function NativeThread(props: Props) {
  const client = props.controller.model.native;
  if (!client || !threadId(props.id)) return <div className='flex items-center gap-2 p-4 text-sm text-muted-foreground'>
    {props.leading}Native Thread unavailable. Check the Dispatcher connection and Thread v2 support.
  </div>;
  return <Conversation key={props.id} {...props} client={client} />;
}

function Conversation({ id, client, leading, block, controller, focused = true, focusRequest }: Props & { client: NativeThreads }) {
  const { blocked, named } = useSyncExternalStore(client.subscribeService, client.service);
  const view = useMemo(() => client.view(id), [client, id]);
  const { state, entries, interrupt, online, error, sending, uncertain } = useSyncExternalStore(view.subscribe, view.snapshot);
  const catalog = useProjects(client);
  const project = catalog?.threads.get(id);
  const [answer, reply] = useState('');
  const [dialog, show] = useState<'close' | 'home'>();
  const [schedules, showSchedules] = useState(false);
  const [naming, showNaming] = useState(false);
  const [related, showRelated] = useState(false);
  const [choosing, showResources] = useState(false);
  const { openNative, expected, checked, refresh: refreshIndex } = useWorkspace();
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
  const first = entries.find(({ item }) => item.kind === 'input')?.item;
  // A restored phone view can open before the sidebar has mounted.
  useEffect(() => {
    if (online && client.managed && !client.summaries()?.has(id)) void client.refreshThreads().catch(() => {});
  }, [client, id, online]);
  const bot = useSyncExternalStore(client.subscribe, client.bots).get(id);
  const summary = useSyncExternalStore(client.subscribe, client.summaries)?.get(id);
  const name = bot ?? (first?.kind === 'input' ? first.text : '');
  const canRemember = !!state && !state.application;
  useEffect(() => {
    if (canRemember) client.remember(id, name);
  }, [client, id, name, canRemember]);
  useEffect(() => { reply(''); }, [state?.head.generation, state?.active, state?.pending]);

  const [preparing, prepare] = useState(false);
  const [problem, report] = useState<string>();
  const [find, openFind] = useState<number>();
  const [outline, openOutline] = useState(false);
  const [reviewScope, review] = useState<string>();
  const [revealEdit, reveal] = useState<ReportedEdit>();
  const composer = useRef<ComposerHandle>(null);
  const draftPhoto = useCallback((file: File) => {
    review(undefined);
    composer.current?.attach(file);
  }, []);
  const addQuote = useCallback((citation: ReviewCitation) => {
    review(undefined);
    composer.current?.cite(citation);
  }, []);
  const generation = state?.head.generation;
  const privateView = client.managed && !!state && !state.application;
  const { menu, tree, failed, refresh } = useThreadResources(client, view, state, online && privateView && !state?.closed);
  const revision = menu?.revision;
  const selectedTree = menu?.options.find(o=>o.id===menu.selected)?.tree;
  useEffect(() => {
    // The first file write can materialize an unlisted tree. Refresh on
    // published changes and selection changes, never on streaming tokens.
    if (!client.service?.().library || !online) return;
    if (selectedTree === project?.id && !choosing) return;
    const timer=setTimeout(()=>void client.projects.refresh().catch(()=>{}),choosing?0:250);
    return ()=>clearTimeout(timer);
  }, [client, online, choosing, selectedTree, project?.id, state?.head.entryId]);
  const access = useMemo(() => resources(view, generation), [view, generation]);
  const files = useMemo(() => treeAccess(view, revision), [view, revision]);
  const [loaded, update] = useState<{ access: typeof access; rows: Map<number, Material> }>();
  // Scope the open preview and review, keeping the composer and scroll position mounted.
  const homeKey = JSON.stringify([generation, state?.home, state?.closed, revision]);
  const reviewing = reviewScope === homeKey;
  const setReviewing = (open: boolean) => review(open ? homeKey : undefined);

  const materials = useMemo(() => new Map<number, Material>(), [access]);
  useEffect(() => {
    if (!online || !privateView) return;
    let current = true;
    // Fetch only explicitly published content. File links stay inert until opened.
    const load = async () => {
      for (const entry of entries) {
        const { item, cursor: { entryId } } = entry;
        if (!current) return;
        if (materials.has(entryId) || !(item.kind === 'toolEnded' && (item.edit || item.media) ||
          (item.kind === 'input' || item.kind === 'steer') && item.attachments?.length)) continue;
        const part = await hydrate(view, entry).catch(() => undefined);
        if (!current) return;
        if (part) materials.set(entryId, part);
        const rows = new Map(materials);
        if (!part) rows.set(entryId, { unavailable: true });
        update({ access, rows });
      }
    };
    void load();
    return () => { current = false; };
  }, [access, materials, online, privateView, entries, view]);
  const saved = useMemo(() => transcript(id, entries, loaded?.access === access ? loaded.rows : materials),
    [id, entries, loaded, access, materials]);
  const model = liveTranscript(saved, state);
  const repo = tree?.repo ? { repo: tree.repo, worktree: '/work', branch: tree.branch ?? undefined,
    host: 'Working Tree', read: files.reviewChanges, online } : undefined;
  const edits = useMemo(() => reviewing ? reportedEdits(saved.entries) : [], [reviewing, saved]);
  const canReview = !!repo || hasEdits(saved.entries);
  useBlockCommand('thread.outline', () => openOutline(true), focused, saved.entries.some(row => row.kind === 'message'));
  useBlockCommand('thread.changes', () => setReviewing(true), focused, canReview);
  const locked = !!state?.closed;
  const disabled = !online || locked || Boolean(sending || uncertain || preparing);
  const canName = privateView && !locked && !bot && summary?.canTurnIntoBot === true;
  const request = state?.pending ? entries.find(({ item }) =>
    (item.kind === 'question' && item.requestId === state.pending || item.kind === 'toolProposed' && item.approvalId === state.pending)
    && item.turnId === state.active)?.item : undefined;
  const decision = !block && expected?.key === selection(id) && expected.decision;
  const changed = decision && online && state && (state.head.generation !== decision.generation ||
    state.pending !== decision.requestId || (decision.kind === 'question' ? request?.kind !== 'question' : request?.kind !== 'toolProposed'));
  useEffect(() => {
    if (decision && online && state && !changed) checked?.();
  }, [decision, online, state, changed, checked]);
  useEffect(() => {
    if (!online || !refreshIndex) return;
    const timer = setTimeout(refreshIndex, 250);
    return () => clearTimeout(timer);
  }, [online, state?.pending, state?.active, state?.closed, refreshIndex]);

  const status = !online ? (error ? 'Unavailable' : 'Connecting')
    : state?.closed ? 'Closed' : state?.pending ? 'Waiting for you' : state?.active ? 'Running' : blocked ? 'ChatGPT paused' : 'Ready';
  const homeName = state?.home ? 'Home · ' + state.home : 'No home';

  const indicator = <span role='status' className='flex items-center gap-1.5 truncate px-1 text-xs text-muted-foreground'>
    {(!online && !error || preparing || sending || state?.active && !state.pending) && <Spinner aria-hidden />}
    {preparing ? 'Sending' : status}
  </span>;
  const controls = <div className='mx-auto flex max-h-[45%] w-full max-w-4xl shrink-0 flex-col gap-2 overflow-y-auto px-3 empty:hidden sm:px-5'>
    {locked && <div className='pb-[max(0.75rem,env(safe-area-inset-bottom))]'>{indicator}</div>}
    {blocked && !locked && <div role='status' className='flex items-center gap-3 text-xs text-muted-foreground'>
      <span>ChatGPT is paused. New prompts are blocked.</span>
    </div>}
    {(error || problem) && <div role='alert' className='text-xs text-destructive'>{error || problem} {!online &&
      <Button variant='outline' onClick={view.connect}>Reconnect</Button>}</div>}
    {uncertain && <div role='alert' className='space-x-2 text-xs'>
      No receipt for {uncertain.key}. Check the history before retrying.
      <Button disabled={!online || state?.head.generation !== uncertain.generation} onClick={() => view.retry()}>Retry same command</Button>
      <Button variant='ghost' onClick={() => view.dismiss()}>Dismiss</Button>
    </div>}
    {changed && <div role='alert' className='flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3'>
      That request is no longer current.
      <Button variant='outline' onClick={checked}>View current Thread</Button>
    </div>}
    {!changed && state?.pending && !request && <p role='alert'>Waiting for the original request. Its details are unavailable.</p>}
    {!changed && request && (request.kind === 'toolProposed' || request.kind === 'question') &&
      <div role='region' aria-label={request.kind === 'toolProposed' ? 'Approval required' : 'Question'} className='space-y-2 rounded-xl border border-warning/50 bg-warning/5 p-3'>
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
  </div>;
  const actions: ChatPaneActions = {
    native: {
      status: indicator, controls, empty: bot ? 'Message ' + bot : 'Start a conversation',
      process: process => <ProcessLink id={process} client={client} />, busy: disabled,
    },
    readVisual: privateView ? access.readVisual : undefined,
    async send(text, files, intent) {
      if (blocked) throw Error('ChatGPT is paused. Your prompt was not queued.');
      if (disabled) throw Error('Thread unavailable');
      const steer = !intent && !state?.pending && state?.active || undefined;
      prepare(true);
      report(undefined);
      try { await sendMessage(view, text, files, steer); }
      catch (e) {
        report(e instanceof Error ? e.message : 'Could not send the message.');
        throw e;
      } finally { prepare(false); }
    },
    canChooseQueue: true,
    removeQueued: disabled ? undefined : turn => view.command({ kind: 'cancel' }, turn),
    cancelTurn() { if (state?.active && !disabled) view.command({ kind: 'cancel' }, state.active); },
    // Mode, config and interactive requests aren't supplied by presentation rows.
    setMode() {}, setConfigOption() {}, respondToPermission() {}, respondToElicitation() {},
  };
  return (
    <section aria-label='Thread conversation' data-interaction={view.agUI ? 'ag-ui' : 'native'} className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-sm'>
      <header {...(!block && dragsWindow())} className={'flex shrink-0 items-center gap-1.5 border-b px-2 ' + (block ? 'h-10' : 'h-[calc(env(safe-area-inset-top)+var(--title-bar-height))] pt-[env(safe-area-inset-top)]')}>
        {leading}
        {bot && <HugeiconsIcon icon={BotIcon} className='size-4 shrink-0 text-muted-foreground' aria-label='Bot' />}
        <button className='min-w-0 flex-1 truncate px-1 text-left font-medium' title={'Copy ' + id} aria-label='Copy Thread ID'
          onClick={copyId}>
          {project && !copy && <span className='text-muted-foreground'>{project.name} / </span>}
          {copy ?? (name || 'Thread ' + id.slice(-7))}
        </button>
        {privateView && !locked && (menu || failed) &&
          <Button variant='ghost' disabled={disabled} aria-label='Thread resources' title={choiceLabel(menu,named)}
            className='min-w-7 max-w-[35%] text-muted-foreground' onClick={() => { refresh(); showResources(true); }}>
            <HugeiconsIcon icon={ComputerIcon} aria-hidden />
            <span className='hidden truncate sm:inline'>{failed ? 'Resources unavailable' : choiceLabel(menu,named)}</span>
          </Button>}
        {privateView && !locked
          ? <Button variant='ghost' disabled={disabled} className='max-w-[42%] text-muted-foreground' aria-label='Change home Session'
              onClick={() => { choose(state?.home ?? ''); show('home'); }}><span className='truncate'>{homeName}</span></Button>
          : state?.home && <span className='max-w-[42%] truncate text-xs text-muted-foreground'>{homeName}</span>}
        {canReview && <Button size='icon' variant='ghost' aria-label='Review changes' title='Review changes' onClick={() => setReviewing(true)}>
          <HugeiconsIcon icon={FileEditIcon} strokeWidth={1.75} />
        </Button>}
        {client.triggers && controller.actions.botSchedules && <Button variant='ghost' size='icon' aria-label='Thread schedules' title='Thread schedules'
          onClick={() => showSchedules(true)}>
          <HugeiconsIcon icon={Calendar03Icon} strokeWidth={1.75} aria-hidden />
        </Button>}
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size='icon' variant='ghost' aria-label='Thread actions' />}>
            <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end' portalLabel='Thread actions'>
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => openFind(n => (n ?? 0) + 1)}><HugeiconsIcon icon={Search01Icon} />Find in Thread</DropdownMenuItem>
              <DropdownMenuItem onClick={() => openOutline(true)}><HugeiconsIcon icon={LeftToRightListNumberIcon} />Conversation outline</DropdownMenuItem>
              {privateView && openNative && <DropdownMenuItem onClick={() => showRelated(true)}>
                <HugeiconsIcon icon={Link01Icon} />Related Threads
              </DropdownMenuItem>}
              <DropdownMenuItem onClick={async () => {
                try { await platform().writeClipboard('weave://thread/native/' + id); copiedId('Link copied'); }
                catch { copiedId(id); }
                clearTimeout(copyTimer.current);
                copyTimer.current = setTimeout(() => copiedId(undefined), 3000);
              }}><HugeiconsIcon icon={Link01Icon} />Copy Thread link</DropdownMenuItem>
              {canName && <DropdownMenuItem disabled={disabled} onClick={() => showNaming(true)}>
                <HugeiconsIcon icon={BotIcon} />Turn into Bot
              </DropdownMenuItem>}
              {client.managed && !locked && <DropdownMenuItem disabled={disabled} onClick={() => show('close')}>
                <HugeiconsIcon icon={Delete02Icon} />Close Thread
              </DropdownMenuItem>}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <PhotoDraft.Provider value={privateView && !locked ? draftPhoto : undefined}>
        <FileViewer host='Working Tree' scope={homeKey} online={online} onQuote={locked ? undefined : addQuote}
          preview={tree ? files.previewFile : undefined}>
          <ThreadAnnotations scope={homeKey} entries={saved.entries} enabled={!locked} repo={repo?.repo} read={online ? repo?.read : undefined}
            preview={online && tree ? files.previewFile : undefined} add={addQuote}>
            {reviewing && <ChangesSheet repo={repo} edits={edits} onClose={() => setReviewing(false)}
              onReveal={edit => { setReviewing(false); reveal(edit); }} />}
            <ChatPane model={model} focused={focused} focusRequest={focusRequest} title={name || 'Thread'} actions={actions} attached={online} readOnly={locked || blocked}
              queued={state?.queued.map(q => ({ id: q.turnId, text: q.text || 'Attachment', steering: q.kind === 'steer' }))}
              loading={!state && !error} canSteer={Boolean(state?.active && !state.pending)}
              canAttachImages={privateView} canAttachTextFiles={privateView}
              files={online && tree ? { hostId: tree.tree, cwd: '/work', listDirectory: files.listDirectory } : undefined}
              draftKey={'native/' + id} composerRef={composer} findRequest={find} revealEdit={revealEdit}
              closeOutline={outline ? () => openOutline(false) : undefined} />
          </ThreadAnnotations>
        </FileViewer>
      </PhotoDraft.Provider>
      {choosing && privateView && !locked && <ThreadResources menu={menu} named={named} home={state.home} retry={refresh}
        disabled={disabled} pending={!!state.pending} close={() => showResources(false)}
        library={catalog?.library && {trees:catalog.library.trees, load:async tree=>{
          const reply=await view.resource({kind:'resources',tree});
          if(reply.kind!=='resources') throw Error('Working Tree unavailable.');
          return reply.choices;
        }}}
        apply={(choice, expected, tree) => { view.manage({ kind: 'useResources', choice, expected, ...(tree&&{tree}) }); showResources(false); }} />}
      {related && openNative && <NativeRelations key={generation} view={view} client={client}
        online={online} close={() => showRelated(false)} open={openNative} />}
      {naming && canName && <NewNamedThread client={client} existing={{ id, title: summary.title ?? name.slice(0, 100), disabled }}
        onClose={() => showNaming(false)} onPick={() => { showNaming(false); refreshIndex?.(); }} />}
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
              'Your Thread keeps any explicit resource selection. Pending approvals keep their original targets.'}</DialogDescription>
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

/** Only the directory knows which incarnation actually created a Thread.
 * Names come from the existing view cache and never require opening its peers. */
function NativeRelations({ view, client, online, close, open }: {
  view: NativeView; client: NativeThreads; online: boolean; close(): void; open(id: string): void;
}) {
  const [links, setLinks] = useState<{ relation: string; id: string; available: boolean }[]>();
  const [failed, fail] = useState(false);
  const [attempt, retry] = useState(0);
  const titles = useSyncExternalStore(client.subscribe, client.titles);
  useEffect(() => {
    let current = true;
    setLinks(undefined);
    fail(false);
    if (online) void Promise.all([view.resource({ kind: 'related' }), client.list()]).then(([result, list]) => {
      if (!current) return;
      if (result.kind !== 'related') return fail(true);
      const ids = new Set(list);
      const link = (relation: string, id: string) => ({ relation, id, available: threadId(id) && ids.has(id) });
      setLinks([...(result.parent ? [link('Started by', result.parent)] : []),
        ...result.children.map(id => link('Started here', id))]);
    }, () => { if (current) fail(true); });
    return () => { current = false; };
  }, [client, view, online, attempt]);
  return (
    <Dialog open onOpenChange={next => { if (!next) close(); }}>
      <DialogContent className='max-h-[80dvh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>Related Threads</DialogTitle>
          <DialogDescription>Open the Thread that started this one or a Thread it started.</DialogDescription>
        </DialogHeader>
        {!online ? <p role='status'>Reconnect to see related Threads.</p> : failed
          ? <p role='alert'>Couldn’t load related Threads.</p>
          : !links ? <Spinner aria-label='Loading related Threads' />
            : !links.length ? <p role='status'>No related Threads yet.</p> : links.map(({ id, available, relation }) =>
              <Button key={id} variant='outline' className='h-auto min-w-0 justify-start py-2 text-left'
                disabled={!available} onClick={() => { close(); open(id); }}>
                <span className='min-w-0'><span className='block text-xs text-muted-foreground'>{relation}</span>
                  <span className='block truncate'>{titles.get(id) ?? id}{!available && ' · Unavailable'}</span></span>
              </Button>)}
        {online && (links || failed) && <Button variant='secondary' onClick={() => retry(n => n + 1)}>Refresh</Button>}
      </DialogContent>
    </Dialog>
  );
}
