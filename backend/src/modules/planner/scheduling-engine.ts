/**
 * TaskFlow deterministic scheduling engine (BE-004).
 *
 * ALGORITHM: "EDF + priority tie-break + priority-aware deferral"
 * ----------------------------------------------------------------
 * This is a documented HEURISTIC. It is NOT globally optimal (scheduling with
 * deadlines, priorities and daily capacity limits is NP-hard in general).
 *
 *  1. Filter: DONE / CANCELLED tasks are excluded and reported.
 *  2. Calendar: build working windows per local day in the user's IANA time
 *     zone ([workdayStartTime, +dailyAvailableMinutes)), starting at `now`.
 *     Existing planned work is subtracted from the windows and counted
 *     against each day's budget, so the daily limit covers ALL work.
 *  3. Order: tasks with a deadline are sorted Earliest-Deadline-First.
 *     Ties: higher priority first, then task id (lexicographic) so equal
 *     inputs always produce identical output regardless of input order.
 *  4. Feasibility pass (a priority-aware variant of Moore–Hodgson):
 *     tasks are appended in EDF order. If the appended task would miss its
 *     deadline, the engine tries to make room by deferring strictly
 *     LOWER-priority tasks already accepted (lowest priority, then longest,
 *     first). Deferrals are only committed if they actually rescue the task,
 *     and unnecessary ones are reinstated. Otherwise the late task itself
 *     is deferred. Tasks whose deadline already passed are deferred directly.
 *     This keeps feasible earlier deadlines ahead of hopeless ones.
 *  5. Final order: accepted (on-time) tasks in EDF order, then deferred tasks
 *     in EDF order (they finish late but as early as possible), then tasks
 *     without a deadline (priority desc, id asc).
 *  6. Placement: tasks are placed back-to-back into the earliest free
 *     minutes. A task may be split across working days, never across
 *     another task. A task that does not fully fit inside the planning
 *     horizon is reported as unschedulable and consumes no time.
 *
 * Guarantees: deadlines are echoed unchanged; no two slots overlap each other
 * or existing planned work; no local day exceeds `dailyAvailableMinutes`;
 * only incomplete tasks are scheduled; output is deterministic for a given
 * input (the engine never reads the system clock or host time zone).
 */
import type { ZodError } from 'zod';
import { ValidationError } from '../../shared/errors.js';
import { plannerInputSchema } from './planner.schema.js';
import {
  PRIORITY_WEIGHT,
  type DailyLoad,
  type ExcludedTask,
  type NormalizedPlannerInput,
  type PlanReason,
  type PlanWarning,
  type PlannerInput,
  type PlannerResult,
  type PlannerTask,
  type ScheduledTask,
  type UnschedulableTask,
} from './planner.types.js';
import { MINUTE_MS, ceilToMinute, toIso } from './time-zone.js';
import {
  SequentialAllocator,
  buildWorkCalendar,
  totalUsableMinutes,
  usableMinutesBefore,
  type PlacedSlot,
  type WorkCalendar,
} from './work-calendar.js';

export class PlannerValidationError extends ValidationError {
  constructor(details: { path: string; message: string }[]) {
    super('Invalid scheduling input', details);
  }
}

type DeadlineTask = PlannerTask & { deadline: number };

const ALGORITHM_DESCRIPTION =
  'Earliest-deadline-first ordering with priority and task-id tie-breaking, plus a priority-aware ' +
  'deferral pass that moves tasks which cannot meet their deadline behind feasible work. ' +
  'Deterministic heuristic; not guaranteed to be globally optimal.';

const weight = (t: PlannerTask): number => PRIORITY_WEIGHT[t.priority];
const byId = (a: PlannerTask, b: PlannerTask): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** EDF order: deadline asc, priority desc, id asc. */
export function compareEdf(a: DeadlineTask, b: DeadlineTask): number {
  return a.deadline - b.deadline || weight(b) - weight(a) || byId(a, b);
}

/** Which accepted task to sacrifice first: lowest priority, then longest, then latest deadline, then id desc. */
function compareVictim(a: DeadlineTask, b: DeadlineTask): number {
  return (
    weight(a) - weight(b) ||
    b.estimatedMinutes - a.estimatedMinutes ||
    b.deadline - a.deadline ||
    byId(b, a)
  );
}

function insertInEdfOrder(list: DeadlineTask[], task: DeadlineTask): DeadlineTask[] {
  const idx = list.findIndex((t) => compareEdf(task, t) < 0);
  return idx === -1 ? [...list, task] : [...list.slice(0, idx), task, ...list.slice(idx)];
}

function allOnTime(calendar: WorkCalendar, ordered: DeadlineTask[]): boolean {
  const allocator = new SequentialAllocator(calendar);
  for (const task of ordered) {
    const slots = allocator.place(task.estimatedMinutes);
    if (!slots || slots[slots.length - 1]!.end > task.deadline) return false;
  }
  return true;
}

interface Deferral {
  reasons: PlanReason[];
}

/** Step 4: returns the tasks that stay in EDF order and the ones pushed behind. */
function selectFeasibleSet(
  calendar: WorkCalendar,
  sorted: DeadlineTask[],
  nowMs: number,
): { accepted: DeadlineTask[]; deferred: Map<string, Deferral> } {
  let accepted: DeadlineTask[] = [];
  const deferred = new Map<string, Deferral>();

  for (const task of sorted) {
    if (task.deadline <= nowMs) {
      deferred.set(task.id, {
        reasons: [
          {
            code: 'DEADLINE_ALREADY_PASSED',
            message: `Deadline ${toIso(task.deadline)} had already passed when the plan was generated; scheduled after work that can still meet its deadline. The deadline was not changed.`,
          },
        ],
      });
      continue;
    }

    const trial = [...accepted, task];
    if (allOnTime(calendar, trial)) {
      accepted = trial;
      continue;
    }

    // Try deferring strictly lower-priority tasks to rescue this one.
    const candidates = accepted.filter((t) => weight(t) < weight(task)).sort(compareVictim);
    let working = trial;
    let removed: DeadlineTask[] = [];
    let rescued = false;
    for (const victim of candidates) {
      working = working.filter((t) => t !== victim);
      removed.push(victim);
      if (allOnTime(calendar, working)) {
        rescued = true;
        break;
      }
    }

    if (rescued) {
      // Reinstate any deferral that turned out to be unnecessary (most important first).
      const stillRemoved: DeadlineTask[] = [];
      for (const victim of [...removed].reverse()) {
        const withVictim = insertInEdfOrder(working, victim);
        if (allOnTime(calendar, withVictim)) working = withVictim;
        else stillRemoved.push(victim);
      }
      removed = stillRemoved;
      accepted = working;
      for (const victim of removed) {
        deferred.set(victim.id, {
          reasons: [
            {
              code: 'DEFERRED_FOR_HIGHER_PRIORITY_TASK',
              message: `Moved behind ${task.priority}-priority task "${task.id}" so that task can meet its deadline; there is not enough working time before ${toIso(victim.deadline)} for both.`,
            },
          ],
        });
      }
      continue;
    }

    const availableBefore = usableMinutesBefore(calendar, task.deadline);
    deferred.set(task.id, {
      reasons: [
        availableBefore < task.estimatedMinutes
          ? {
              code: 'INSUFFICIENT_TIME_BEFORE_DEADLINE',
              message: `Needs ${task.estimatedMinutes} min but only ${availableBefore} working min exist before the deadline ${toIso(task.deadline)}, even if nothing else were scheduled.`,
            }
          : {
              code: 'COMPETING_WORK_BEFORE_DEADLINE',
              message: `Needs ${task.estimatedMinutes} min before ${toIso(task.deadline)}; ${availableBefore} working min exist, but they are needed by tasks with earlier deadlines or equal/higher priority.`,
            },
      ],
    });
  }

  return { accepted, deferred };
}

function tieBreakReasons(task: DeadlineTask, all: DeadlineTask[]): PlanReason[] {
  const reasons: PlanReason[] = [
    {
      code: 'ORDERED_BY_EARLIEST_DEADLINE',
      message: `Ordered by its deadline ${toIso(task.deadline)} (earliest deadline first).`,
    },
  ];
  const sameDeadline = all.filter((t) => t !== task && t.deadline === task.deadline);
  if (sameDeadline.some((t) => t.priority !== task.priority)) {
    reasons.push({
      code: 'PRIORITY_TIE_BREAK',
      message: `Shares its deadline with other tasks; ordered among them by priority (${task.priority}).`,
    });
  }
  if (sameDeadline.some((t) => t.priority === task.priority)) {
    reasons.push({
      code: 'TASK_ID_TIE_BREAK',
      message: 'Shares its deadline and priority with other tasks; ordered among them by task id for a stable result.',
    });
  }
  return reasons;
}

function issuesToDetails(error: ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.') || '(root)',
    message: issue.message,
  }));
}

/**
 * Validates `input` and produces a deterministic schedule.
 * @throws PlannerValidationError when the input does not satisfy the contract.
 */
export function generateSchedule(input: PlannerInput): PlannerResult {
  const parsed = plannerInputSchema.safeParse(input);
  if (!parsed.success) throw new PlannerValidationError(issuesToDetails(parsed.error));
  return buildPlan(parsed.data);
}

function buildPlan(input: NormalizedPlannerInput): PlannerResult {
  // Work is planned on whole minutes; `now` is rounded up so nothing is placed in the past.
  const nowMs = ceilToMinute(input.now);
  const warnings: PlanWarning[] = [];

  // 1. Filter.
  // A task that has subtasks in this input is a container: its work is
  // represented by its subtasks, so its own estimate is not scheduled
  // (otherwise the same work would be counted twice).
  const parentIds = new Set(
    input.tasks
      .filter((t) => t.parentTaskId !== null && t.parentTaskId !== t.id)
      .map((t) => t.parentTaskId as string),
  );
  const excludedTasks: ExcludedTask[] = [];
  const openTasks: PlannerTask[] = [];
  for (const task of input.tasks) {
    if (task.status !== 'DONE' && task.status !== 'CANCELLED' && parentIds.has(task.id)) {
      excludedTasks.push({
        taskId: task.id,
        status: task.status,
        reasons: [
          {
            code: 'PARENT_TASK_HAS_SUBTASKS',
            message:
              'Has subtasks in this plan; its work is scheduled through its subtasks so its estimated minutes are not counted twice. Its deadline was not changed.',
          },
        ],
      });
    } else if (task.status === 'DONE' || task.status === 'CANCELLED') {
      excludedTasks.push({
        taskId: task.id,
        status: task.status,
        reasons: [
          task.status === 'DONE'
            ? { code: 'TASK_COMPLETED', message: 'Task is already completed; completed tasks are never scheduled.' }
            : { code: 'TASK_CANCELLED', message: 'Task is cancelled; cancelled tasks are never scheduled.' },
        ],
      });
    } else {
      openTasks.push(task);
    }
  }
  excludedTasks.sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));

  // 2. Calendar.
  const calendar = buildWorkCalendar(input, nowMs);
  for (const day of calendar.days) {
    if (day.existingMinutes > input.dailyAvailableMinutes) {
      warnings.push({
        code: 'EXISTING_WORK_EXCEEDS_DAILY_LIMIT',
        message: `Existing planned work on ${day.localDate} (${day.existingMinutes} min) already exceeds the daily limit of ${input.dailyAvailableMinutes} min; no new work was added that day.`,
      });
    }
  }

  // 3. Order.
  const withDeadline = openTasks
    .filter((t): t is DeadlineTask => t.deadline !== null)
    .sort(compareEdf);
  const withoutDeadline = openTasks
    .filter((t) => t.deadline === null)
    .sort((a, b) => weight(b) - weight(a) || byId(a, b));

  // 4. Feasibility / deferral pass.
  const { accepted, deferred } = selectFeasibleSet(calendar, withDeadline, nowMs);
  const deferredTasks = withDeadline.filter((t) => deferred.has(t.id));
  const finalOrder: PlannerTask[] = [...accepted, ...deferredTasks, ...withoutDeadline];

  // 6. Placement.
  const allocator = new SequentialAllocator(calendar);
  const availableWorkingMinutes = totalUsableMinutes(calendar);
  const scheduledTasks: ScheduledTask[] = [];
  const unschedulableTasks: UnschedulableTask[] = [];
  const plannedByDay = new Map<string, number>();

  for (const task of finalOrder) {
    const remainingBefore = allocator.remainingMinutes;
    const slots = allocator.place(task.estimatedMinutes);
    const deferral = deferred.get(task.id);

    if (!slots) {
      unschedulableTasks.push({
        taskId: task.id,
        parentTaskId: task.parentTaskId,
        title: task.title,
        priority: task.priority,
        estimatedMinutes: task.estimatedMinutes,
        deadline: task.deadline === null ? null : toIso(task.deadline),
        reasons: [
          ...(deferral?.reasons ?? []),
          {
            code: 'EXCEEDS_PLANNING_HORIZON',
            message: `Needs ${task.estimatedMinutes} min but only ${remainingBefore} working min remained within the ${input.horizonDays}-day planning horizon.`,
          },
        ],
      });
      continue;
    }

    for (const slot of slots) {
      plannedByDay.set(slot.localDate, (plannedByDay.get(slot.localDate) ?? 0) + slot.minutes);
    }
    scheduledTasks.push(
      describeScheduledTask(task, slots, scheduledTasks.length + 1, deferral, withDeadline, input.atRiskBufferMinutes),
    );
  }

  const dailyLoad: DailyLoad[] = calendar.days.map((day) => ({
    localDate: day.localDate,
    windowStart: toIso(day.windowStart),
    windowEnd: toIso(day.windowEnd),
    dailyAvailableMinutes: input.dailyAvailableMinutes,
    existingPlannedMinutes: day.existingMinutes,
    newlyPlannedMinutes: plannedByDay.get(day.localDate) ?? 0,
    usableMinutes: day.usable,
  }));

  const totalRequiredMinutes = openTasks.reduce((sum, t) => sum + t.estimatedMinutes, 0);
  const scheduledMinutes = scheduledTasks.reduce((sum, t) => sum + t.estimatedMinutes, 0);
  const count = (status: ScheduledTask['riskStatus']): number =>
    scheduledTasks.filter((t) => t.riskStatus === status).length;

  const deadlineConflicts = [
    ...scheduledTasks.filter((t) => t.riskStatus === 'LATE').map((t) => t.taskId),
    ...unschedulableTasks.filter((t) => t.deadline !== null).map((t) => t.taskId),
  ];

  return {
    algorithm: {
      name: 'EDF_PRIORITY_DEFERRAL',
      version: '1.0.0',
      globallyOptimal: false,
      description: ALGORITHM_DESCRIPTION,
    },
    generatedAt: toIso(input.now),
    timeZone: input.timeZone,
    horizon: { start: toIso(calendar.horizonStart), end: toIso(calendar.horizonEnd), days: input.horizonDays },
    orderedTaskIds: scheduledTasks.map((t) => t.taskId),
    scheduledTasks,
    unschedulableTasks,
    excludedTasks,
    deadlineConflicts,
    dailyLoad,
    summary: {
      totalTasksReceived: input.tasks.length,
      tasksConsidered: openTasks.length,
      scheduledCount: scheduledTasks.length,
      unschedulableCount: unschedulableTasks.length,
      excludedCount: excludedTasks.length,
      onTrackCount: count('ON_TRACK'),
      atRiskCount: count('AT_RISK'),
      lateCount: count('LATE'),
      totalRequiredMinutes,
      availableWorkingMinutes,
      scheduledMinutes,
      unscheduledMinutes: totalRequiredMinutes - scheduledMinutes,
      capacityShortfallMinutes: Math.max(0, totalRequiredMinutes - availableWorkingMinutes),
    },
    warnings,
  };
}

function describeScheduledTask(
  task: PlannerTask,
  slots: PlacedSlot[],
  order: number,
  deferral: Deferral | undefined,
  deadlineTasks: DeadlineTask[],
  atRiskBufferMinutes: number,
): ScheduledTask {
  const first = slots[0]!;
  const last = slots[slots.length - 1]!;
  const reasons: PlanReason[] = [];
  let riskStatus: ScheduledTask['riskStatus'];
  let slackMinutes: number | null = null;

  if (task.deadline === null) {
    riskStatus = 'NO_DEADLINE';
    reasons.push({
      code: 'NO_DEADLINE_SCHEDULED_AFTER_DEADLINE_WORK',
      message: 'Has no deadline, so it is scheduled after all tasks that have one (higher priority first).',
    });
  } else {
    slackMinutes = Math.floor((task.deadline - last.end) / MINUTE_MS);
    if (slackMinutes < 0) {
      riskStatus = 'LATE';
      const lateness = ` Projected to finish ${-slackMinutes} min after its deadline; the deadline was not changed.`;
      const base: PlanReason[] = deferral?.reasons ?? [
        { code: 'COMPETING_WORK_BEFORE_DEADLINE', message: 'Not enough working time remains before its deadline.' },
      ];
      base.forEach((r, i) => reasons.push(i === base.length - 1 ? { ...r, message: r.message + lateness } : { ...r }));
    } else {
      riskStatus = slackMinutes < atRiskBufferMinutes ? 'AT_RISK' : 'ON_TRACK';
      reasons.push(...tieBreakReasons(task as DeadlineTask, deadlineTasks));
      if (riskStatus === 'AT_RISK') {
        reasons.push({
          code: 'LOW_DEADLINE_SLACK',
          message: `Finishes only ${slackMinutes} min before its deadline (buffer target: ${atRiskBufferMinutes} min).`,
        });
      }
    }
  }

  if (new Set(slots.map((s) => s.localDate)).size > 1) {
    reasons.push({
      code: 'SPLIT_ACROSS_WORKING_DAYS',
      message: `Split across ${new Set(slots.map((s) => s.localDate)).size} working days to respect the daily working-time limit.`,
    });
  }

  return {
    taskId: task.id,
    parentTaskId: task.parentTaskId,
    title: task.title,
    order,
    priority: task.priority,
    estimatedMinutes: task.estimatedMinutes,
    deadline: task.deadline === null ? null : toIso(task.deadline),
    proposedStart: toIso(first.start),
    proposedEnd: toIso(last.end),
    slots: slots.map((s) => ({
      start: toIso(s.start),
      end: toIso(s.end),
      localDate: s.localDate,
      minutes: s.minutes,
    })),
    riskStatus,
    slackMinutes,
    reasons,
  };
}
