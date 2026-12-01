import { describe, expect, it } from 'vitest';
import {
  PlannerValidationError,
  generateSchedule,
  type PlannerInput,
} from '../../src/modules/planner/index.js';
import { expectValidPlan, input, task } from './helpers.js';

const plan = (i: PlannerInput) => {
  const result = generateSchedule(i);
  expectValidPlan(result, i);
  return result;
};
const byId = (result: ReturnType<typeof generateSchedule>, id: string) => {
  const found = result.scheduledTasks.find((t) => t.taskId === id);
  if (!found) throw new Error(`task ${id} not scheduled`);
  return found;
};
const codes = (reasons: { code: string }[]) => reasons.map((r) => r.code);

describe('scheduling engine – all tasks fit', () => {
  it('schedules every task back-to-back, earliest deadline first, all ON_TRACK', () => {
    const i = input({
      tasks: [
        task('c', { estimatedMinutes: 30, deadline: '2026-12-03T17:00:00Z' }),
        task('a', { estimatedMinutes: 60, deadline: '2026-12-01T17:00:00Z' }),
        task('b', { estimatedMinutes: 45, deadline: '2026-12-02T17:00:00Z' }),
      ],
    });
    const result = plan(i);

    expect(result.orderedTaskIds).toEqual(['a', 'b', 'c']);
    expect(result.scheduledTasks.map((t) => [t.proposedStart, t.proposedEnd])).toEqual([
      ['2026-12-01T09:00:00.000Z', '2026-12-01T10:00:00.000Z'],
      ['2026-12-01T10:00:00.000Z', '2026-12-01T10:45:00.000Z'],
      ['2026-12-01T10:45:00.000Z', '2026-12-01T11:15:00.000Z'],
    ]);
    expect(result.scheduledTasks.every((t) => t.riskStatus === 'ON_TRACK')).toBe(true);
    expect(result.unschedulableTasks).toEqual([]);
    expect(result.deadlineConflicts).toEqual([]);
    expect(result.summary).toMatchObject({
      tasksConsidered: 3,
      scheduledCount: 3,
      totalRequiredMinutes: 135,
      availableWorkingMinutes: 240 * 30,
      scheduledMinutes: 135,
      capacityShortfallMinutes: 0,
      onTrackCount: 3,
    });
    expect(codes(byId(result, 'a').reasons)).toContain('ORDERED_BY_EARLIEST_DEADLINE');
  });

  it('starts at "now" when called in the middle of the working window', () => {
    const result = plan(input({ now: '2026-12-01T10:20:30Z', tasks: [task('a', { estimatedMinutes: 30 })] }));
    // now is rounded up to the next whole minute
    expect(byId(result, 'a').proposedStart).toBe('2026-12-01T10:21:00.000Z');
  });

  it('places tasks without a deadline after deadline work, by priority then id', () => {
    const result = plan(
      input({
        tasks: [
          task('n-low', { priority: 'LOW' }),
          task('n-high', { priority: 'HIGH' }),
          task('d', { deadline: '2026-12-10T00:00:00Z' }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['d', 'n-high', 'n-low']);
    expect(byId(result, 'n-high').riskStatus).toBe('NO_DEADLINE');
    expect(byId(result, 'n-high').slackMinutes).toBeNull();
  });

  it('marks on-time tasks with little slack as AT_RISK', () => {
    const result = plan(
      input({ atRiskBufferMinutes: 60, tasks: [task('a', { estimatedMinutes: 60, deadline: '2026-12-01T10:30:00Z' })] }),
    );
    const a = byId(result, 'a');
    expect(a.riskStatus).toBe('AT_RISK');
    expect(a.slackMinutes).toBe(30);
    expect(codes(a.reasons)).toContain('LOW_DEADLINE_SLACK');
    expect(result.summary.atRiskCount).toBe(1);
  });
});

describe('scheduling engine – multiple tasks competing for limited time', () => {
  it('keeps feasible earlier work on time and marks the task that cannot fit as LATE', () => {
    // Only 120 min (09:00–11:00) exist before the shared 11:00 deadline; 180 min are requested.
    const i = input({
      dailyAvailableMinutes: 120,
      tasks: [
        task('t3', { deadline: '2026-12-01T11:00:00Z' }),
        task('t1', { deadline: '2026-12-01T11:00:00Z' }),
        task('t2', { deadline: '2026-12-01T11:00:00Z' }),
      ],
    });
    const result = plan(i);

    expect(result.orderedTaskIds).toEqual(['t1', 't2', 't3']);
    expect(byId(result, 't1').riskStatus).toBe('ON_TRACK');
    expect(byId(result, 't2').riskStatus).toBe('AT_RISK'); // finishes exactly at the deadline
    const t3 = byId(result, 't3');
    expect(t3.riskStatus).toBe('LATE');
    expect(t3.proposedStart).toBe('2026-12-02T09:00:00.000Z');
    expect(t3.slackMinutes).toBe(-(23 * 60));
    expect(codes(t3.reasons)).toEqual(['COMPETING_WORK_BEFORE_DEADLINE']);
    expect(t3.deadline).toBe('2026-12-01T11:00:00.000Z'); // deadline untouched
    expect(result.deadlineConflicts).toEqual(['t3']);
    expect(result.summary.lateCount).toBe(1);
  });

  it('splits long work across days without exceeding the daily limit', () => {
    const result = plan(input({ dailyAvailableMinutes: 120, tasks: [task('big', { estimatedMinutes: 300 })] }));
    const big = byId(result, 'big');
    expect(big.slots.map((s) => [s.localDate, s.minutes])).toEqual([
      ['2026-12-01', 120],
      ['2026-12-02', 120],
      ['2026-12-03', 60],
    ]);
    expect(codes(big.reasons)).toContain('SPLIT_ACROSS_WORKING_DAYS');
  });

  it('treats existing planned work as busy time that also counts against the daily limit', () => {
    const i = input({
      existingPlannedWork: [
        { start: '2026-12-01T09:30:00Z', end: '2026-12-01T10:30:00Z', label: 'meeting' },
        // Outside the window, but still work done that day: consumes the daily budget.
        { start: '2026-12-01T18:00:00Z', end: '2026-12-01T19:00:00Z', label: 'evening review' },
      ],
      tasks: [task('a', { estimatedMinutes: 60 }), task('b', { estimatedMinutes: 90 })],
    });
    const result = plan(i);
    expect(byId(result, 'a').slots.map((s) => [s.start, s.end])).toEqual([
      ['2026-12-01T09:00:00.000Z', '2026-12-01T09:30:00.000Z'],
      ['2026-12-01T10:30:00.000Z', '2026-12-01T11:00:00.000Z'],
    ]);
    // 240 - 120 existing = 120 budget on Dec 1; a uses 60, so b gets 60 today and 30 tomorrow.
    expect(byId(result, 'b').slots.map((s) => [s.localDate, s.minutes])).toEqual([
      ['2026-12-01', 60],
      ['2026-12-02', 30],
    ]);
    expect(result.dailyLoad[0]).toMatchObject({ existingPlannedMinutes: 120, newlyPlannedMinutes: 120, usableMinutes: 120 });
  });

  it('warns when existing work already exceeds the daily limit and adds nothing that day', () => {
    const result = plan(
      input({
        dailyAvailableMinutes: 60,
        existingPlannedWork: [{ start: '2026-12-01T09:00:00Z', end: '2026-12-01T11:00:00Z' }],
        tasks: [task('a', { estimatedMinutes: 30 })],
      }),
    );
    expect(result.warnings.map((w) => w.code)).toEqual(['EXISTING_WORK_EXCEEDS_DAILY_LIMIT']);
    expect(byId(result, 'a').slots[0]!.localDate).toBe('2026-12-02');
  });

  it('skips non-working days', () => {
    // 2026-12-04 is a Friday. Working days Mon–Thu (1–4) only.
    const result = plan(
      input({
        now: '2026-12-04T08:00:00Z',
        workingDays: [1, 2, 3, 4],
        tasks: [task('a')],
      }),
    );
    expect(byId(result, 'a').slots[0]!.localDate).toBe('2026-12-07'); // Monday
  });
});

describe('scheduling engine – urgent task changes the proposed order', () => {
  const base = [
    task('report', { priority: 'MEDIUM', estimatedMinutes: 60, deadline: '2026-12-02T12:00:00Z' }),
    task('slides', { priority: 'MEDIUM', estimatedMinutes: 60, deadline: '2026-12-03T12:00:00Z' }),
  ];

  it('an urgent task with an earlier deadline moves to the front and shifts the others', () => {
    const before = plan(input({ tasks: base }));
    expect(before.orderedTaskIds).toEqual(['report', 'slides']);
    expect(byId(before, 'report').proposedStart).toBe('2026-12-01T09:00:00.000Z');

    const after = plan(
      input({
        tasks: [...base, task('hotfix', { priority: 'URGENT', estimatedMinutes: 90, deadline: '2026-12-01T12:00:00Z' })],
      }),
    );
    expect(after.orderedTaskIds).toEqual(['hotfix', 'report', 'slides']);
    expect(byId(after, 'hotfix').proposedEnd).toBe('2026-12-01T10:30:00.000Z');
    expect(byId(after, 'report').proposedStart).toBe('2026-12-01T10:30:00.000Z');
    expect(after.scheduledTasks.every((t) => t.riskStatus === 'ON_TRACK')).toBe(true);
  });

  it('defers a lower-priority task so an urgent task can still meet its deadline', () => {
    // EDF alone would run "chore" first (earlier deadline) and make "urgent" late.
    // Only 120 min exist before 11:00; both cannot fit.
    const result = plan(
      input({
        dailyAvailableMinutes: 120,
        tasks: [
          task('chore', { priority: 'LOW', estimatedMinutes: 60, deadline: '2026-12-01T10:30:00Z' }),
          task('urgent', { priority: 'URGENT', estimatedMinutes: 90, deadline: '2026-12-01T11:00:00Z' }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['urgent', 'chore']);
    expect(byId(result, 'urgent')).toMatchObject({
      proposedStart: '2026-12-01T09:00:00.000Z',
      proposedEnd: '2026-12-01T10:30:00.000Z',
    });
    const chore = byId(result, 'chore');
    expect(chore.riskStatus).toBe('LATE');
    expect(codes(chore.reasons)).toEqual(['DEFERRED_FOR_HIGHER_PRIORITY_TASK', 'SPLIT_ACROSS_WORKING_DAYS']);
    expect(chore.reasons[0]!.message).toContain('"urgent"');
    expect(result.deadlineConflicts).toEqual(['chore']);
  });

  it('reinstates deferrals that turn out to be unnecessary', () => {
    // 120 min before 11:00. Deferring "low" alone does not rescue "urgent"; deferring "med" does,
    // so "low" is put back and only "med" is deferred.
    const result = plan(
      input({
        dailyAvailableMinutes: 120,
        tasks: [
          task('low', { priority: 'LOW', estimatedMinutes: 10, deadline: '2026-12-01T09:30:00Z' }),
          task('med', { priority: 'MEDIUM', estimatedMinutes: 60, deadline: '2026-12-01T10:15:00Z' }),
          task('urgent', { priority: 'URGENT', estimatedMinutes: 60, deadline: '2026-12-01T10:30:00Z' }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['low', 'urgent', 'med']);
    expect(byId(result, 'low').riskStatus).toBe('AT_RISK'); // on time, 20 min slack < 60 min buffer
    expect(byId(result, 'urgent').riskStatus).not.toBe('LATE');
    expect(byId(result, 'med').riskStatus).toBe('LATE');
    expect(codes(byId(result, 'med').reasons)[0]).toBe('DEFERRED_FOR_HIGHER_PRIORITY_TASK');
    expect(result.deadlineConflicts).toEqual(['med']);
  });

  it('never defers equal- or higher-priority work to rescue a task', () => {
    const result = plan(
      input({
        dailyAvailableMinutes: 120,
        tasks: [
          task('first', { priority: 'HIGH', estimatedMinutes: 90, deadline: '2026-12-01T10:30:00Z' }),
          task('second', { priority: 'HIGH', estimatedMinutes: 60, deadline: '2026-12-01T11:00:00Z' }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['first', 'second']);
    expect(byId(result, 'second').riskStatus).toBe('LATE');
  });
});

describe('scheduling engine – insufficient available time', () => {
  it('reports tasks that cannot fit inside the planning horizon as unschedulable', () => {
    const i = input({
      dailyAvailableMinutes: 60,
      horizonDays: 2,
      tasks: [
        task('a', { estimatedMinutes: 90, deadline: '2026-12-02T10:00:00Z' }),
        task('b', { estimatedMinutes: 60, deadline: '2026-12-02T12:00:00Z' }),
        task('c', { estimatedMinutes: 30 }),
      ],
    });
    const result = plan(i);

    expect(result.summary).toMatchObject({
      totalRequiredMinutes: 180,
      availableWorkingMinutes: 120,
      capacityShortfallMinutes: 60,
    });
    expect(result.scheduledTasks.reduce((n, t) => n + t.estimatedMinutes, 0)).toBeLessThanOrEqual(120);
    const unschedulableIds = result.unschedulableTasks.map((t) => t.taskId);
    expect(unschedulableIds.length).toBeGreaterThan(0);
    for (const u of result.unschedulableTasks) {
      expect(codes(u.reasons)).toContain('EXCEEDS_PLANNING_HORIZON');
    }
    // Every unschedulable task with a deadline is a declared conflict.
    for (const u of result.unschedulableTasks.filter((t) => t.deadline)) {
      expect(result.deadlineConflicts).toContain(u.taskId);
    }
  });

  it('explains when a task is impossible even with no other work', () => {
    const result = plan(
      input({
        dailyAvailableMinutes: 60,
        tasks: [task('huge', { estimatedMinutes: 200, deadline: '2026-12-02T12:00:00Z' })],
      }),
    );
    const huge = byId(result, 'huge');
    expect(huge.riskStatus).toBe('LATE');
    expect(codes(huge.reasons)).toEqual(['INSUFFICIENT_TIME_BEFORE_DEADLINE', 'SPLIT_ACROSS_WORKING_DAYS']);
    expect(huge.reasons[0]!.message).toContain('only 120 working min');
  });

  it('flags tasks whose deadline already passed without changing the deadline', () => {
    const result = plan(
      input({
        tasks: [
          task('overdue', { priority: 'URGENT', deadline: '2026-11-30T17:00:00Z' }),
          task('ok', { deadline: '2026-12-01T12:00:00Z' }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['ok', 'overdue']);
    const overdue = byId(result, 'overdue');
    expect(overdue.riskStatus).toBe('LATE');
    expect(overdue.deadline).toBe('2026-11-30T17:00:00.000Z');
    expect(codes(overdue.reasons)).toEqual(['DEADLINE_ALREADY_PASSED']);
  });

  it('handles an empty task list', () => {
    const result = plan(input({ tasks: [] }));
    expect(result.orderedTaskIds).toEqual([]);
    expect(result.summary.totalRequiredMinutes).toBe(0);
  });
});

describe('scheduling engine – completed tasks excluded', () => {
  it('never schedules DONE or CANCELLED tasks and does not count their minutes', () => {
    const i = input({
      tasks: [
        task('done', { status: 'DONE', estimatedMinutes: 500, deadline: '2026-12-01T10:00:00Z' }),
        task('cancelled', { status: 'CANCELLED', estimatedMinutes: 500 }),
        task('todo', { status: 'TODO', estimatedMinutes: 30 }),
        task('doing', { status: 'IN_PROGRESS', estimatedMinutes: 20 }),
      ],
    });
    const result = plan(i);
    expect(result.orderedTaskIds.sort()).toEqual(['doing', 'todo']);
    expect(result.excludedTasks.map((e) => [e.taskId, e.reasons[0]!.code])).toEqual([
      ['cancelled', 'TASK_CANCELLED'],
      ['done', 'TASK_COMPLETED'],
    ]);
    expect(result.summary).toMatchObject({ totalTasksReceived: 4, tasksConsidered: 2, excludedCount: 2, totalRequiredMinutes: 50 });
    expect(result.deadlineConflicts).toEqual([]);
  });
});

describe('scheduling engine – equal deadlines and determinism', () => {
  const deadline = '2026-12-01T17:00:00Z';

  it('breaks equal deadlines by priority, then by task id', () => {
    const result = plan(
      input({
        tasks: [
          task('m-2', { priority: 'MEDIUM', deadline }),
          task('low', { priority: 'LOW', deadline }),
          task('m-1', { priority: 'MEDIUM', deadline }),
          task('urgent', { priority: 'URGENT', deadline }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['urgent', 'm-1', 'm-2', 'low']);
    expect(codes(byId(result, 'urgent').reasons)).toContain('PRIORITY_TIE_BREAK');
    expect(codes(byId(result, 'm-1').reasons)).toContain('TASK_ID_TIE_BREAK');
  });

  it('produces identical output regardless of input order', () => {
    const tasks = [
      task('e', { priority: 'HIGH', estimatedMinutes: 45, deadline }),
      task('a', { priority: 'HIGH', estimatedMinutes: 30, deadline }),
      task('c', { priority: 'LOW', estimatedMinutes: 120, deadline: '2026-12-02T10:00:00Z' }),
      task('b', { estimatedMinutes: 15 }),
      task('d', { priority: 'URGENT', estimatedMinutes: 200, deadline: '2026-12-01T12:00:00Z' }),
    ];
    const first = generateSchedule(input({ tasks }));
    const reversed = generateSchedule(input({ tasks: [...tasks].reverse() }));
    const rotated = generateSchedule(input({ tasks: [...tasks.slice(2), ...tasks.slice(0, 2)] }));
    expect(reversed).toEqual(first);
    expect(rotated).toEqual(first);
    expect(generateSchedule(input({ tasks }))).toEqual(first);
  });
});

describe('scheduling engine – invalid input', () => {
  const expectInvalid = (raw: unknown, path: string) => {
    try {
      generateSchedule(raw as PlannerInput);
    } catch (err) {
      expect(err).toBeInstanceOf(PlannerValidationError);
      const e = err as PlannerValidationError;
      expect(e.statusCode).toBe(400);
      expect(e.code).toBe('VALIDATION_ERROR');
      expect((e.details as { path: string }[]).map((d) => d.path)).toContain(path);
      return;
    }
    throw new Error('expected PlannerValidationError');
  };

  it('rejects non-object input', () => expectInvalid(null, '(root)'));
  it('rejects timestamps without a time zone offset', () => expectInvalid(input({ now: '2026-12-01T08:00:00' }), 'now'));
  it('rejects unknown time zones', () => expectInvalid(input({ timeZone: 'Mars/Olympus_Mons' }), 'timeZone'));
  it('rejects non-positive daily minutes', () => expectInvalid(input({ dailyAvailableMinutes: 0 }), 'dailyAvailableMinutes'));
  it('rejects a working window that runs past midnight', () =>
    expectInvalid(input({ workdayStartTime: '22:00', dailyAvailableMinutes: 180 }), 'dailyAvailableMinutes'));
  it('rejects malformed workday start times', () => expectInvalid(input({ workdayStartTime: '9am' }), 'workdayStartTime'));
  it('rejects non-integer or negative estimates', () => {
    expectInvalid(input({ tasks: [task('a', { estimatedMinutes: -5 })] }), 'tasks.0.estimatedMinutes');
    expectInvalid(input({ tasks: [task('a', { estimatedMinutes: 1.5 })] }), 'tasks.0.estimatedMinutes');
  });
  it('rejects unknown priorities and statuses', () => {
    expectInvalid(input({ tasks: [task('a', { priority: 'CRITICAL' as never })] }), 'tasks.0.priority');
    expectInvalid(input({ tasks: [task('a', { status: 'BLOCKED' as never })] }), 'tasks.0.status');
  });
  it('rejects duplicate task ids', () => expectInvalid(input({ tasks: [task('a'), task('a')] }), 'tasks.1.id'));
  it('rejects existing work that ends before it starts', () =>
    expectInvalid(
      input({ existingPlannedWork: [{ start: '2026-12-01T10:00:00Z', end: '2026-12-01T09:00:00Z' }] }),
      'existingPlannedWork.0.end',
    ));
  it('rejects a missing tasks array', () => {
    const { tasks: _omit, ...rest } = input();
    expectInvalid(rest, 'tasks');
  });
});

describe('scheduling engine – time zones', () => {
  it('computes working windows in the user time zone regardless of host TZ', () => {
    // Riyadh is UTC+3: 09:00 local = 06:00Z. Host TZ is pinned to UTC+14 in vitest.config.ts.
    const result = plan(
      input({
        now: '2026-12-01T05:00:00Z',
        timeZone: 'Asia/Riyadh',
        dailyAvailableMinutes: 120,
        tasks: [task('a', { estimatedMinutes: 150, deadline: '2026-12-02T12:00:00+03:00' })],
      }),
    );
    const a = byId(result, 'a');
    expect(a.slots.map((s) => [s.localDate, s.start, s.end])).toEqual([
      ['2026-12-01', '2026-12-01T06:00:00.000Z', '2026-12-01T08:00:00.000Z'],
      ['2026-12-02', '2026-12-02T06:00:00.000Z', '2026-12-02T06:30:00.000Z'],
    ]);
    expect(a.deadline).toBe('2026-12-02T09:00:00.000Z');
    expect(result.timeZone).toBe('Asia/Riyadh');
  });

  it('uses the local date of the user, not UTC, to decide "today"', () => {
    // 22:30Z on Dec 1 is already Dec 2 in Tokyo (UTC+9) at 07:30.
    const result = plan(
      input({ now: '2026-12-01T22:30:00Z', timeZone: 'Asia/Tokyo', tasks: [task('a')] }),
    );
    expect(byId(result, 'a').slots[0]).toMatchObject({ localDate: '2026-12-02', start: '2026-12-02T00:00:00.000Z' });
  });

  it('keeps 09:00 local across a DST change (America/New_York, 2026-11-01)', () => {
    const result = plan(
      input({
        now: '2026-10-31T12:00:00Z',
        timeZone: 'America/New_York',
        dailyAvailableMinutes: 60,
        tasks: [task('a', { estimatedMinutes: 120 })],
      }),
    );
    expect(byId(result, 'a').slots.map((s) => [s.localDate, s.start])).toEqual([
      ['2026-10-31', '2026-10-31T13:00:00.000Z'], // EDT (UTC-4)
      ['2026-11-01', '2026-11-01T14:00:00.000Z'], // EST (UTC-5)
    ]);
  });

  it('accepts inputs with mixed offsets and normalises output to UTC', () => {
    const result = plan(
      input({
        tasks: [
          task('a', { deadline: '2026-12-01T15:00:00+02:00' }), // 13:00Z
          task('b', { deadline: '2026-12-01T12:00:00Z' }),
        ],
      }),
    );
    expect(result.orderedTaskIds).toEqual(['b', 'a']);
    expect(byId(result, 'a').deadline).toBe('2026-12-01T13:00:00.000Z');
  });
});

describe('scheduling engine – no overlapping time slots', () => {
  /** Small deterministic PRNG so the "random" scenarios are reproducible. */
  function lcg(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }

  const priorities = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
  const statuses = ['TODO', 'TODO', 'TODO', 'IN_PROGRESS', 'DONE'] as const;

  for (const seed of [1, 7, 42, 2026, 99_999]) {
    it(`holds every invariant for generated scenario seed=${seed}`, () => {
      const rand = lcg(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
      const now = Date.parse('2026-12-01T07:13:27Z');
      const tasks = Array.from({ length: 40 }, (_, n) => ({
        id: `task-${String(n).padStart(2, '0')}`,
        status: pick(statuses),
        priority: pick(priorities),
        estimatedMinutes: 5 + Math.floor(rand() * 300),
        deadline: rand() < 0.8 ? new Date(now + Math.floor(rand() * 10 * 24 * 60) * 60_000 - 86_400_000).toISOString() : null,
      }));
      const existingPlannedWork = Array.from({ length: 12 }, () => {
        const start = now + Math.floor(rand() * 8 * 24 * 60) * 60_000 + 17_000;
        return { start: new Date(start).toISOString(), end: new Date(start + (15 + Math.floor(rand() * 120)) * 60_000).toISOString() };
      });
      const i = input({
        now: new Date(now).toISOString(),
        timeZone: pick(['UTC', 'Asia/Riyadh', 'America/Los_Angeles', 'Asia/Kolkata']),
        dailyAvailableMinutes: 120 + Math.floor(rand() * 360),
        workdayStartTime: pick(['07:30', '09:00', '13:15']),
        horizonDays: 10,
        tasks,
        existingPlannedWork,
      });
      const result = plan(i);
      expect(result.scheduledTasks.length + result.unschedulableTasks.length + result.excludedTasks.length).toBe(40);
    });
  }
});
