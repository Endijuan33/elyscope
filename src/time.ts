/** Time zone helpers (no dependency). Schedules run in risk.timezone (Africa/Tunis by default). */

/** Offset of `tz` from UTC at `at`, in milliseconds (positive east of UTC). */
export function tzOffsetMs(tz: string, at: Date = new Date()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(at)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', number>;
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - (at.getTime() - at.getMilliseconds());
}

/** Unix seconds of local midnight (in `tz`) of the day that contains `at`. */
export function startOfDay(tz: string, at: Date = new Date()): number {
  const off = tzOffsetMs(tz, at);
  const local = new Date(at.getTime() + off);
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return Math.floor((midnightAsUtc - off) / 1000);
}
