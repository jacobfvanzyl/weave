// A Bot's schedule is in its own time zone, which may be neither this device's nor its Host's.
// Recurrences stay in wall time. Only a one-off sends an instant to the Dispatcher.
import type { NewBotSchedule, ScheduleSummary } from '@/app/app-controller';

export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export type Repeat = 'once' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly';

// February 29 is a valid yearly choice. Cron skips the years that don't have one.
export const daysInMonth = (month: number) => new Date(Date.UTC(2000, month, 0)).getUTCDate();

export type ScheduleDraft = {
  name: string;
  prompt: string;
  zone: string;
  repeat: Repeat;
  date: string;
  time: string;
  weekday: number;
  day: number;
  month: number;
  missed: NewBotSchedule['missed'];
};

const DAY = 86_400_000;

function clock(zone: string) {
  if (!zone || /^[+-]/.test(zone)) throw new Error('Choose a named time zone.');
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
  } catch {
    throw new Error('Choose a time zone such as Africa/Johannesburg or UTC.');
  }
}

/** Calendar fields in a zone as a UTC number, so two clocks can be compared without parsing localized text. */
function wallTime(format: Intl.DateTimeFormat, at: number): number {
  const values = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute);
}

export function initialSchedule(zone: string, now = Date.now()): ScheduleDraft {
  let today: number;
  try {
    today = wallTime(clock(zone), now);
  } catch {
    // The Dispatcher may know a newer zone than the web view. Let the person choose another.
    today = now;
  }
  return {
    name: '', prompt: '', zone, repeat: 'once', time: '09:00', date: new Date(today + DAY).toISOString().slice(0, 10),
    weekday: 1, day: 1, month: 1, missed: 'latest',
  };
}

/** The offsets on either side of a clock change give every possible instant for this wall time. */
function candidates(format: Intl.DateTimeFormat, wall: number) {
  const offsets = new Set([wall - DAY, wall, wall + DAY].map((sample) => wallTime(format, sample) - sample));
  const nearby = [...offsets].map((offset) => wall - offset).sort((a, b) => a - b);
  return { nearby, matches: nearby.filter((at) => wallTime(format, at) === wall) };
}

/** Reject a skipped or ambiguous one-off instead of silently moving the person's request. */
function onceAt(format: Intl.DateTimeFormat, date: string, time: string, now: number): number {
  const stamp = `${date}T${time}:00.000Z`;
  const wall = Date.parse(stamp);
  if (!Number.isFinite(wall) || new Date(wall).toISOString() !== stamp) throw new Error('Choose a valid date.');
  const { matches } = candidates(format, wall);
  if (!matches.length) throw new Error('The clocks skip this time. Choose another time.');
  if (matches.length > 1) throw new Error('The clocks repeat this time. Choose another time or use UTC.');
  if (matches[0] <= now) throw new Error('Choose a date and time in the future.');
  return matches[0];
}

export function scheduleInput(draft: ScheduleDraft, now = Date.now()): NewBotSchedule {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  const zone = draft.zone.trim();
  if (!name || !prompt) throw new Error('Give the schedule a name and a message.');
  const { hour, minute, at, month, day } = timing(draft, now);
  const fields = { name, prompt, zone, missed: draft.missed };
  if (at !== undefined) return { ...fields, at };
  const weekday = draft.repeat === 'weekly' ? draft.weekday : draft.repeat === 'weekdays' ? '1-5' : '*';
  return { ...fields, cron: `${minute} ${hour} ${day} ${month} ${weekday}` };
}

export type ScheduleTiming = Omit<ScheduleDraft, 'name' | 'prompt' | 'missed'>;

function timing(draft: ScheduleTiming, now: number) {
  const format = clock(draft.zone.trim());
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) throw new Error('Choose a valid time.');
  const [hour, minute] = draft.time.split(':').map(Number);
  const at = draft.repeat === 'once' ? onceAt(format, draft.date, draft.time, now) : undefined;
  const month = draft.repeat === 'yearly' ? draft.month : '*';
  const day = draft.repeat === 'monthly' || draft.repeat === 'yearly' ? draft.day : '*';
  if (month !== '*' && !months[month - 1]) throw new Error('Choose a month.');
  if (day !== '*' && (!Number.isInteger(day) || day < 1 || day > (month === '*' ? 31 : daysInMonth(month)))) {
    throw new Error('Choose a valid day of the month.');
  }
  if (draft.repeat === 'weekly' && !weekdays[draft.weekday]) throw new Error('Choose a day of the week.');
  return { format, hour, minute, at, month, day };
}

const MINUTE = 60_000;

/** Match the Dispatcher's rule for a recurrence in a repeated or skipped hour.
 * Take the earlier occurrence, or find the first valid minute after the gap. */
function occurrence(format: Intl.DateTimeFormat, wall: number) {
  const { matches, nearby } = candidates(format, wall);
  if (matches.length) return matches[0];
  let before = nearby[0];
  let after = nearby[nearby.length - 1];
  while (after - before > MINUTE) {
    const mid = before + Math.floor((after - before) / (MINUTE * 2)) * MINUTE;
    if (wallTime(format, mid) < wall) before = mid;
    else after = mid;
  }
  return after;
}

/** Preview the presets on this device. The Dispatcher supplies the next run after saving.
 * Iterate calendar days in the chosen zone, never elapsed 24-hour periods from now. */
export function nextScheduled(draft: ScheduleTiming, now = Date.now()): number | undefined {
  const { format, at, hour, minute } = timing(draft, now);
  if (at !== undefined) return at;
  const today = Math.floor(wallTime(format, now) / DAY) * DAY;
  // A leap day can be eight years away across a non-leap century.
  for (let n = 0; n <= 8 * 366; n++) {
    const date = new Date(today + n * DAY);
    if (draft.repeat === 'weekdays' && (date.getUTCDay() === 0 || date.getUTCDay() === 6)) continue;
    if (draft.repeat === 'weekly' && date.getUTCDay() !== draft.weekday) continue;
    if (draft.repeat === 'yearly' && date.getUTCMonth() + 1 !== draft.month) continue;
    if ((draft.repeat === 'monthly' || draft.repeat === 'yearly') && date.getUTCDate() !== draft.day) continue;
    const next = occurrence(format, date.getTime() + (hour * 60 + minute) * MINUTE);
    if (next > now) return next;
  }
}

export function runTime(at: number, zone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  };
  try {
    return new Date(at).toLocaleString(undefined, { ...options, timeZone: zone });
  } catch {
    return `${new Date(at).toLocaleString(undefined, { ...options, timeZone: 'UTC' })} UTC`;
  }
}

/** Describe just the presets we know. Other clients and Bots can give a full cron expression. */
export function cadence({ cron, at, zone }: Pick<ScheduleSummary, 'cron' | 'at' | 'zone'>): string {
  if (at !== undefined) return `Once · ${runTime(at, zone)}`;
  const fields = cron.trim().split(/\s+/);
  const [minute, hour, day, month, weekday] = fields;
  if (cron === '0 * * * *') return 'Every hour';
  if (fields.length !== 5 || !/^([0-5]?\d)$/.test(minute) || !/^([01]?\d|2[0-3])$/.test(hour)) return cron;
  const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  if (month !== '*') {
    const index = Number(month);
    if (!/^([1-9]|1[0-2])$/.test(month) || !/^[1-9]\d?$/.test(day) || Number(day) > daysInMonth(index) || weekday !== '*') return cron;
    return `Every ${months[index - 1]} ${day} at ${time}`;
  }
  if (day === '*') {
    if (weekday === '*') return `Daily at ${time}`;
    if (weekday === '1-5') return `Weekdays at ${time}`;
    if (/^[0-6]$/.test(weekday)) return `Every ${weekdays[Number(weekday)]} at ${time}`;
  }
  if (weekday === '*' && /^([1-9]|[12]\d|3[01])$/.test(day)) return `Monthly on day ${day} at ${time}`;
  return cron;
}
