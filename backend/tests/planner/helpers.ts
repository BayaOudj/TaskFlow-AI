import { expect } from 'vitest';
import type { PlannerInput, PlannerResult } from '../../src/modules/planner/index.js';

type TaskInput = PlannerInput['tasks'][number];

/** Tuesday 2026-12-01 08:00 UTC. Default window is 09:00–13:00 UTC (240 min). */
export const NOW = '2026-12-01T08:00:00Z';

export function task(id: string, overrides: Partial<TaskInput> = {}): TaskInput {
  return {
    id,
    status: 'TODO',
    priority: 'MEDIUM',
    estimatedMinutes: 60,
    deadline: null,
    ...overrides,
  };
}

export function input(overrides: Partial<PlannerInput> = {}): PlannerInput {
  return {
    now: NOW,
    timeZone: 'UTC',
    dailyAvailableMinutes: 240,
    workdayStartTime: '09:00',
    tasks: [],
    ...overrides,
  };
}

const ms = (value: string | Date): number => new Date(value).getTime();

/**
 * Checks every hard guarantee of the engine against a result:
 * no overlaps (incl. existing work), daily limit, durations, deadlines
 * unchanged, nothing in the past, closed tasks never scheduled, every open
 * task accounted for exactly once.
 */
export function expectValidPlan(plan: PlannerResult, source: PlannerInput): void {
  const slots = plan.scheduledTasks.flatMap((t) =>
    t.slots.map((s) => ({ taskId: t.taskId, start: ms(s.start), end: ms(s.end), localDate: s.localDate, minutes: s.minutes })),
  );
  const existing = (source.existingPlannedWork ?? []).map((b) => ({ taskId: '(existing)', start: ms(b.start), end: ms(b.end) }));

  // 1. No overlaps between any two slots or with existing planned work.
  const all = [...slots, ...existing].sort((a, b) => a.start - b.start);
  for (let i = 1; i < all.length; i++) {
    const prev = all[i - 1]!;
    const cur = all[i]!;
    if (prev.taskId === '(existing)' && cur.taskId === '(existing)') continue;
    expect(cur.start, `overlap between ${prev.taskId} and ${cur.taskId}`).toBeGreaterThanOrEqual(prev.end);
  }

  // 2. Daily limit (new + existing) respected.
  for (const day of plan.dailyLoad) {
    expect(day.newlyPlannedMinutes + Math.min(day.existingPlannedMinutes, source.dailyAvailableMinutes)).toBeLessThanOrEqual(
      source.dailyAvailableMinutes,
    );
    const slotMinutes = slots.filter((s) => s.localDate === day.localDate).reduce((n, s) => n + s.minutes, 0);
    expect(slotMinutes).toBe(day.newlyPlannedMinutes);
    // Slots stay inside the day's working window.
    for (const s of slots.filter((x) => x.localDate === day.localDate)) {
      expect(s.start).toBeGreaterThanOrEqual(ms(day.windowStart));
      expect(s.end).toBeLessThanOrEqual(ms(day.windowEnd));
    }
  }

  const now = ms(source.now);
  for (const t of plan.scheduledTasks) {
    // 3. Duration fully covered, slot bookkeeping consistent.
    expect(t.slots.reduce((n, s) => n + s.minutes, 0)).toBe(t.estimatedMinutes);
    for (const s of t.slots) expect((ms(s.end) - ms(s.start)) / 60_000).toBe(s.minutes);
    expect(t.proposedStart).toBe(t.slots[0]!.start);
    expect(t.proposedEnd).toBe(t.slots[t.slots.length - 1]!.end);
    // 4. Never in the past.
    expect(ms(t.proposedStart)).toBeGreaterThanOrEqual(now);
    // 5. Risk status consistent with times.
    if (t.deadline === null) expect(t.riskStatus).toBe('NO_DEADLINE');
    else if (ms(t.proposedEnd) > ms(t.deadline)) expect(t.riskStatus).toBe('LATE');
    else expect(['ON_TRACK', 'AT_RISK']).toContain(t.riskStatus);
    expect(t.reasons.length).toBeGreaterThan(0);
  }

  // 6. Deadlines echoed unchanged; closed tasks never scheduled; each open task appears once.
  const outputs = [...plan.scheduledTasks, ...plan.unschedulableTasks];
  for (const src of source.tasks) {
    const matches = outputs.filter((o) => o.taskId === src.id);
    const isParentOfAnother = source.tasks.some((t) => t.parentTaskId === src.id && t.id !== src.id);
    if (src.status === 'DONE' || src.status === 'CANCELLED' || isParentOfAnother) {
      expect(matches).toHaveLength(0);
      expect(plan.excludedTasks.map((e) => e.taskId)).toContain(src.id);
    } else {
      expect(matches).toHaveLength(1);
      const expected = src.deadline ? new Date(src.deadline).toISOString() : null;
      expect(matches[0]!.deadline).toBe(expected);
    }
  }

  // 7. Ordering metadata.
  expect(plan.orderedTaskIds).toEqual(plan.scheduledTasks.map((t) => t.taskId));
  plan.scheduledTasks.forEach((t, i) => expect(t.order).toBe(i + 1));
  expect(plan.algorithm.globallyOptimal).toBe(false);
}
