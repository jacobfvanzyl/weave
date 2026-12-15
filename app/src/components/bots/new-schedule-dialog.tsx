import { memo, useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Calendar03Icon } from '@hugeicons/core-free-icons';
import type { AppActions, BotSummary, ScheduleSummary } from '@/app/app-controller';
import { useSoftKeyboard } from '@/app/use-soft-keyboard';
import { NativeSelect } from '@/components/fields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { daysInMonth, initialSchedule, months, nextScheduled, runTime, scheduleInput, weekdays, type Repeat, type ScheduleDraft, type ScheduleTiming } from '@/session/bot-schedules';

const field = 'grid min-w-0 gap-1.5';
const control = 'h-9 scroll-mt-8 scroll-mb-3 pointer-coarse:h-11';

const Zones = memo(function Zones({ botZone }: { botZone: string }) {
  // Keep the Bot's and this device's spellings even when they're aliases, such as US/Eastern.
  const zones = [...new Set([botZone, Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])])];
  return <datalist id='schedule-zones'>{zones.map((zone) => <option value={zone} key={zone} />)}</datalist>;
});

/** The preview needs no message, network request or write. Revisit it if the form
 * stays open through the time shown or the device wakes up. */
const NextRun = memo(function NextRun(when: ScheduleTiming) {
  const [tick, refresh] = useState(0);
  let at: number | undefined;
  try {
    at = nextScheduled(when);
  } catch {
    // A partially edited date or zone is normal. Save shows a precise error if needed.
  }
  useEffect(() => {
    if (at === undefined) return;
    const update = () => refresh((count) => count + 1);
    const timer = setTimeout(update, Math.max(1, Math.min(86_400_000, at - Date.now() + 1)));
    document.addEventListener('visibilitychange', update);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, [at, tick]);
  if (at === undefined) return null;
  const primary = runTime(at, when.zone.trim());
  const local = runTime(at, Intl.DateTimeFormat().resolvedOptions().timeZone);
  return (
    <div role='status' className='flex min-w-0 gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs/relaxed'>
      <HugeiconsIcon icon={Calendar03Icon} strokeWidth={1.8} className='mt-px size-4 shrink-0 text-icon-muted' aria-hidden />
      <span className='min-w-0 wrap-anywhere'>
        <span className='font-medium'>Next run</span> · <time dateTime={new Date(at).toISOString()}>{primary}</time>
        {local !== primary && <span className='block text-muted-foreground'>On this device · {local}</span>}
      </span>
    </div>
  );
});

export type ScheduleOwner = Pick<BotSummary, 'id' | 'name' | 'zone'> &
  Partial<Pick<BotSummary, 'thread' | 'connected' | 'hostName' | 'paused'>>;

/** The person chooses when to prompt the Bot. Its agent, thread and permissions remain the Bot's. */
export function NewScheduleDialog({ bot, trigger, connected, add, onClose, onAdded }: {
  bot: ScheduleOwner;
  trigger: RefObject<HTMLButtonElement | null>;
  connected: boolean;
  add: NonNullable<AppActions['addBotSchedule']>;
  onClose(): void;
  onAdded(schedule: ScheduleSummary): void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const keyboard = useSoftKeyboard();
  // The keyboard can keep shrinking the visible page after focus has moved into a field.
  useEffect(() => {
    const dialog = popup.current;
    if (!keyboard || !dialog) return;
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      if (focused && dialog.contains(focused)) focused.scrollIntoView({ block: 'nearest' });
    });
    observer.observe(dialog);
    return () => observer.disconnect();
  }, [keyboard]);
  const [draft, setDraft] = useState(() => initialSchedule(bot.zone));
  const yearly = draft.repeat === 'yearly';
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const update = (fields: Partial<ScheduleDraft>) => {
    setError(undefined);
    setDraft((value) => ({ ...value, ...fields }));
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !connected) return;
    setError(undefined);
    try {
      const input = scheduleInput(draft);
      setSaving(true);
      onAdded(await add(bot.id, input));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent ref={popup} className='max-h-[calc(var(--app-height)-2rem)] overflow-y-auto sm:max-w-md' showCloseButton={!saving}
        initialFocus={window.matchMedia?.('(pointer: coarse)').matches ? title : true} finalFocus={trigger}>
        <DialogHeader>
          <DialogTitle ref={title} tabIndex={-1} className='pr-7 outline-none'>New schedule</DialogTitle>
          <DialogDescription className='wrap-anywhere'>
            {bot.hostName === undefined
              ? 'The message joins this Thread’s queue. Tools still need their usual approvals.'
              : <>{bot.name} will receive this message {bot.thread ? 'in its current thread' : 'in a new thread'} with its usual permissions.</>}
          </DialogDescription>
        </DialogHeader>
        <form aria-label='New schedule' className='grid min-w-0 gap-3' onSubmit={save}>
          <fieldset className='grid min-w-0 gap-3' disabled={saving}>
            <div className={field}>
              <Label htmlFor='schedule-name'>Schedule name</Label>
              <Input id='schedule-name' className={control} required autoComplete='off' placeholder='Morning review'
                value={draft.name} onChange={(event) => update({ name: event.target.value })} />
            </div>
            <div className={field}>
              <Label htmlFor='schedule-prompt'>Message</Label>
              <Textarea id='schedule-prompt' required rows={3} className='max-h-40 min-h-20 scroll-mt-8 scroll-mb-3 bg-input-background dark:bg-input-background'
                placeholder='Review the overnight builds and flag failures that need my attention.'
                value={draft.prompt} onChange={(event) => update({ prompt: event.target.value })} />
            </div>
            <div className='grid grid-cols-2 gap-3'>
              <div className={field}>
                <Label htmlFor='schedule-repeat'>Repeat</Label>
                <NativeSelect id='schedule-repeat' className={control} value={draft.repeat} onChange={(event) => {
                  const repeat = event.target.value as Repeat;
                  update({ repeat, day: repeat === 'yearly' ? Math.min(draft.day, daysInMonth(draft.month)) : draft.day });
                }}>
                  <option value='once'>Once</option>
                  <option value='daily'>Daily</option>
                  <option value='weekdays'>Weekdays</option>
                  <option value='weekly'>Weekly</option>
                  <option value='monthly'>Monthly</option>
                  <option value='yearly'>Yearly</option>
                </NativeSelect>
              </div>
              <div className={field}>
                <Label htmlFor='schedule-time'>Time</Label>
                <Input id='schedule-time' type='time' required className={control} value={draft.time} onChange={(event) => update({ time: event.target.value })} />
              </div>
            </div>
            {draft.repeat === 'once' && (
              <div className={field}>
                <Label htmlFor='schedule-date'>Date</Label>
                <Input id='schedule-date' type='date' required className={control} value={draft.date} onChange={(event) => update({ date: event.target.value })} />
              </div>
            )}
            {draft.repeat === 'weekly' && (
              <div className={field}>
                <Label htmlFor='schedule-weekday'>Day of the week</Label>
                <NativeSelect id='schedule-weekday' className={control} value={draft.weekday} onChange={(event) => update({ weekday: Number(event.target.value) })}>
                  {weekdays.map((name, index) => <option key={name} value={index}>{name}</option>)}
                </NativeSelect>
              </div>
            )}
            {(draft.repeat === 'monthly' || yearly) && (
              <div className='grid grid-cols-2 gap-x-3 gap-y-1.5'>
                {yearly && (
                  <div className={field}>
                    <Label htmlFor='schedule-month'>Month</Label>
                    <NativeSelect id='schedule-month' className={control} value={draft.month} onChange={(event) => {
                      const month = Number(event.target.value);
                      update({ month, day: Math.min(draft.day, daysInMonth(month)) });
                    }}>
                      {months.map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
                    </NativeSelect>
                  </div>
                )}
                <div className={yearly ? field : 'col-span-2 grid gap-1.5'}>
                  <Label htmlFor='schedule-day'>Day of the month</Label>
                  <NativeSelect id='schedule-day' className={control} value={draft.day} onChange={(event) => update({ day: Number(event.target.value) })}>
                    {Array.from({ length: yearly ? daysInMonth(draft.month) : 31 }, (_, day) => <option key={day} value={day + 1}>{day + 1}</option>)}
                  </NativeSelect>
                </div>
                {yearly && draft.day === 29 && draft.month === 2 && <p className='col-span-2 text-xs text-muted-foreground'>Only runs in leap years.</p>}
                {!yearly && draft.day > 28 && <p className='col-span-2 text-xs text-muted-foreground'>Months without this day are skipped.</p>}
              </div>
            )}
            <div className={field}>
              <Label htmlFor='schedule-zone'>Time zone</Label>
              <Input id='schedule-zone' required autoComplete='off' autoCapitalize='off' spellCheck={false} list='schedule-zones'
                className={control} value={draft.zone} onChange={(event) => update({ zone: event.target.value })} />
              <Zones botZone={bot.zone} />
            </div>
            <NextRun repeat={draft.repeat} zone={draft.zone} time={draft.time} date={draft.date}
              weekday={draft.weekday} day={draft.day} month={draft.month} />
            <Label htmlFor='schedule-catch-up' className='gap-2.5 py-1'>
              <Checkbox id='schedule-catch-up' checked={draft.missed === 'latest'} onCheckedChange={(checked) => update({ missed: checked ? 'latest' : 'skip' })} />
              Catch up on the latest missed run
            </Label>
            {bot.connected === false && <Alert><AlertDescription>Runs will wait for {bot.hostName} to reconnect.</AlertDescription></Alert>}
            {bot.paused && <Alert className='border-warning/40'><AlertDescription>
              {bot.name} is paused. It will skip scheduled runs until you answer its pending requests.
            </AlertDescription></Alert>}
          </fieldset>
          {!connected && <Alert><AlertDescription>Reconnect to the Dispatcher to create this schedule.</AlertDescription></Alert>}
          {error && <Alert variant='destructive'><AlertDescription className='wrap-anywhere'>{error}</AlertDescription></Alert>}
          <DialogFooter>
            <Button type='button' variant='outline' className='pointer-coarse:min-h-11' disabled={saving} onClick={onClose}>Cancel</Button>
            <Button type='submit' className='pointer-coarse:min-h-11' busy={saving} disabled={!connected || !draft.name.trim() || !draft.prompt.trim() || !draft.zone.trim()}>
              {saving ? 'Creating…' : 'Create schedule'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
