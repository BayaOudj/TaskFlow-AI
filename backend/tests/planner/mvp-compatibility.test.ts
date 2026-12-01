/**
 * BE-004 final corrections: compatibility with the approved TaskFlow MVP
 * data model (User / Task) and enums. Mirrors what a Prisma-based adapter
 * would pass to the engine, without depending on Prisma itself.
 */
import { describe, expect, it } from 'vitest';
import { PlannerValidationError, generateSchedule, type PlannerInput } from '../../src/modules/planner/index.js';
import { expectValidPlan } from './helpers.js';

/** Approved application enums (from the shared contract, not the planner). */
const APPROVED_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE'] as const;
const APPROVED_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
type AppTaskStatus = (typeof APPROVED_STATUSES)[number];
type AppTaskPriority = (typeof APPROVED_PRIORITIES)[number];

/** Shape of an approved MVP Task row as Prisma would return it. */
interface MvpTaskRow {
  id: string;
  userId: string;
  parentTaskId: string | null;
  title: string;
  description: string | null;
  deadline: Date | null;
  estimatedMinutes: number;
  priority: AppTaskPriority;
  status: AppTaskStatus;
}

// Compile-time check: approved enum values and MVP rows are assignable to the planner input
// without the planner-internal values (URGENT / CANCELLED) ever being required.
type PlannerTaskInput = PlannerInput['tasks'][number];
const _statusCompatible: AppTaskStatus extends PlannerTaskInput['status'] ? true : never = true;
const _priorityCompatible: AppTaskPriority extends PlannerTaskInput['priority'] ? true : never = true;
const _rowCompatible = (row: MvpTaskRow): PlannerTaskInput => row;
void _statusCompatible;
void _priorityCompatible;
void _rowCompatible;

const NOW = new Date('2026-12-01T08:00:00Z');

function row(id: string, overrides: Partial<MvpTaskRow> = {}): MvpTaskRow {
  return {
    id,
    userId: 'user-1',
    parentTaskId: null,
    title: `Task ${id}`,
    description: null,
    deadline: null,
    estimatedMinutes: 60,
    priority: 'MEDIUM',
    status: 'TODO',
    ...overrides,
  };
}

/** Only fields available in the approved MVP (User.dailyAvailableMinutes) + request context. */
function mvpInput(tasks: MvpTaskRow[], dailyAvailableMinutes = 240): PlannerInput {
  return { now: NOW, timeZone: 'UTC', dailyAvailableMinutes, tasks };
}

function plan(input: PlannerInput) {
  const result = generateSchedule(input);
  expectValidPlan(result, input);
  return result;
}

describe('MVP compatibility – approved enums', () => {
  it('accepts every approved status × priority combination', () => {
    const tasks = APPROVED_STATUSES.flatMap((status) =>
      APPROVED_PRIORITIES.map((priority) => row(`${status}-${priority}`, { status, priority, estimatedMinutes: 10 })),
    );
    const result = plan(mvpInput(tasks));
    expect(result.summary.totalTasksReceived).toBe(9);
    expect(result.excludedTasks.map((e) => e.taskId).sort()).toEqual(['DONE-HIGH', 'DONE-LOW', 'DONE-MEDIUM']);
    expect(result.scheduledTasks).toHaveLength(6);
  });

  it('keeps HIGH ahead of MEDIUM and LOW on equal deadlines without needing URGENT', () => {
    const deadline = new Date('2026-12-01T17:00:00Z');
    const result = plan(
      mvpInput([
        row('low', { priority: 'LOW', deadline }),
        row('high', { priority: 'HIGH', deadline }),
        row('medium', { priority: 'MEDIUM', deadline }),
      ]),
    );
    expect(result.orderedTaskIds).toEqual(['high', 'medium', 'low']);
  });
});

describe('MVP compatibility – Prisma-shaped data', () => {
  it('accepts Date objects for deadline and now, and ignores extra columns (userId, description)', () => {
    const result = plan(
      mvpInput([row('t1', { description: 'notes', deadline: new Date('2026-12-02T12:00:00Z'), priority: 'HIGH' })]),
    );
    const t1 = result.scheduledTasks[0]!;
    expect(t1.taskId).toBe('t1');
    expect(t1.deadline).toBe('2026-12-02T12:00:00.000Z'); // unchanged, normalised to UTC ISO
    expect(t1).not.toHaveProperty('userId');
    expect(t1).not.toHaveProperty('description');
  });

  it('rejects an invalid Date instead of guessing', () => {
    expect(() => generateSchedule(mvpInput([row('bad', { deadline: new Date('not a date') })]))).toThrow(
      PlannerValidationError,
    );
  });

  it('still rejects naive timestamp strings without an offset', () => {
    expect(() =>
      generateSchedule({ ...mvpInput([]), now: '2026-12-01T08:00:00' } as PlannerInput),
    ).toThrow(PlannerValidationError);
  });

  it('works with only User.dailyAvailableMinutes; other settings use documented defaults', () => {
    const result = plan(mvpInput([row('a', { estimatedMinutes: 300 })], 120));
    expect(result.horizon.days).toBe(30); // default horizonDays
    // default workdayStartTime 09:00, default workingDays = every day, split across days by the daily limit
    expect(result.scheduledTasks[0]!.slots.map((s) => [s.localDate, s.start, s.minutes])).toEqual([
      ['2026-12-01', '2026-12-01T09:00:00.000Z', 120],
      ['2026-12-02', '2026-12-02T09:00:00.000Z', 120],
      ['2026-12-03', '2026-12-03T09:00:00.000Z', 60],
    ]);
  });
});

describe('MVP compatibility – parent tasks and subtasks', () => {
  it('does not count a parent task’s estimate on top of its subtasks', () => {
    const deadline = new Date('2026-12-03T12:00:00Z');
    const result = plan(
      mvpInput([
        row('parent', { estimatedMinutes: 120, deadline, priority: 'HIGH' }),
        row('sub-1', { parentTaskId: 'parent', estimatedMinutes: 60, deadline, priority: 'HIGH' }),
        row('sub-2', { parentTaskId: 'parent', estimatedMinutes: 60, deadline, priority: 'HIGH' }),
      ]),
    );
    expect(result.orderedTaskIds).toEqual(['sub-1', 'sub-2']);
    expect(result.summary.totalRequiredMinutes).toBe(120);
    expect(result.excludedTasks).toEqual([
      expect.objectContaining({ taskId: 'parent', status: 'TODO', reasons: [expect.objectContaining({ code: 'PARENT_TASK_HAS_SUBTASKS' })] }),
    ]);
  });

  it('does not schedule a parent whose subtasks are all completed', () => {
    const result = plan(
      mvpInput([
        row('parent', { estimatedMinutes: 120 }),
        row('sub-1', { parentTaskId: 'parent', status: 'DONE' }),
      ]),
    );
    expect(result.scheduledTasks).toEqual([]);
    expect(result.summary.totalRequiredMinutes).toBe(0);
  });

  it('schedules a task without subtasks, and a subtask whose parent was not supplied, normally', () => {
    const result = plan(mvpInput([row('solo'), row('orphan-sub', { parentTaskId: 'not-in-input' })]));
    expect(result.orderedTaskIds.sort()).toEqual(['orphan-sub', 'solo']);
    expect(result.summary.totalRequiredMinutes).toBe(120);
  });

  it('never changes subtask deadlines, even when a subtask is due after its parent', () => {
    const result = plan(
      mvpInput([
        row('parent', { deadline: new Date('2026-12-02T12:00:00Z') }),
        row('sub', { parentTaskId: 'parent', deadline: new Date('2026-12-05T12:00:00Z') }),
      ]),
    );
    expect(result.scheduledTasks[0]!.deadline).toBe('2026-12-05T12:00:00.000Z');
  });
});

describe('MVP compatibility – IN_PROGRESS tasks', () => {
  it('schedules IN_PROGRESS tasks using estimatedMinutes as given (no remaining-time data is invented)', () => {
    const result = plan(mvpInput([row('doing', { status: 'IN_PROGRESS', estimatedMinutes: 90 })]));
    expect(result.scheduledTasks[0]).toMatchObject({ taskId: 'doing', estimatedMinutes: 90 });
    expect(result.scheduledTasks[0]!.slots.reduce((n, s) => n + s.minutes, 0)).toBe(90);
  });
});
