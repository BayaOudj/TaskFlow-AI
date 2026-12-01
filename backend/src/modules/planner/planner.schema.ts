import { z } from 'zod';
import { TASK_PRIORITIES, TASK_STATUSES } from './planner.types.js';
import { isValidTimeZone } from './time-zone.js';

export const MAX_TASKS = 500;
export const MAX_EXISTING_BLOCKS = 2_000;
export const MAX_HORIZON_DAYS = 366;
const MINUTES_PER_DAY = 24 * 60;

/**
 * Timestamps must carry an explicit offset (`Z` or `+03:00`). Naive local
 * timestamps such as `2026-12-01T09:00:00` are rejected because their
 * meaning depends on the server's time zone.
 *
 * JavaScript `Date` objects are also accepted, because Prisma returns
 * `DateTime` columns as `Date`. A `Date` is an absolute instant, so no time
 * zone ambiguity exists. Invalid dates are rejected.
 */
const INSTANT_MESSAGE =
  'Must be a valid Date or an ISO-8601 timestamp with a time zone offset (e.g. 2026-12-01T09:00:00Z)';
const instantSchema = z
  .union([z.date(), z.iso.datetime({ offset: true })], { error: INSTANT_MESSAGE })
  .transform((value) => (typeof value === 'string' ? Date.parse(value) : value.getTime()));

const hhmmSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a 24-hour HH:mm time, e.g. 09:00');

export const plannerTaskSchema = z.object({
  id: z.string().trim().min(1).max(128),
  parentTaskId: z.string().trim().min(1).max(128).nullish().transform((v) => v ?? null),
  title: z.string().max(500).nullish().transform((v) => v ?? null),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(TASK_PRIORITIES),
  /** Remaining work in whole minutes. For IN_PROGRESS tasks pass the remaining estimate. */
  estimatedMinutes: z.number().int().positive().max(100_000),
  deadline: instantSchema.nullish().transform((v) => v ?? null),
});

export const existingPlannedWorkSchema = z
  .object({
    start: instantSchema,
    end: instantSchema,
    taskId: z.string().max(128).nullish().transform((v) => v ?? null),
    label: z.string().max(200).nullish().transform((v) => v ?? null),
  })
  .refine((block) => block.end > block.start, {
    message: 'end must be after start',
    path: ['end'],
  });

export const plannerInputSchema = z
  .object({
    /** The engine's notion of "now". Always injected for determinism; never read from the clock. */
    now: instantSchema,
    /** IANA time zone of the user, e.g. "Asia/Riyadh". Working days are computed in this zone. */
    timeZone: z.string().refine(isValidTimeZone, 'Must be a valid IANA time zone, e.g. Asia/Riyadh'),
    dailyAvailableMinutes: z.number().int().positive().max(MINUTES_PER_DAY),
    /** Local time when the working window starts each working day. */
    workdayStartTime: hhmmSchema.default('09:00'),
    /** Days of week (0 = Sunday … 6 = Saturday, in the user's time zone) that are working days. */
    workingDays: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .default([0, 1, 2, 3, 4, 5, 6])
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    /** How many calendar days (starting today) the engine may place work in. */
    horizonDays: z.number().int().positive().max(MAX_HORIZON_DAYS).default(30),
    /** On-time tasks finishing closer than this to their deadline are marked AT_RISK. */
    atRiskBufferMinutes: z.number().int().min(0).max(10_080).default(60),
    tasks: z.array(plannerTaskSchema).max(MAX_TASKS),
    existingPlannedWork: z.array(existingPlannedWorkSchema).max(MAX_EXISTING_BLOCKS).default([]),
  })
  .superRefine((input, ctx) => {
    const [h, m] = input.workdayStartTime.split(':').map(Number) as [number, number];
    if (h * 60 + m + input.dailyAvailableMinutes > MINUTES_PER_DAY) {
      ctx.addIssue({
        code: 'custom',
        path: ['dailyAvailableMinutes'],
        message: 'workdayStartTime + dailyAvailableMinutes must not run past local midnight',
      });
    }
    const seen = new Set<string>();
    input.tasks.forEach((task, index) => {
      if (seen.has(task.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', index, 'id'],
          message: `Duplicate task id "${task.id}"`,
        });
      }
      seen.add(task.id);
    });
  });
