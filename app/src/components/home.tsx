import { useMemo, useState, useSyncExternalStore } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, ArrowRight02Icon, BubbleChatIcon, ComputerTerminal01Icon, Folder01Icon, PinOffIcon, Search01Icon, ServerStack01Icon } from '@hugeicons/core-free-icons';
import type { AppModel } from '@/app/app-controller';
import { keysLabel, runCommand } from '@/app/commands';
import { pinnedQueries } from '@/app/search-link';
import { useWorkspace } from '@/app/workspace';
import { QuickNote, useNoteIndex } from '@/components/quick-note';
import { WorkStatus } from './work-status';
import { ClientLinks } from './linked-clients';
import { ComputeReviews } from './processes/reviews';
import { SetupCommand } from '@/components/setup-command';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { RequestRow } from './inbox-row';
import type { WaitingRow } from '@/session/inbox';
import { WorkRow } from '@/components/work-row';
import { cn } from '@/lib/utils';
import { filters, recentWork, workSearchSummary } from '@/session/work-index';
import icon from '../../assets/app-icon.svg';

/** Home and the phone's workspace list both offer the command that adds the first Host. */
export function FirstHost() {
  return (
    <section className='mx-2.5 grid max-w-lg min-w-0 gap-3 py-4'>
      <h2 className='text-lg font-medium'>No Hosts yet</h2>
      <p className='text-sm/relaxed text-muted-foreground'>
        No Host has joined the Dispatcher. Run this on the computer running the Dispatcher or another computer paired with it.
      </p>
      <SetupCommand command='weave hosts add' />
      <p className='text-sm/relaxed text-muted-foreground'>Once the Host connects, you can start a Session in any directory on that computer.</p>
      <Button variant='secondary' size='lg' className='mt-1 w-fit pointer-coarse:h-11' onClick={() => runCommand('connections.open')}>
        <HugeiconsIcon icon={ServerStack01Icon} strokeWidth={1.75} />Open Connections
      </Button>
    </section>
  );
}

function Offline({ model }: { model: AppModel }) {
  const dispatcher = model.dispatcher;
  const away = dispatcher && dispatcher.status !== 'connected';
  const lost = dispatcher?.status === 'reconnecting';
  return (
    <section className='mx-2.5 grid max-w-lg min-w-0 gap-3 py-4'>
      <h3 className='text-lg font-medium'>{away ? 'Check your Dispatcher' : 'Your Hosts are offline'}</h3>
      {lost ? (
        <>
          <p className='text-sm/relaxed wrap-anywhere text-muted-foreground'>Weave is trying to reconnect. To check the Dispatcher, run this on {dispatcher.name}.</p>
          <SetupCommand command='weave dispatcher status' />
        </>
      ) : away ? (
        <p className='text-sm/relaxed text-muted-foreground'>Open Connections for details and pairing options.</p>
      ) : (
        <>
          <p className='text-sm/relaxed text-muted-foreground'>Weave will reconnect automatically. To check a Host, run this on that computer.</p>
          <SetupCommand command='weave daemon status' />
        </>
      )}
      <Button variant='secondary' size='lg' className='mt-1 w-fit pointer-coarse:h-11' onClick={() => runCommand('connections.open')}>
        <HugeiconsIcon icon={ServerStack01Icon} strokeWidth={1.75} />Open Connections
      </Button>
    </section>
  );
}

const noService = () => undefined;
const noSubscription = () => () => {};

function BrowseWork({ model, inline }: { model: AppModel; inline: boolean }) {
  const { work, openSearch, refresh } = useWorkspace();
  const notes = useNoteIndex();
  const service = useSyncExternalStore(model.native?.subscribeService ?? noSubscription, model.native?.service ?? noService);
  const kinds = (['Thread', 'Process', 'Tree', 'Project', 'Session', 'Note'] as const).filter(kind => {
    if (kind === 'Tree') return !!service?.library;
    if (kind === 'Note') return !!notes;
    if (kind === 'Process') return !!model.native?.managed;
    return true;
  });
  return (
    <div className='mx-2.5 grid min-w-0 gap-2.5'>
      <Button variant='outline' title={keysLabel('Mod+K')} className='h-11 min-w-0 justify-start gap-2.5 rounded-xl bg-card px-3.5 text-sm font-normal text-muted-foreground shadow-xs dark:bg-card'
        onClick={() => runCommand('palette.open')}>
        <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className='size-4' />
        <span className='truncate'>Search work and commands</span>
        {!inline && <kbd aria-hidden className='ml-auto rounded-md border bg-muted/40 px-1.5 font-sans text-xs'>{keysLabel('Mod+K')}</kbd>}
      </Button>
      <nav aria-label='Browse work' className={cn('grid gap-1.5 @lg/home:flex',
        kinds.length + Number(!!model.native && inline) === 4 ? 'grid-cols-2' : 'grid-cols-3')}>
        {kinds.map(kind => {
          const count = work.reduce((n, row) => n + Number(row.kind === kind), 0);
          const filter = (
            kind === 'Process' ? 'type:command' : `type:${kind.toLowerCase()}`
          ) as keyof typeof filters;
          return <Button key={kind} variant='secondary' size='sm' aria-label={`Browse ${filters[filter]}`}
            aria-description={`${count} results`}
            className='h-8 min-w-0 flex-1 gap-1.5 rounded-lg bg-muted/55 px-1.5 text-xs hover:bg-muted pointer-coarse:min-h-11'
            onClick={() => openSearch(filter + ' ')}>
            <span className='truncate'>{kind === 'Tree' ? 'Trees' : filters[filter]}</span> <span className='text-muted-foreground tabular-nums'>{count}</span>
          </Button>;
        })}
        {inline && model.native && <Button size='sm' aria-label='Open a Thread' className='min-w-0 gap-1 rounded-lg px-1 text-xs pointer-coarse:min-h-11' onClick={() => runCommand('thread.new')}>
          <HugeiconsIcon icon={BubbleChatIcon} strokeWidth={1.75} /><span className='truncate'>Open Thread</span>
        </Button>}
      </nav>
      {(service?.tree || service?.compute) && <div className='flex min-w-0 flex-wrap gap-2'>
        {service.projects ? <Button variant='outline' className='min-h-10 flex-1 gap-2 rounded-lg pointer-coarse:min-h-11'
          onClick={()=>runCommand('projects.open')}><HugeiconsIcon icon={Folder01Icon}/>Projects &amp; files</Button> : service.tree && <Button variant='outline' className='min-h-10 flex-1 gap-2 rounded-lg pointer-coarse:min-h-11'
          onClick={() => runCommand('tree.open')}><HugeiconsIcon icon={Folder01Icon} />Working Tree files</Button>}
        {service.compute && <Button variant='outline' className='min-h-10 flex-1 gap-2 rounded-lg pointer-coarse:min-h-11'
          aria-label='Open Computers' onClick={() => runCommand('process.open')}><HugeiconsIcon icon={ComputerTerminal01Icon} />Computers</Button>}
        {service.links && model.native && <ClientLinks client={model.native.links} />}
      </div>}
      {service?.links && model.native && <ComputeReviews client={model.native} onDecision={() => refresh?.()} />}
      {service?.blocked && <p role='status' className='text-xs text-muted-foreground'>ChatGPT is paused. New prompts are blocked.</p>}
      <WorkStatus />
    </div>
  );
}

function PinnedSearches() {
  const { work, pins, togglePin, openSearch } = useWorkspace();
  const searches = useMemo(() => pinnedQueries(pins).map(({ id, query }) => ({
    id, query, ...workSearchSummary(work, query, pins),
  })), [work, pins]);
  if (!searches.length) return null;
  return (
    <section aria-label='Pinned searches' className='mx-2.5 -mt-1.5 flex gap-1.5 overflow-x-auto py-0.5 @md/home:max-h-28 @md/home:flex-wrap @md/home:overflow-y-auto'>
      {searches.map(({ id, title, query, count }) => (
        <div key={id} className='flex min-w-0 max-w-full shrink-0 items-center rounded-xl border bg-card'>
          <Button type='button' variant='ghost' className='h-8 min-w-0 shrink gap-2 rounded-l-xl rounded-r-none pl-2.5 pr-1.5 focus-visible:ring-inset pointer-coarse:h-11'
            aria-label={`Open search ${title}, ${count} ${count === 1 ? 'result' : 'results'}`} title={query} onClick={() => openSearch(query)}>
            <HugeiconsIcon icon={Search01Icon} strokeWidth={1.7} aria-hidden className='hidden shrink-0 text-muted-foreground @md/home:block' />
            <span className='truncate'>{title}</span>{' '}
            <span className='text-primary tabular-nums'>{count}</span>
          </Button>
          <Button variant='ghost' size='icon-lg' className='rounded-l-none rounded-r-xl text-muted-foreground focus-visible:ring-inset pointer-coarse:size-11'
            aria-label={`Unpin search ${title}`} title='Unpin search from Home' onClick={() => togglePin(id)}>
            <HugeiconsIcon icon={PinOffIcon} strokeWidth={1.65} aria-hidden />
          </Button>
        </div>
      ))}
    </section>
  );
}

function WorkGroup({ title, items, action }: { title: string; items: WaitingRow[]; action?: React.ReactNode }) {
  const { openInbox } = useWorkspace();
  if (!items.length) return null;
  return (
    <section aria-label={title}>
      <div className='mx-2.5 mb-1 flex min-h-8 items-center gap-2 border-b pb-1.5'>
        <h3 className='text-xs font-semibold text-muted-foreground'>{title}</h3>
        <span className='text-xs text-icon-muted tabular-nums'>{items.length}</span>
        {action}
      </div>
      <ul>{items.map((item) => item.kind === 'Request'
        ? <RequestRow key={item.id} row={item} open={(id) => openInbox?.(id)} />
        : <WorkRow key={item.id} item={item} />)}</ul>
    </section>
  );
}

/** A place to come back to. Everything here comes from the same live listings as the sidebar. */
export function Home({ model, inline = false }: { model: AppModel; inline?: boolean }) {
  const { work, waiting, pinned, pins, loading, failure } = useWorkspace();
  const [all, setAll] = useState(false);
  const connected = model.hosts.filter(({ status }) => status === 'connected');
  const connecting = model.starting || (!connected.length && (model.dispatcher?.status === 'connecting' || model.hosts.some(({ status }) => status === 'connecting')));
  const recent = recentWork(work, pins);
  const favorites = pinned.filter((item) => !item.request);
  const empty = waiting.length + favorites.length + recent.length === 0;
  const start = () => runCommand('session.new');
  return (
    <div data-slot={inline ? 'phone-home' : 'no-session'} className={cn('@container/home',
      inline ? 'shrink-0 px-1.5 pt-2 pb-5' : 'min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-[max(2rem,env(safe-area-inset-bottom))]')}>
      <div className={cn('mx-auto flex w-full max-w-2xl flex-col @xl/home:px-6',
        inline ? 'gap-3' : 'gap-4 pt-[clamp(0.5rem,calc(12vh-5rem),4rem)] [@media(min-height:920px)]:gap-5')}>
        {inline ? <h2 className='sr-only'>Home</h2> : <div className='mx-2.5 flex items-center gap-3'>
          <img src={icon} alt='' className='size-10 rounded-xl ring-1 ring-border' />
          <h2 className='text-2xl font-semibold tracking-tight'>Weave</h2>
          <div className='ml-auto flex min-w-0 items-center gap-2'>
            {connected.length > 0 && <Button variant={model.native ? 'outline' : 'default'} size='lg'
              className='h-9 gap-1.5 rounded-lg px-3 pointer-coarse:h-11' onClick={start} aria-label='Start a new Session'>
              <HugeiconsIcon icon={Add01Icon} strokeWidth={2} /><span className={model.native ? 'hidden @md/home:inline' : ''}>New Session</span>
            </Button>}
            {model.native && <Button size='lg' className='h-9 gap-1.5 rounded-lg px-3 pointer-coarse:h-11' onClick={() => runCommand('thread.new')}>
              <HugeiconsIcon icon={BubbleChatIcon} strokeWidth={1.75} />Open a Thread
            </Button>}
          </div>
        </div>}
        <BrowseWork model={model} inline={inline} />
        <div className='mx-2.5 empty:hidden'><QuickNote /></div>
        <PinnedSearches />
        <WorkGroup title='Needs you' items={waiting} action={waiting.some((row) => row.kind !== 'Request' || !row.offline) &&
          <Button variant='ghost' className='ml-auto text-xs text-muted-foreground pointer-coarse:min-h-11' onClick={() => runCommand('work.waiting')}>
            Open next<HugeiconsIcon icon={ArrowRight02Icon} strokeWidth={1.8} />
          </Button>
        } />
        <WorkGroup title='Pinned' items={favorites} />
        <WorkGroup title='Recent' items={all ? recent : recent.slice(0, 6)} action={recent.length > 6 &&
          <Button variant='ghost' className='ml-auto text-muted-foreground' onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${recent.length}`}</Button>
        } />
        {connecting && empty ? (
          <div role='status' className='flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground'>
            <Spinner className='h-5 w-7' aria-hidden />Connecting…
          </div>
        ) : model.dispatcher?.status !== 'connected' ? <Offline model={model} />
        : model.native ? empty && !loading && !failure && <div className='mx-2.5 space-y-2'>
            <h3 className='font-medium'>Work without a Session</h3>
            <p className='text-sm text-muted-foreground'>Open a Thread to start a conversation. You can give it a home later.</p>
          </div> : connected.length === 0 ? (model.hosts.length === 0 ? <FirstHost /> : <Offline model={model} />)
        : empty && (
          <div className='mx-2.5 flex flex-col items-start gap-2 pt-3'>
            <h3 className='font-medium'>Start your first Session</h3>
            {inline && <Button variant='secondary' className='min-h-11' onClick={start}>New Session</Button>}
            <p className='text-sm/relaxed text-muted-foreground'>Choose a directory on {connected.length === 1 ? connected[0].name : 'a connected Host'}, then open a thread or a terminal. You can return to it here.</p>
            {model.canManageProjects && <Button variant='outline' size='lg' onClick={() => runCommand('project.add')}>Add a Project</Button>}
          </div>
        )}
      </div>
    </div>
  );
}
