import { z } from 'zod';

const BranchWorkingHourSchema = z
  .object({
    dayOfWeek: z.number().int().min(0).max(6),
    openTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    closeTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    isClosed: z.boolean(),
  })
  .superRefine((hours, context) => {
    if (!hours.isClosed && hours.openTime === hours.closeTime) {
      context.addIssue({
        code: 'custom',
        path: ['closeTime'],
        message: 'Opening and closing times must differ for an open day.',
      });
    }
  });

export const BranchScheduleSchema = z
  .object({
    workingHours: z.array(BranchWorkingHourSchema).length(7),
    slotIntervalMins: z.union([
      z.literal(15),
      z.literal(30),
      z.literal(45),
      z.literal(60),
      z.literal(90),
      z.literal(120),
    ]),
  })
  .superRefine((schedule, context) => {
    const days = new Set(schedule.workingHours.map((hours) => hours.dayOfWeek));
    if (days.size !== 7) {
      context.addIssue({
        code: 'custom',
        path: ['workingHours'],
        message: 'Provide exactly one working-hours entry for each weekday.',
      });
    }
  });

export type BranchScheduleInput = z.infer<typeof BranchScheduleSchema>;
