import type { ProcessInfo } from '@/host/native-threads';

const labels: Record<ProcessInfo['state'], string> = {
  running: 'Running',
  failed: 'Failed',
  starting: 'Starting',
  stopping: 'Stopping',
  succeeded: 'Completed',
  cancelled: 'Stopped',
  publishing: 'Publishing',
  conflict: 'Publication blocked',
  unknown: 'Outcome unknown',
  queued: 'Queued',
};

export function StateMark({ info }: { info: Pick<ProcessInfo, 'state' | 'exitCode'> }) {
  const { state, exitCode } = info;
  const dot =
    state === 'running'
      ? 'bg-emerald-500'
      : ['failed', 'conflict', 'unknown'].includes(state)
        ? 'bg-destructive'
        : ['queued', 'starting', 'stopping', 'publishing'].includes(state)
          ? 'bg-amber-500'
          : 'bg-muted-foreground';
  return (
    <span className='inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'>
      <span className={'size-1.5 rounded-full ' + dot} />
      {labels[state]}
      {exitCode !== null && ' · ' + exitCode}
    </span>
  );
}

export function time(millis: number) {
  return new Date(millis).toLocaleString([], {
    hour: 'numeric',
    minute: '2-digit',
    month: 'short',
    day: 'numeric',
  });
}

export function cost(micros: number) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(micros / 1_000_000);
}

export function Properties({ info: p }: { info: ProcessInfo }) {
  const rows = [
    ['Command ID', p.id],
    ['Type', p.mode],
    ['Started', p.startedAt ? time(p.startedAt) : 'Pending'],
    ['Computer', p.computer],
    ['Environment', p.environment],
    ...(p.tree === 'computer-only'
      ? [['Workspace', 'Computer only']]
      : [
          ['Working Tree', p.tree],
          ['Directory', p.directory || '/'],
          ['Approved revision', p.revision],
          ['Published revision', p.published ?? 'Unconfirmed'],
        ]),
    ['Started by', p.external ? 'External · ' + p.external : (p.threadId ?? 'You')],
    [
      'Deadline',
      p.deadline ? time(p.deadline) : p.hourMicros == null ? 'No timeout' : 'One hour after start',
    ],
    ...(p.deadline != null ? [['Reserved cost', cost(p.costMicros)]] : []),
    ...(p.maxCostMicros != null ? [['Total limit', cost(p.maxCostMicros)]] : []),
    ...(p.hourMicros != null
      ? [
          ['Hourly rate', cost(p.hourMicros)],
          ['Automatic extension', p.keepAlive ? 'Within budget' : 'Off'],
        ]
      : []),
  ];
  return (
    <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs'>
      {rows.map(([label, value]) => (
        <div key={label} className='contents'>
          <dt className='text-muted-foreground'>{label}</dt>
          <dd className='select-text wrap-anywhere'>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
