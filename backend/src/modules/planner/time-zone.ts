/**
 * Minimal, dependency-free IANA time-zone helpers built on `Intl`.
 *
 * All engine arithmetic is done on UTC epoch milliseconds. Time zones are only
 * used to answer "which local calendar day is this?" and "what UTC instant is
 * 09:00 local on 2026-12-01?". The host process time zone is never used.
 */

export const MINUTE_MS = 60_000;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.length === 0) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export interface LocalDate {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
}

interface LocalDateTime extends LocalDate {
  hour: number;
  minute: number;
  second: number;
}

function localParts(epochMs: number, timeZone: string): LocalDateTime {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochMs));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** Offset of `timeZone` from UTC at the given instant, in milliseconds. */
function offsetMs(epochMs: number, timeZone: string): number {
  const p = localParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(epochMs / 1000) * 1000;
  return asUtc - truncated;
}

/** Local calendar date of an instant in `timeZone`. */
export function toLocalDate(epochMs: number, timeZone: string): LocalDate {
  const { year, month, day } = localParts(epochMs, timeZone);
  return { year, month, day };
}

/** Adds whole calendar days to a local date (pure date arithmetic, no time zone involved). */
export function addDays(date: LocalDate, days: number): LocalDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 0 = Sunday … 6 = Saturday. */
export function dayOfWeek(date: LocalDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

export function formatLocalDate(date: LocalDate): string {
  const mm = String(date.month).padStart(2, '0');
  const dd = String(date.day).padStart(2, '0');
  return `${date.year}-${mm}-${dd}`;
}

/**
 * Converts a local wall-clock time in `timeZone` to a UTC instant.
 * For wall times that do not exist (DST spring-forward gap) the result is
 * shifted forward past the gap. Ambiguous wall times (fall-back) resolve to
 * the earlier instant.
 */
export function zonedTimeToUtc(
  date: LocalDate,
  minutesAfterMidnight: number,
  timeZone: string,
): number {
  const wallAsUtc = Date.UTC(date.year, date.month - 1, date.day, 0, minutesAfterMidnight);
  const firstGuess = wallAsUtc - offsetMs(wallAsUtc, timeZone);
  const candidate = wallAsUtc - offsetMs(firstGuess, timeZone);
  // If the candidate does not land on the requested wall time we are inside a
  // DST gap; the first guess is then the instant just after the gap.
  const landed = localParts(candidate, timeZone);
  const landedMinutes = landed.hour * 60 + landed.minute;
  const sameDay = landed.year === date.year && landed.month === date.month && landed.day === date.day;
  if (sameDay && landedMinutes === minutesAfterMidnight % (24 * 60)) return candidate;
  return Math.max(candidate, firstGuess);
}

export function toIso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export function ceilToMinute(epochMs: number): number {
  return Math.ceil(epochMs / MINUTE_MS) * MINUTE_MS;
}

export function floorToMinute(epochMs: number): number {
  return Math.floor(epochMs / MINUTE_MS) * MINUTE_MS;
}
