import { describe, expect, it } from 'vitest';
import { cadence, initialSchedule, nextScheduled, runTime, scheduleInput, type ScheduleDraft } from './bot-schedules';

const now = Date.parse('2026-12-31T21:15Z');
const make = (overrides: Partial<ScheduleDraft> = {}) => scheduleInput({
  ...initialSchedule('Africa/Johannesburg', now), name: '  Friday check ', prompt: ' Send a summary. ', ...overrides,
}, now);

describe("a Bot's schedule", () => {
  it('starts with tomorrow in the chosen zone, including on the other side of midnight', () => {
    expect(initialSchedule('Africa/Johannesburg', now).date).toBe('2027-01-01');
    expect(initialSchedule('Asia/Kathmandu', now).date).toBe('2027-01-02');
    expect(make()).toEqual({
      name: 'Friday check', prompt: 'Send a summary.', at: Date.parse('2027-01-01T07:00Z'), zone: 'Africa/Johannesburg', missed: 'latest',
    });
    expect(make({ zone: 'Asia/Kathmandu', time: '00:00', missed: 'skip', date: '2027-01-02' })).toMatchObject({
      at: Date.parse('2027-01-01T18:15Z'), missed: 'skip',
    });
  });

  it('refuses a past, invalid, skipped or ambiguous time and ignores the device zone', () => {
    expect(() => make({ date: '2026-12-31', time: '23:15' })).toThrow(/future/);
    expect(() => make({ date: '2027-02-29' })).toThrow(/valid date/);
    expect(() => make({ zone: 'Moon/Sea' })).toThrow(/time zone/);
    expect(() => make({ time: '24:00' })).toThrow(/valid time/);
    expect(() => make({ prompt: '  ' })).toThrow(/message/);
    const zone = 'America/New_York';
    expect(() => make({ zone, date: '2027-03-14', time: '02:30' })).toThrow(/skip/);
    expect(() => make({ zone, date: '2027-11-07', time: '01:30' })).toThrow(/repeat/);
    expect(make({ zone, date: '2027-03-14', time: '03:15' }).at).toEqual(Date.parse('2027-03-14T07:15Z'));
    expect(runTime(now, 'Moon/Sea')).toContain('UTC');
  });

  it.each([
    ['daily', '7 0 * * *', 'Daily at 00:07'],
    ['weekdays', '7 0 * * 1-5', 'Weekdays at 00:07'],
    ['weekly', '7 0 * * 0', 'Every Sunday at 00:07'],
    ['monthly', '7 0 18 * *', 'Monthly on day 18 at 00:07'],
    ['yearly', '7 0 18 1 *', 'Every January 18 at 00:07'],
  ] as const)('sends %s in wall time, with no instant', (repeat, cron, label) => {
    const input = make({ repeat, time: '00:07', day: 18, weekday: 0 });
    expect(input).toEqual({ name: 'Friday check', prompt: 'Send a summary.', cron, zone: 'Africa/Johannesburg', missed: 'latest' });
    expect(cadence({ cron, zone: input.zone })).toBe(label);
  });

  it('accepts a leap day and rejects impossible recurrence dates', () => {
    expect(make({ repeat: 'yearly', month: 2, day: 29 }).cron).toBe('0 9 29 2 *');
    expect(() => make({ repeat: 'yearly', month: 2, day: 30 })).toThrow(/day of the month/);
    expect(() => make({ repeat: 'monthly', day: 0 })).toThrow(/day of the month/);
    expect(() => make({ repeat: 'weekly', weekday: 10 })).toThrow(/day of the week/);
  });

  it('previews the first real day for every rule without requiring a name or message', () => {
    const draft = initialSchedule('Africa/Johannesburg', now);
    const next = (overrides: Partial<ScheduleDraft>) => nextScheduled({ ...draft, ...overrides }, now);
    expect(next({})).toBe(Date.parse('2027-01-01T07:00Z'));
    expect(next({ repeat: 'daily', time: '23:15' })).toBe(Date.parse('2027-01-01T21:15Z'));
    expect(next({ repeat: 'weekly', weekday: 0 })).toBe(Date.parse('2027-01-03T07:00Z'));
    expect(next({ repeat: 'yearly', month: 2, day: 29 })).toBe(Date.parse('2028-02-29T07:00Z'));
    expect(nextScheduled({ ...draft, repeat: 'monthly', day: 31 }, Date.parse('2027-01-31T07:00Z'))).toBe(Date.parse('2027-03-31T07:00Z'));
    expect(nextScheduled({ ...draft, repeat: 'weekdays' }, Date.parse('2027-01-01T07:01Z'))).toBe(Date.parse('2027-01-04T07:00Z'));
    expect(nextScheduled({ ...draft, repeat: 'yearly', month: 2, day: 29 }, Date.parse('2096-03-01T12:00Z'))).toBe(Date.parse('2104-02-29T07:00Z'));
  });

  it('matches the Dispatcher across clock changes, including a half-hour gap', () => {
    const draft = initialSchedule('America/New_York');
    const on = (now: string, time: string, zone = draft.zone) =>
      nextScheduled({ ...draft, repeat: 'daily', time, zone }, Date.parse(now));
    expect(on('2026-03-08T05:00Z', '02:30')).toBe(Date.parse('2026-03-08T07:00Z'));
    expect(on('2026-11-01T04:00Z', '01:30')).toBe(Date.parse('2026-11-01T05:30Z'));
    expect(on('2026-11-01T06:05Z', '01:30')).toBe(Date.parse('2026-11-02T06:30Z'));
    expect(on('2026-10-03T14:00Z', '02:05', 'Australia/Lord_Howe')).toBe(Date.parse('2026-10-03T15:30Z'));
  });

  it('preserves unfamiliar cron schedules created outside the app', () => {
    expect(cadence({ cron: '0 * * * *', zone: 'UTC' })).toBe('Every hour');
    for (const cron of ['@daily', '5 * * * *', '0 9 * * MON,WED', '0 9 30 2 *', '0 9 * * 1,5']) {
      expect(cadence({ cron, zone: 'UTC' })).toBe(cron);
    }
  });
});
