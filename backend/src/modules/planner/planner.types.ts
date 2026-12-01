/**
 * Public contract of the TaskFlow scheduling engine (BE-004).
 *
 * Input types are derived from the Zod schema in `planner.schema.ts` so the
 * runtime validation and the compile-time types can never drift apart.
 */
import type { z } from 'zod';
import type {
  existingPlannedWorkSchema,
  plannerInputSchema,
  plannerTaskSchema,
} from './planner.schema.js';

export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/** Higher number = more important. Used for tie-breaking and deferral decisions. */
export const PRIORITY_WEIGHT: Readonly<Record<TaskPriority, number>> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  URGENT: 4,
};

export const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Statuses that are never scheduled. */
export const CLOSED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['DONE', 'CANCELLED']);

/** Raw input as accepted by `generateSchedule` (before defaults are applied). */
export type PlannerInput = z.input<typeof plannerInputSchema>;
/** Input after validation and defaults. */
export type NormalizedPlannerInput = z.output<typeof plannerInputSchema>;
export type PlannerTask = z.output<typeof plannerTaskSchema>;
export type ExistingPlannedWork = z.output<typeof existingPlannedWorkSchema>;

export type DeadlineRiskStatus =
  /** Finishes before the deadline with at least `atRiskBufferMinutes` of slack. */
  | 'ON_TRACK'
  /** Finishes before the deadline, but with less slack than `atRiskBufferMinutes`. */
  | 'AT_RISK'
  /** Scheduled, but the proposed end time is after the deadline. */
  | 'LATE'
  /** Task has no deadline. */
  | 'NO_DEADLINE';

export const REASON_CODES = [
  'ORDERED_BY_EARLIEST_DEADLINE',
  'PRIORITY_TIE_BREAK',
  'TASK_ID_TIE_BREAK',
  'NO_DEADLINE_SCHEDULED_AFTER_DEADLINE_WORK',
  'SPLIT_ACROSS_WORKING_DAYS',
  'LOW_DEADLINE_SLACK',
  'DEADLINE_ALREADY_PASSED',
  'INSUFFICIENT_TIME_BEFORE_DEADLINE',
  'COMPETING_WORK_BEFORE_DEADLINE',
  'DEFERRED_FOR_HIGHER_PRIORITY_TASK',
  'EXCEEDS_PLANNING_HORIZON',
  'TASK_COMPLETED',
  'TASK_CANCELLED',
  'PARENT_TASK_HAS_SUBTASKS',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface PlanReason {
  code: ReasonCode;
  /** Human-readable explanation; safe to show to end users. */
  message: string;
}

export interface TimeSlot {
  /** ISO-8601 UTC timestamp (always ends in `Z`). */
  start: string;
  /** ISO-8601 UTC timestamp (always ends in `Z`). Exclusive. */
  end: string;
  /** Local calendar date (YYYY-MM-DD) in the planner's time zone. */
  localDate: string;
  minutes: number;
}

export interface ScheduledTask {
  taskId: string;
  parentTaskId: string | null;
  title: string | null;
  /** 1-based position in the proposed execution order. */
  order: number;
  priority: TaskPriority;
  estimatedMinutes: number;
  /** Echoed exactly from the input (normalised to UTC). The engine never changes deadlines. */
  deadline: string | null;
  proposedStart: string;
  proposedEnd: string;
  /** One slot per contiguous block of work. More than one when the task is split. */
  slots: TimeSlot[];
  riskStatus: DeadlineRiskStatus;
  /** Wall-clock minutes between proposed end and deadline (negative = late). Null without a deadline. */
  slackMinutes: number | null;
  reasons: PlanReason[];
}

export interface UnschedulableTask {
  taskId: string;
  parentTaskId: string | null;
  title: string | null;
  priority: TaskPriority;
  estimatedMinutes: number;
  deadline: string | null;
  reasons: PlanReason[];
}

export interface ExcludedTask {
  taskId: string;
  status: TaskStatus;
  reasons: PlanReason[];
}

export interface DailyLoad {
  localDate: string;
  /** Working window for the day (UTC). */
  windowStart: string;
  windowEnd: string;
  dailyAvailableMinutes: number;
  /** Minutes of supplied existing planned work that fall on this local day. */
  existingPlannedMinutes: number;
  /** Minutes the engine assigned to tasks on this day. */
  newlyPlannedMinutes: number;
  /** Minutes that were still usable after existing work (before this plan). */
  usableMinutes: number;
}

export interface PlanSummary {
  totalTasksReceived: number;
  tasksConsidered: number;
  scheduledCount: number;
  unschedulableCount: number;
  excludedCount: number;
  onTrackCount: number;
  atRiskCount: number;
  lateCount: number;
  /** Sum of estimated minutes of all incomplete tasks. */
  totalRequiredMinutes: number;
  /** Working minutes usable for new work across the planning horizon (after existing planned work). */
  availableWorkingMinutes: number;
  scheduledMinutes: number;
  unscheduledMinutes: number;
  /** max(0, required - available). */
  capacityShortfallMinutes: number;
}

export interface PlanWarning {
  code: 'EXISTING_WORK_EXCEEDS_DAILY_LIMIT' | 'NOW_ROUNDED_TO_MINUTE';
  message: string;
}

export interface PlannerResult {
  algorithm: {
    name: 'EDF_PRIORITY_DEFERRAL';
    version: '1.0.0';
    globallyOptimal: false;
    description: string;
  };
  generatedAt: string;
  timeZone: string;
  horizon: { start: string; end: string; days: number };
  /** Task IDs in proposed execution order (same order as `scheduledTasks`). */
  orderedTaskIds: string[];
  scheduledTasks: ScheduledTask[];
  unschedulableTasks: UnschedulableTask[];
  excludedTasks: ExcludedTask[];
  /** Tasks that will miss (or already missed) their deadline: LATE + unschedulable with a deadline. */
  deadlineConflicts: string[];
  dailyLoad: DailyLoad[];
  summary: PlanSummary;
  warnings: PlanWarning[];
}
