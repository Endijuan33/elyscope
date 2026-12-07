/**
 * Job schedules in a time zone (risk.timezone, Africa/Tunis by default), with
 * no dependency beyond src/time.ts:
 *
 *   "daily HH:MM"        every day at that local time
 *   "weekly sun HH:MM"   once a week (mon, tue, wed, thu, fri, sat, sun)
 *   "every 6h" / "every 30m"
 *
 * nextRun() is the first slot strictly after a time, prevRun() the last slot at
 * or before it. "every N" slots count from local midnight, so they land on the
 * same wall-clock times each day (every 6h: 00:00, 06:00, 12:00, 18:00) and a
 * restart never shifts them. An interval that does not divide 24h restarts at
 * midnight (every 7h: 00:00, 07:00, 14:00, 21:00, 00:00).
 */
import { tzOffsetMs } from '../time.js';

export type Schedule =
  | { kind: 'daily'; hour: number; minute: number }
  /** weekday: 0 = Sunday ... 6 = Saturday. */
  | { kind: 'weekly'; weekday: number; hour: number; minute: number }
  | { kind: 'every'; everyMs: number };

const DAY_MS = 86_400_000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function clock(hh: string, mm: string, spec: string): { hour: number; minute: number } {
  const hour = Number(hh);
  const minute = Number(mm);
  if (hour > 23 || minute > 59) throw new Error(`bad time in schedule "${spec}"`);
  return { hour, minute };
}

export function parseSchedule(spec: string): Schedule {
  const s = spec.trim().toLowerCase();
  let m = /^daily (\d{2}):(\d{2})$/.exec(s);
  if (m) return { kind: 'daily', ...clock(m[1]!, m[2]!, spec) };
  m = /^weekly (mon|tue|wed|thu|fri|sat|sun) (\d{2}):(\d{2})$/.exec(s);
  if (m) {
    return { kind: 'weekly', weekday: WEEKDAYS.indexOf(m[1] as (typeof WEEKDAYS)[number]), ...clock(m[2]!, m[3]!, spec) };
  }
  m = /^every (\d+)([mh])$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const everyMs = n * (m[2] === 'h' ? 3_600_000 : 60_000);
    if (n <= 0 || everyMs > DAY_MS) throw new Error(`interval out of range in schedule "${spec}" (1m to 24h)`);
    return { kind: 'every', everyMs };
  }
  throw new Error(`unknown schedule "${spec}": use "daily HH:MM", "weekly sun HH:MM" or "every 6h"`);
}

interface LocalParts {
  y: number;
  m: number;
  d: number;
  wd: number;
  h: number;
  mi: number;
}

function localParts(at: Date, tz: string): LocalParts {
  const t = new Date(at.getTime() + tzOffsetMs(tz, at));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), wd: t.getUTCDay(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
}

/** UTC milliseconds of a local wall-clock time in `tz`. Day overflow is fine (Date.UTC normalizes it). */
export function localTimeMs(tz: string, y: number, m: number, d: number, h = 0, mi = 0): number {
  const asUtc = Date.UTC(y, m, d, h, mi);
  // Two passes so a time next to a DST change uses the offset in force at that time.
  const first = asUtc - tzOffsetMs(tz, new Date(asUtc));
  return asUtc - tzOffsetMs(tz, new Date(first));
}

/** First slot strictly after `after`. */
export function nextRun(s: Schedule, after: Date, tz: string): Date {
  const t = after.getTime();
  const l = localParts(after, tz);
  if (s.kind === 'daily') {
    let c = localTimeMs(tz, l.y, l.m, l.d, s.hour, s.minute);
    if (c <= t) c = localTimeMs(tz, l.y, l.m, l.d + 1, s.hour, s.minute);
    return new Date(c);
  }
  if (s.kind === 'weekly') {
    const delta = (s.weekday - l.wd + 7) % 7;
    let c = localTimeMs(tz, l.y, l.m, l.d + delta, s.hour, s.minute);
    if (c <= t) c = localTimeMs(tz, l.y, l.m, l.d + delta + 7, s.hour, s.minute);
    return new Date(c);
  }
  const midnight = localTimeMs(tz, l.y, l.m, l.d);
  const nextMidnight = localTimeMs(tz, l.y, l.m, l.d + 1);
  const k = Math.floor((t - midnight) / s.everyMs) + 1;
  return new Date(Math.min(midnight + k * s.everyMs, nextMidnight));
}

/** Last slot at or before `at`. */
export function prevRun(s: Schedule, at: Date, tz: string): Date {
  const t = at.getTime();
  const l = localParts(at, tz);
  if (s.kind === 'daily') {
    let c = localTimeMs(tz, l.y, l.m, l.d, s.hour, s.minute);
    if (c > t) c = localTimeMs(tz, l.y, l.m, l.d - 1, s.hour, s.minute);
    return new Date(c);
  }
  if (s.kind === 'weekly') {
    const delta = (l.wd - s.weekday + 7) % 7;
    let c = localTimeMs(tz, l.y, l.m, l.d - delta, s.hour, s.minute);
    if (c > t) c = localTimeMs(tz, l.y, l.m, l.d - delta - 7, s.hour, s.minute);
    return new Date(c);
  }
  const midnight = localTimeMs(tz, l.y, l.m, l.d);
  const k = Math.floor((t - midnight) / s.everyMs);
  return new Date(midnight + k * s.everyMs);
}

/** ISO 8601 week of the local date in `tz`, e.g. "2026-W49". */
export function isoWeekLabel(at: Date, tz: string): string {
  const l = localParts(at, tz);
  const date = new Date(Date.UTC(l.y, l.m, l.d));
  const dow = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dow); // the Thursday of this week decides the year
  const year = date.getUTCFullYear();
  const week = Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** "Sun 13 Dec 20:00 (Tunis)": a slot as people read it. */
export function formatSlot(at: Date, tz: string): string {
  const l = localParts(at, tz);
  const city = (tz.split('/').pop() ?? tz).replace(/_/g, ' ');
  return `${WEEKDAY_NAMES[l.wd]} ${l.d} ${MONTHS[l.m]} ${pad(l.h)}:${pad(l.mi)} (${city})`;
}
