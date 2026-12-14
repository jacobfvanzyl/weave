import { useEffect, useState } from 'react';
import type { AppController } from '@/app/app-controller';
import type { ConnectionStatus, EdgeStatus } from '@/host/protocol';
import { Button } from '@/components/ui/button';

const states: Record<string, string> = {
  ready: 'Ready', pending: 'Checking', locked: 'Store locked', rateLimited: 'Rate limited',
  accessDenied: 'Check access', mismatch: 'Check repository', backlogged: 'Queue full', retrying: 'Retrying',
};

function time(at: number) {
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function Status({ connection: c }: { connection: ConnectionStatus }) {
  const healthy = c.health === 'ready';
  const scope = c.source.provider === 'github' ? c.source.repository : 'Standard Webhooks';
  return (
    <li className='space-y-2 py-4 first:pt-1 last:pb-0'>
      <div className='flex items-start justify-between gap-2'>
        <div className='min-w-0 wrap-anywhere'>
          <h3 className='text-sm font-medium'>{c.name}</h3>
          <p className='text-muted-foreground'>{scope}{c.branch && ' · ' + c.branch}</p>
        </div>
        <span className='inline-flex shrink-0 items-center gap-1.5 pt-0.5 font-medium'>
          <span aria-hidden className={healthy ? 'size-2 rounded-full bg-emerald-500' : 'size-2 rounded-full bg-amber-500'} />
          {states[c.health] ?? 'Unknown'}
        </span>
      </div>
      <p className='flex flex-wrap gap-x-4 gap-y-1 tabular-nums'>
        <span>{c.backlog} pending</span>
        <span>{c.retries} {c.retries === 1 ? 'retry' : 'retries'}</span>
        <span>{c.expired} expired</span>
        {!!c.failed && <span>{c.failed} failed</span>}
        {!!c.uncertain && <span>{c.uncertain} unconfirmed</span>}
      </p>
      <div className='space-y-0.5 wrap-anywhere text-muted-foreground'>
        <p>{c.rules === 0 ? 'No rules' : c.rules === 1 ? (c.paused ? 'Rule paused' : '1 active rule') : c.rules === undefined ? 'Webhook' : (c.rules - (c.paused ?? 0)) + ' of ' + c.rules + ' rules active'}
          {c.branch ? ' · Read checks' : ' · Receive only'}{c.label && ' · Add label “' + c.label + '”'}</p>
        {(c.lastPoll || c.retryAt) && <p>
          {c.lastPoll && 'Last sync ' + time(c.lastPoll)}
          {c.lastPoll && c.retryAt && ' · '}
          {c.retryAt && 'Next attempt ' + time(c.retryAt)}
        </p>}
        {c.health === 'locked' && <p>Unlock the Dispatcher’s credential store to receive events.</p>}
      </div>
    </li>
  );
}

type Load = AppController['actions']['listConnections'];
type State = NonNullable<Awaited<ReturnType<NonNullable<Load>>>> | 'loading' | 'offline' | 'unsupported';

const edgeStates: Record<string, string> = {
  online: 'Connected', connecting: 'Connecting', offline: 'Disconnected', locked: 'Store locked',
  accessDenied: 'Check enrollment', revoking: 'Revoking access', revocationLocked: 'Revocation paused',
  invalid: 'Check Edge version', storage: 'Storage error',
};

function age(since: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - since) / 60_000));
  if (!minutes) return 'just now';
  return minutes < 60 ? minutes + ' min ago' : Math.floor(minutes / 60) + ' hr ago';
}

function Edge({ edge }: { edge: EdgeStatus }) {
  const { stats, lastSync, state } = edge;
  const locked = state === 'locked' || state === 'revocationLocked';
  return (
    <section aria-label='Public Edge' className='space-y-2 border-b pt-1 pb-4'>
      <div className='flex items-start justify-between gap-2'>
        <div className='min-w-0 wrap-anywhere'>
          <h3 className='text-sm font-medium'>Public Edge</h3>
          <p className='text-muted-foreground'>{edge.origin.replace(/^https?:\/\//, '')}</p>
        </div>
        <span className='inline-flex shrink-0 items-center gap-1.5 pt-0.5 font-medium'>
          <span aria-hidden className={edge.synced ? 'size-2 rounded-full bg-emerald-500' : 'size-2 rounded-full bg-amber-500'} />
          {edgeStates[state] ?? 'Unknown'}
        </span>
      </div>
      <p className='text-muted-foreground'>
        {edge.published} {edge.published === 1 ? 'public rule' : 'public rules'}
        {!edge.synced && ' · Awaiting confirmation'}
        {lastSync && ' · Last sync ' + age(lastSync)}
      </p>
      {lastSync && (
        <div className='space-y-1 tabular-nums'>
          <p>{stats.pending} queued{stats.oldest && ' · Oldest received ' + age(stats.oldest)}</p>
          <p className='flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground'>
            <span>{stats.retries} {stats.retries === 1 ? 'retry' : 'retries'}</span>
            <span>{stats.expired} expired</span>
            <span>{stats.rejected} rejected</span>
            <span>{stats.overloaded} refused for overload</span>
          </p>
        </div>
      )}
      {locked && <p>Unlock the Dispatcher’s credential store to reconnect.</p>}
      {state === 'offline' && <p>Showing the last known queue while the Dispatcher reconnects.</p>}
    </section>
  );
}

export function ConnectionSettings({ load }: { load?: Load }) {
  const [state, setState] = useState<State>('loading');
  const [request, refresh] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update() {
      try {
        const result = await load?.();
        if (!stopped) setState(result ?? 'unsupported');
      } catch {
        if (!stopped) setState('offline');
      }
      if (!stopped && load) timer = setTimeout(update, 30_000);
    }
    void update();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [load, request]);
  return (
    <section aria-label='External services' className='space-y-3'>
      {typeof state === 'object' && state.edge && <Edge edge={state.edge} />}
      {typeof state === 'object' && state.connections.length > 0 ? (
        <ul className='divide-y'>{state.connections.map(c => <Status key={c.name} connection={c} />)}</ul>
      ) : (
        <p role='status' className='text-sm'>
          {state === 'loading' ? 'Checking connections…' :
            state === 'offline' ? 'The Dispatcher is offline.' :
            state === 'unsupported' ? 'Connect to an updated Dispatcher to see external services.' : 'No external services connected.'}
        </p>
      )}
      <div className='flex items-center justify-between gap-3 pt-1'>
        <p className='text-muted-foreground'>Manage access with <code>weave connections</code> on the Dispatcher.</p>
        {load && <Button variant='outline' size='sm' disabled={state === 'loading'} onClick={() => {
          setState('loading');
          refresh(value => value + 1);
        }}>Refresh</Button>}
      </div>
    </section>
  );
}
