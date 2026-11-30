import { z } from 'zod';

export const CreateOutletServiceSchema = z.object({
  name: z.string().trim().min(2).max(100),
  category: z.string().trim().min(2).max(80),
  basePriceInr: z.number().int().min(0).max(1_000_000),
  durationMins: z.number().int().min(15).max(1_440),
});

export const UpdateOutletServiceSchema = CreateOutletServiceSchema.partial()
  .extend({ isActive: z.boolean().optional() })
  .refine((service) => Object.keys(service).length > 0, {
    message: 'Provide at least one service field to update.',
  });

export type CreateOutletServiceInput = z.infer<typeof CreateOutletServiceSchema>;
export type UpdateOutletServiceInput = z.infer<typeof UpdateOutletServiceSchema>;
