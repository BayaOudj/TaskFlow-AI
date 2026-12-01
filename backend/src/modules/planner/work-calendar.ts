import type { NormalizedPlannerInput } from './planner.types.js';
import {
  MINUTE_MS,
  addDays,
  ceilToMinute,
  dayOfWeek,
  floorToMinute,
  formatLocalDate,
  toLocalDate,
  zonedTimeToUtc,
} from './time-zone.js';

/** Half-open interval [start, end) in UTC epoch ms, always minute-aligned. */
export interface Interval {
  start: number;
  end: number;
}

export interface WorkDay {
  localDate: string;
  windowStart: number;
  windowEnd: number;
  /** Minutes of existing planned work on this local calendar day (overlaps merged). */
  existingMinutes: number;
  /** Daily budget left for new work: max(0, dailyAvailableMinutes - existingMinutes). */
  capacity: number;
  /** Parts of the working window that are after `now` and not covered by existing work. */
  free: Interval[];
  /** Minutes actually usable for new work: min(capacity, total free minutes). */
  usable: number;
}

export interface WorkCalendar {
  days: WorkDay[];
  horizonStart: number;
  horizonEnd: number;
  /** Merged existing planned work (minute-aligned). */
  busy: Interval[];
}

export interface PlacedSlot extends Interval {
  localDate: string;
  minutes: number;
}

const minutesOf = (iv: Interval): number => Math.round((iv.end - iv.start) / MINUTE_MS);

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

/** `base` minus every interval in `holes` (holes must be merged and sorted). */
function subtract(base: Interval, holes: Interval[]): Interval[] {
  const out: Interval[] = [];
  let cursor = base.start;
  for (const hole of holes) {
    if (hole.end <= cursor) continue;
    if (hole.start >= base.end) break;
    if (hole.start > cursor) out.push({ start: cursor, end: Math.min(hole.start, base.end) });
    cursor = Math.max(cursor, hole.end);
    if (cursor >= base.end) break;
  }
  if (cursor < base.end) out.push({ start: cursor, end: base.end });
  return out;
}

function overlapMinutes(range: Interval, intervals: Interval[]): number {
  let total = 0;
  for (const iv of intervals) {
    const start = Math.max(range.start, iv.start);
    const end = Math.min(range.end, iv.end);
    if (end > start) total += (end - start) / MINUTE_MS;
  }
  return Math.round(total);
}

export function buildWorkCalendar(input: NormalizedPlannerInput, nowMs: number): WorkCalendar {
  const { timeZone, dailyAvailableMinutes, horizonDays, workingDays } = input;
  const [h, m] = input.workdayStartTime.split(':').map(Number) as [number, number];
  const startMinute = h * 60 + m;

  // Existing work is widened to whole minutes so it can never be partially overlapped.
  const busy = mergeIntervals(
    input.existingPlannedWork.map((b) => ({ start: floorToMinute(b.start), end: ceilToMinute(b.end) })),
  );

  const today = toLocalDate(nowMs, timeZone);
  const horizonStart = zonedTimeToUtc(today, 0, timeZone);
  const horizonEnd = zonedTimeToUtc(addDays(today, horizonDays), 0, timeZone);
  const working = new Set(workingDays);

  const days: WorkDay[] = [];
  for (let offset = 0; offset < horizonDays; offset++) {
    const date = addDays(today, offset);
    if (!working.has(dayOfWeek(date))) continue;

    const dayStart = zonedTimeToUtc(date, 0, timeZone);
    const dayEnd = zonedTimeToUtc(addDays(date, 1), 0, timeZone);
    const windowStart = zonedTimeToUtc(date, startMinute, timeZone);
    // Window length is measured in real elapsed minutes, so DST days keep the same budget.
    const windowEnd = Math.min(windowStart + dailyAvailableMinutes * MINUTE_MS, dayEnd);

    const existingMinutes = overlapMinutes({ start: dayStart, end: dayEnd }, busy);
    const capacity = Math.max(0, dailyAvailableMinutes - existingMinutes);

    const effectiveStart = Math.max(windowStart, nowMs);
    const free =
      effectiveStart < windowEnd ? subtract({ start: effectiveStart, end: windowEnd }, busy) : [];
    const freeMinutes = free.reduce((sum, iv) => sum + minutesOf(iv), 0);

    days.push({
      localDate: formatLocalDate(date),
      windowStart,
      windowEnd,
      existingMinutes,
      capacity,
      free,
      usable: Math.min(capacity, freeMinutes),
    });
  }

  return { days, horizonStart, horizonEnd, busy };
}

/** Working minutes usable for new work strictly before `deadlineMs`, ignoring other tasks. */
export function usableMinutesBefore(calendar: WorkCalendar, deadlineMs: number): number {
  let total = 0;
  for (const day of calendar.days) {
    if (day.windowStart >= deadlineMs) break;
    const freeBefore = day.free.reduce((sum, iv) => {
      const end = Math.min(iv.end, deadlineMs);
      return end > iv.start ? sum + Math.floor((end - iv.start) / MINUTE_MS) : sum;
    }, 0);
    total += Math.min(day.capacity, freeBefore);
  }
  return total;
}

export function totalUsableMinutes(calendar: WorkCalendar): number {
  return calendar.days.reduce((sum, d) => sum + d.usable, 0);
}

/**
 * Sequential, earliest-first allocator. Each `place` call consumes the
 * earliest free minutes, so slots of different tasks can never overlap, and
 * per-day consumption can never exceed the day's remaining capacity.
 */
export class SequentialAllocator {
  private readonly days: { localDate: string; free: Interval[]; remaining: number }[];
  private remainingUsable: number;

  constructor(calendar: WorkCalendar) {
    this.days = calendar.days.map((d) => ({
      localDate: d.localDate,
      free: d.free.map((iv) => ({ ...iv })),
      remaining: d.capacity,
    }));
    this.remainingUsable = totalUsableMinutes(calendar);
  }

  get remainingMinutes(): number {
    return this.remainingUsable;
  }

  /** Places `minutes` of work, or returns null (consuming nothing) if it cannot fit in the horizon. */
  place(minutes: number): PlacedSlot[] | null {
    if (minutes > this.remainingUsable) return null;

    const slots: PlacedSlot[] = [];
    let need = minutes;
    for (const day of this.days) {
      while (need > 0 && day.remaining > 0 && day.free.length > 0) {
        const iv = day.free[0]!;
        const take = Math.min(need, day.remaining, minutesOf(iv));
        const end = iv.start + take * MINUTE_MS;
        const prev = slots[slots.length - 1];
        if (prev && prev.end === iv.start && prev.localDate === day.localDate) {
          prev.end = end;
          prev.minutes += take;
        } else {
          slots.push({ start: iv.start, end, localDate: day.localDate, minutes: take });
        }
        iv.start = end;
        if (iv.start >= iv.end) day.free.shift();
        day.remaining -= take;
        need -= take;
      }
      if (need === 0) break;
    }

    this.remainingUsable -= minutes;
    return slots;
  }
}
