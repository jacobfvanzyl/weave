import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, BubbleChatIcon, Calendar03Icon, Clock01Icon, Delete02Icon, HistoryIcon, RefreshIcon } from '@hugeicons/core-free-icons';
import type { AppActions, AppController, ScheduleAction, ScheduleRun, ScheduleSummary } from '@/app/app-controller';
import { useWindowActive } from '@/app/use-window-active';
import { NewScheduleDialog, type ScheduleOwner } from '@/components/bots/new-schedule-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { cadence, runTime } from '@/session/bot-schedules';

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
const touch = 'pointer-coarse:min-h-11 pointer-coarse:min-w-11';

function RunState({ run }: { run: ScheduleRun }) {
  const state = run.state === 'finished' ? run.outcome ?? run.state : run.state;
  const label = {
    ended: 'Completed', finished: 'Finished', skipped: 'Skipped', waiting: 'Waiting', queued: 'Queued',
    started: 'Started', running: 'Running', failed: 'Failed', interrupted: 'Interrupted', stopped: 'Stopped', cancelled: 'Cancelled',
  }[state];
  return (
    <span className={cn('font-medium', (state === 'failed' || state === 'interrupted') && 'text-destructive',
      (state === 'skipped' || state === 'waiting') && 'text-warning', state === 'ended' && 'text-success')}>
      {label}
    </span>
  );
}

type ReadThread = (threadId: string, description: string) => void;

// The Dispatcher reads the newest occurrence for both the schedule and its
// history. The requests can straddle a state change and finish in either order.
function latestRun(known: ScheduleRun | undefined, read: ScheduleRun | undefined) {
  if (!known || !read) return read ?? known;
  if (known.id !== read.id) return known.at > read.at ? known : read;
  if (known.state === 'waiting') return read;
  if (known.state === 'started' && read.state !== 'waiting') return read;
  return known;
}

type RememberRun = (id: string, run: ScheduleRun) => void;

function RecentRuns({ schedule, load, refresh, onRead, remember }: {
  remember: RememberRun;
  schedule: ScheduleSummary;
  load: NonNullable<AppActions['scheduleRuns']>;
  refresh: number;
  onRead?: ReadThread;
}) {
  const [runs, setRuns] = useState<ScheduleRun[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let current = true;
    setError(undefined);
    load(schedule.id).then(
      (listed) => {
        if (!current) return;
        setRuns(listed);
        if (listed[0]) remember(schedule.id, listed[0]);
      },
      (cause) => { if (current) setError(describe(cause)); },
    );
    return () => { current = false; };
  }, [load, schedule.id, refresh, remember]);
  if (error) return <p role='alert' className='text-destructive'>{error}</p>;
  if (!runs) return <Spinner aria-label='Loading recent runs' />;
  const { last } = schedule;
  const history = last ? [last, ...runs.filter((run) => run.id !== last.id)] : runs;
  if (history.length === 0) return <p className='text-muted-foreground'>No runs yet.</p>;
  return (
    <ol aria-label={`Recent runs of ${schedule.name}`} className='divide-y divide-border'>
      {history.map((run) => {
        const { threadId } = run;
        const time = runTime(run.at, schedule.zone);
        return (
          <li key={run.id} className='grid gap-0.5 py-2 last:pb-0'>
            <div className='flex flex-wrap items-center justify-between gap-x-1'>
              <span><RunState run={run} />{run.manual && ' · Manual'}{run.late && ' · Catch-up'}</span>
              {onRead && threadId
                ? (
                  <button type='button' className='inline-flex items-center gap-1 rounded-sm text-primary tabular-nums hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11'
                    title='View thread' aria-label={`View thread for ${schedule.name} on ${time}`}
                    onClick={() => onRead(threadId, `${schedule.name} · ${time} · ${schedule.zone}`)}>
                    <HugeiconsIcon icon={BubbleChatIcon} className='size-3.5' strokeWidth={1.75} aria-hidden />
                    {time}
                  </button>
                )
                : <span className='text-muted-foreground tabular-nums'>{time}</span>}
            </div>
            {run.why && <p className='text-muted-foreground'>{run.why}</p>}
          </li>
        );
      })}
    </ol>
  );
}

function ScheduleRow({ schedule, actions, connected, disabled, working, refresh, onRead, remember, onChange, closed }: {
  closed?: boolean;
  remember: RememberRun;
  schedule: ScheduleSummary;
  actions: AppActions;
  connected: boolean;
  disabled: boolean;
  working: boolean;
  refresh: number;
  onRead?: ReadThread;
  onChange(action: ScheduleAction): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const details = useId();
  const { name, prompt, at, paused, zone, last } = schedule;
  const passed = at !== undefined && at <= Date.now();
  const next = schedule.next ?? (schedule.nextAt !== undefined ? runTime(schedule.nextAt, zone) : undefined);
  const toggle = paused ? 'Resume' : 'Pause';
  return (
    <li className='grid min-w-0 gap-2 rounded-xl border border-border bg-work-background p-3 wrap-anywhere'>
      <div className='flex items-start gap-2.5'>
        <div className='mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary'>
          <HugeiconsIcon icon={schedule.wakeUp ? Clock01Icon : Calendar03Icon} strokeWidth={1.75} className='size-4' aria-hidden />
        </div>
        <div className='grid min-w-0 flex-1 gap-0.5'>
          <div className='flex items-center gap-1.5'>
            <h3 className='min-w-0 flex-1 text-sm font-medium'>{schedule.wakeUp ? 'Wake-up' : name}</h3>
            {working && <Spinner className='size-4' aria-label='Updating schedule' />}
            {paused ? <span className='text-warning'>Paused</span> : passed && <span className='text-muted-foreground'>Past</span>}
          </div>
          <span className='text-muted-foreground'>{cadence(schedule)} · {zone}</span>
        </div>
      </div>
      {prompt && <p className={cn('whitespace-pre-wrap text-xs/relaxed', !expanded && 'line-clamp-3')}>{prompt}</p>}
      <div className='grid gap-0.5 text-xs text-muted-foreground empty:hidden'>
        {paused && <p className='text-warning first-letter:uppercase'>{paused}</p>}
        {!paused && at === undefined && next && <p>Next run · {next}</p>}
        {last && <p>Last run · <RunState run={last} /> · {runTime(last.at, zone)}{last.why && <> · {last.why}</>}</p>}
      </div>
      <div className='-mx-1 flex flex-wrap items-center gap-1'>
        <Button variant='ghost' className={cn(touch, 'text-muted-foreground')} aria-expanded={expanded} aria-controls={details}
          aria-label={`History for ${name}`} onClick={() => setExpanded(!expanded)}>
          <HugeiconsIcon icon={HistoryIcon} strokeWidth={1.75} className='size-3.5' aria-hidden />History
        </Button>
        {actions.changeSchedule && (
          <>
            {!passed && !closed && (
              <Button variant='ghost' className={cn(touch, 'ml-auto')} disabled={disabled}
                aria-label={`${toggle} ${name}`} onClick={() => onChange(paused ? 'resume' : 'pause')}>{toggle}</Button>
            )}
            {!closed && <Button variant='outline' className={cn(touch, passed && 'ml-auto')} disabled={disabled}
              aria-label={`Run ${name} now`} onClick={() => onChange('run')}>Run now</Button>}
            <Button size='icon' variant='ghost' className={cn(touch, closed && 'ml-auto', 'text-muted-foreground hover:text-destructive')}
              disabled={disabled} aria-label={`Remove ${name}`} title='Remove' onClick={() => onChange('remove')}>
              <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.75} aria-hidden />
            </Button>
          </>
        )}
      </div>
      <div id={details} hidden={!expanded}>
        {expanded && (
          <div className='grid gap-1 border-t border-border pt-2'>
            <p className='text-muted-foreground'>{schedule.missed === 'latest' ? 'Catches up on the latest missed run.' : 'Skips missed runs.'}</p>
            {connected && actions.scheduleRuns && <RecentRuns refresh={refresh} schedule={schedule} load={actions.scheduleRuns} onRead={onRead} remember={remember} />}
          </div>
        )}
      </div>
    </li>
  );
}

type Confirmation = { schedule: ScheduleSummary; action: 'run' | 'remove' };

// Check just after the earliest due time, then follow a pending run more closely.
// An idle panel can also change when the Bot or another device edits a schedule.
function nextCheck(schedules: ScheduleSummary[]) {
  const now = Date.now();
  let delay = 60_000;
  for (const { last, paused, nextAt, at } of schedules) {
    if (last?.state === 'started' || last?.state === 'waiting') delay = Math.min(delay, 15_000);
    const due = nextAt ?? at;
    if (paused || due === undefined) continue;
    if (due > now) delay = Math.min(delay, due - now + 1_000);
    // A Dispatcher with a slower clock may still report the same next run.
    else if (nextAt !== undefined) delay = Math.min(delay, 15_000);
  }
  return delay;
}

/** The Dispatcher lists schedules on request, so refresh after each change and on reconnect. */
export function BotSchedules({ controller, bot, onAsk, onRead, closed }: {
  controller: AppController;
  bot: ScheduleOwner;
  closed?: boolean;
  onAsk?(): void;
  onRead?: ReadThread;
}) {
  const { actions, model } = controller;
  const connected = model.dispatcher?.status === 'connected';
  const active = useWindowActive();
  const newButton = useRef<HTMLButtonElement>(null);
  const confirmTitle = useRef<HTMLHeadingElement>(null);
  const [schedules, setSchedules] = useState<ScheduleSummary[]>();
  const remember = useCallback<RememberRun>((id, run) => {
    setSchedules((current) => current?.map((item) => item.id === id
      ? { ...item, last: latestRun(item.last, run) }
      : item));
  }, []);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<Confirmation>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [refresh, setRefresh] = useState({ version: 0, quiet: false });
  const catchUp = useRef(false);
  const [loading, setLoading] = useState(false);
  const disabled = !connected || (loading && !refresh.quiet) || !!busy;
  const reload = (message?: string) => {
    setNotice(message);
    setRefresh(({ version }) => ({ version: version + 1, quiet: false }));
  };
  useEffect(() => {
    if (!actions.botSchedules || !connected) return;
    let current = true;
    setLoading(true);
    setError(undefined);
    actions.botSchedules(bot.id).then(
      (listed) => {
        if (!current) return;
        setSchedules((previous) => {
          const known = new Map(previous?.map(({ id, last }) => [id, last]));
          return listed.map((item) => ({ ...item, last: latestRun(known.get(item.id), item.last) }));
        });
      },
      (cause) => { if (current) setError(describe(cause)); },
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [actions.botSchedules, bot.id, connected, refresh]);

  // There is no schedule watch. Don't disable a focused button to check in the
  // background or replace a schedule while the person is confirming an action.
  useEffect(() => {
    if (!active) {
      catchUp.current = true;
      return;
    }
    if (disabled || loading || error || adding || confirm || !schedules) return;
    const timer = setTimeout(() => {
      catchUp.current = false;
      setRefresh(({ version }) => ({ version: version + 1, quiet: true }));
    }, catchUp.current ? 0 : nextCheck(schedules));
    return () => clearTimeout(timer);
  }, [schedules, active, disabled, loading, error, adding, confirm]);

  const act = async (schedule: ScheduleSummary, action: ScheduleAction) => {
    if (!actions.changeSchedule || disabled) return;
    setBusy(schedule.id);
    setError(undefined);
    setNotice(undefined);
    try {
      await actions.changeSchedule(schedule.id, action);
      switch (action) {
        case 'pause': reload('Schedule paused. It will skip runs until you resume it.'); break;
        case 'resume': reload("Schedule resumed. It won't catch up on runs missed while paused."); break;
        case 'run': reload('Run requested. Check its status below.'); break;
        case 'remove': reload(schedule.wakeUp ? 'Wake-up removed.' : 'Schedule removed.'); break;
      }
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section aria-label='Schedules and wake-ups' className={cn('grid min-w-0 gap-3', onAsk && 'px-4 py-3')}>
      <div className='flex items-center justify-end gap-2'>
        {onAsk && <h3 className='mr-auto font-semibold'>Schedules and wake-ups</h3>}
        <Button variant='ghost' size='icon' className={touch} title='Refresh schedules' aria-label='Refresh schedules'
          busy={loading} disabled={disabled} onClick={() => reload()}>
          {!loading && <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.75} aria-hidden />}
        </Button>
        {!closed && actions.addBotSchedule && (
          <Button type='button' ref={newButton} className={touch} disabled={!connected || !!busy} onClick={() => setAdding(true)}>
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} aria-hidden />New schedule
          </Button>
        )}
      </div>
      {onAsk && <p className='text-muted-foreground wrap-anywhere'>
        <button type='button' className='relative rounded-sm font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-y-3 pointer-coarse:after:inset-x-0'
          onClick={onAsk}>Ask {bot.name} in chat</button> to set up a schedule or a one-time reminder.
      </p>}
      {closed && <Alert><AlertDescription>This Thread is closed. You can still review and remove its schedules.</AlertDescription></Alert>}
      {!connected && <Alert><AlertDescription>Reconnect to the Dispatcher to manage schedules.</AlertDescription></Alert>}
      {notice && <p role='status' className='text-muted-foreground wrap-anywhere'>{notice}</p>}
      {error && <Alert variant='destructive'><AlertDescription className='wrap-anywhere'>{error}</AlertDescription></Alert>}
      {schedules?.length === 0 && !error && connected && (
        <div className='grid justify-items-center gap-2 rounded-xl border border-dashed border-border px-4 py-8 text-center'>
          <HugeiconsIcon icon={Calendar03Icon} className='size-6 text-icon-muted' strokeWidth={1.5} aria-hidden />
          <p className='text-sm font-medium'>No schedules yet</p>
          <p className='max-w-56 text-muted-foreground'>Try a weekday briefing or a reminder to check a build.</p>
        </div>
      )}
      <ul aria-label='Schedules and wake-ups' className='grid min-w-0 gap-2'>
        {schedules?.map((schedule) => (
          <ScheduleRow closed={closed} key={schedule.id} schedule={schedule} actions={actions} connected={connected} disabled={disabled} working={busy === schedule.id}
            refresh={refresh.version} remember={remember} onRead={actions.peekThread ? onRead : undefined} onChange={(action) => {
              if (action === 'remove' || action === 'run') setConfirm({ schedule, action });
              else void act(schedule, action);
            }} />
        ))}
      </ul>
      {adding && actions.addBotSchedule && (
        <NewScheduleDialog bot={bot} trigger={newButton} connected={connected} add={actions.addBotSchedule} onClose={() => setAdding(false)}
          onAdded={(schedule) => { setAdding(false); reload(`Created ${schedule.name}.`); }} />
      )}
      {confirm && (
        <AlertDialog open onOpenChange={(open) => { if (!open) setConfirm(undefined); }}>
          <AlertDialogContent initialFocus={confirmTitle} className='max-h-[calc(var(--app-height)-2rem)] w-[calc(100%-2rem)] overflow-y-auto wrap-anywhere'>
            <AlertDialogHeader>
              <AlertDialogTitle ref={confirmTitle} tabIndex={-1} className='outline-none'>
                {confirm.action === 'run' ? `Run ${confirm.schedule.wakeUp ? 'this wake-up' : confirm.schedule.name} now?`
                  : `Remove ${confirm.schedule.wakeUp ? 'this wake-up' : confirm.schedule.name}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirm.action === 'run'
                  ? `Send ${bot.name} an extra message, even if paused. The schedule stays the same. If the last run is still in progress, this run is skipped.`
                  : `This also removes the run history. A turn already in progress will keep running.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {confirm.schedule.prompt && (
              <div role='region' aria-label='Scheduled message' tabIndex={0}
                className='max-h-[min(12rem,24dvh)] overflow-y-auto overscroll-contain rounded-lg bg-muted/50 p-2 text-xs/relaxed whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring'>
                {confirm.schedule.prompt}
              </div>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel className={touch}>{confirm.action === 'run' ? 'Cancel' : 'Keep it'}</AlertDialogCancel>
              <AlertDialogAction className={touch} disabled={disabled} variant={confirm.action === 'run' ? 'default' : 'destructive'} onClick={() => {
                void act(confirm.schedule, confirm.action);
                setConfirm(undefined);
              }}>{confirm.action === 'run' ? 'Run now' : 'Remove'}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  );
}
