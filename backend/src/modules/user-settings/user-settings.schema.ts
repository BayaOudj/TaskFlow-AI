import { z } from 'zod';

// BE-006 preserves the existing update minimum of 1 pending team approval.
export const availabilitySchema = z.object({
  dailyAvailableMinutes: z.number().int().min(1).max(1440),
}).strict();
