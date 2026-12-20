import { z } from 'zod';

export const categorySchema = z.enum(['men', 'women', 'family']);

const latLng = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const flagsSchema = z
  .object({
    elderly: z.boolean().default(false),
    child: z.boolean().default(false),
    medical: z.boolean().default(false),
    wetClothing: z.boolean().default(false),
    noBlanket: z.boolean().default(false),
    intoxicated: z.boolean().default(false),
    pregnant: z.boolean().default(false),
    wheelchair: z.boolean().default(false),
  })
  .strict();

export const createRequestSchema = z
  .object({
    category: categorySchema,
    groupSize: z.number().int().min(1).max(12).default(1),
    approxAge: z.number().int().min(0).max(110).optional(),
    location: latLng,
    landmark: z.string().trim().max(120).default(''),
    notes: z.string().trim().max(1000).default(''),
    flags: flagsSchema.default({}),
    reportedBy: z.string().trim().min(1).max(60).default('dispatcher'),
  })
  .strict()
  .refine(r => r.category === 'family' ? r.groupSize >= 2 : r.groupSize === 1, {
    path: ['groupSize'], message: 'Use one person per individual bed or at least two per family room.',
  });

export const parseIntakeSchema = z.object({ text: z.string().trim().min(3).max(1000) }).strict();

export const holdSchema = z
  .object({
    shelterId: z.string().min(1).max(40),
    dispatcher: z.string().trim().min(1).max(60).default('dispatcher'),
  })
  .strict();

export const directHoldSchema = z
  .object({
    category: categorySchema,
    requestId: z.string().min(1).max(80),
    idempotencyKey: z.string().min(1).max(120),
    dispatcher: z.string().trim().min(1).max(60).default('dispatcher'),
  })
  .strict();

export const planSchema = z
  .object({
    maxTravelMinutes: z.number().min(5).max(180).optional(),
    requestIds: z.array(z.string()).max(2000).optional(),
    /** What-if: re-plan as if these shelters closed (flooded, fire, police drive) and diff against the baseline. */
    closedShelterIds: z.array(z.string().min(1).max(40)).max(50).optional(),
  })
  .strict();

export const resetSchema = z.object({ scenario: z.enum(['surge', 'calm']).default('surge') }).strict();

export const commitSchema = z
  .object({
    planId: z.string().min(4).max(80),
    dispatcher: z.string().trim().min(1).max(60).default('dispatcher'),
    assignments: z
      .array(z.object({ requestId: z.string().min(1), shelterId: z.string().min(1) }).strict())
      .min(1)
      .max(500),
  })
  .strict();

export const adjustSchema = z
  .object({ category: categorySchema, delta: z.number().int().min(-50).max(50).refine((d) => d !== 0, 'delta must be non-zero') })
  .strict();

export const raceSetupSchema = z.object({ beds: z.number().int().min(1).max(20).default(5) }).strict();

export const voiceUploadSchema = z
  .object({ contentType: z.string().transform((t) => t.split(';')[0]!.trim().toLowerCase()).pipe(z.enum(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'])) })
  .strict();
