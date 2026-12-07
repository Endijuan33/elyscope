import { describe, expect, it } from 'vitest';
import { formatSlot, isoWeekLabel, nextRun, parseSchedule, prevRun } from '../../src/jobs/schedule.js';

const TZ = 'Africa/Tunis'; // UTC+1 all year
const at = (iso: string): Date => new Date(iso);
const iso = (d: Date): string => d.toISOString();

describe('parseSchedule', () => {
  it('parses daily, weekly and every', () => {
    expect(parseSchedule('daily 21:00')).toEqual({ kind: 'daily', hour: 21, minute: 0 });
    expect(parseSchedule('weekly sun 20:00')).toEqual({ kind: 'weekly', weekday: 0, hour: 20, minute: 0 });
    expect(parseSchedule('weekly mon 07:30')).toEqual({ kind: 'weekly', weekday: 1, hour: 7, minute: 30 });
    expect(parseSchedule('every 6h')).toEqual({ kind: 'every', everyMs: 6 * 3_600_000 });
    expect(parseSchedule('every 30m')).toEqual({ kind: 'every', everyMs: 30 * 60_000 });
  });

  it('refuses anything else', () => {
    for (const bad of ['daily 25:00', 'daily 9:00', 'weekly sunday 20:00', 'every 0h', 'every 25h', 'hourly', '']) {
      expect(() => parseSchedule(bad), bad).toThrow();
    }
  });
});

describe('next and previous run in Africa/Tunis', () => {
  const weekly = parseSchedule('weekly sun 20:00');
  const daily = parseSchedule('daily 21:00');
  const six = parseSchedule('every 6h');

  it('weekly sun 20:00 is Sunday 19:00 UTC', () => {
    expect(iso(nextRun(weekly, at('2026-12-05T12:00:00Z'), TZ))).toBe('2026-12-06T19:00:00.000Z');
    expect(iso(nextRun(weekly, at('2026-12-06T18:59:59Z'), TZ))).toBe('2026-12-06T19:00:00.000Z');
    // strictly after: at the slot itself the next one is a week later
    expect(iso(nextRun(weekly, at('2026-12-06T19:00:00Z'), TZ))).toBe('2026-12-13T19:00:00.000Z');
    expect(iso(prevRun(weekly, at('2026-12-06T19:00:00Z'), TZ))).toBe('2026-12-06T19:00:00.000Z');
    expect(iso(prevRun(weekly, at('2026-12-06T18:59:59Z'), TZ))).toBe('2026-11-29T19:00:00.000Z');
    expect(iso(prevRun(weekly, at('2026-12-09T08:00:00Z'), TZ))).toBe('2026-12-06T19:00:00.000Z');
  });

  it('weekly crosses month and year ends', () => {
    expect(iso(nextRun(weekly, at('2026-12-28T10:00:00Z'), TZ))).toBe('2027-01-03T19:00:00.000Z');
    expect(iso(prevRun(weekly, at('2027-01-02T10:00:00Z'), TZ))).toBe('2026-12-27T19:00:00.000Z');
  });

  it('daily 21:00 is 20:00 UTC', () => {
    expect(iso(nextRun(daily, at('2026-12-06T19:59:00Z'), TZ))).toBe('2026-12-06T20:00:00.000Z');
    expect(iso(nextRun(daily, at('2026-12-06T20:00:00Z'), TZ))).toBe('2026-12-07T20:00:00.000Z');
    expect(iso(prevRun(daily, at('2026-12-06T19:59:00Z'), TZ))).toBe('2026-12-05T20:00:00.000Z');
    expect(iso(prevRun(daily, at('2026-12-06T20:00:00Z'), TZ))).toBe('2026-12-06T20:00:00.000Z');
  });

  it('every 6h lands on 00:00, 06:00, 12:00 and 18:00 Tunis time', () => {
    expect(iso(nextRun(six, at('2026-12-06T04:59:00Z'), TZ))).toBe('2026-12-06T05:00:00.000Z'); // 06:00 local
    // 18:00 local is a slot itself; strictly after it comes local midnight (23:00 UTC)
    expect(iso(nextRun(six, at('2026-12-06T17:00:00Z'), TZ))).toBe('2026-12-06T23:00:00.000Z');
    // 00:30 local on 7 Dec: the last slot was local midnight (23:00 UTC), the next 06:00 local
    expect(iso(prevRun(six, at('2026-12-06T23:30:00Z'), TZ))).toBe('2026-12-06T23:00:00.000Z');
    expect(iso(nextRun(six, at('2026-12-06T23:30:00Z'), TZ))).toBe('2026-12-07T05:00:00.000Z');
  });

  it('an interval that does not divide the day restarts at midnight', () => {
    const seven = parseSchedule('every 7h');
    // 21:00 local is a slot; the next one is local midnight, not 04:00
    expect(iso(nextRun(seven, at('2026-12-06T20:00:00Z'), TZ))).toBe('2026-12-06T23:00:00.000Z');
  });

  it('works in a zone with daylight saving time too', () => {
    const noon = parseSchedule('daily 12:00');
    // Europe/Berlin moves to UTC+2 on 29 March 2026
    expect(iso(nextRun(noon, at('2026-03-28T11:30:00Z'), 'Europe/Berlin'))).toBe('2026-03-29T10:00:00.000Z');
    expect(iso(prevRun(noon, at('2026-03-28T10:59:00Z'), 'Europe/Berlin'))).toBe('2026-03-27T11:00:00.000Z');
  });
});

describe('isoWeekLabel', () => {
  it('labels weeks by the local date', () => {
    expect(isoWeekLabel(at('2026-12-06T19:00:00Z'), TZ)).toBe('2026-W49');
    // 23:30 UTC on Sunday is already Monday 7 Dec in Tunis
    expect(isoWeekLabel(at('2026-12-06T23:30:00Z'), TZ)).toBe('2026-W50');
    expect(isoWeekLabel(at('2026-01-01T12:00:00Z'), TZ)).toBe('2026-W01');
  });

  it('handles the 53-week year 2026', () => {
    expect(isoWeekLabel(at('2026-12-31T12:00:00Z'), TZ)).toBe('2026-W53');
    expect(isoWeekLabel(at('2027-01-03T12:00:00Z'), TZ)).toBe('2026-W53');
    expect(isoWeekLabel(at('2027-01-04T12:00:00Z'), TZ)).toBe('2027-W01');
  });
});

describe('formatSlot', () => {
  it('reads like a person writes it, in local time', () => {
    expect(formatSlot(at('2026-12-06T19:00:00Z'), TZ)).toBe('Sun 6 Dec 20:00 (Tunis)');
    expect(formatSlot(at('2026-12-13T19:00:00Z'), 'America/New_York')).toBe('Sun 13 Dec 14:00 (New York)');
  });
});
