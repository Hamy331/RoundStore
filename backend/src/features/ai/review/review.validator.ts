import { ListingCondition } from '@prisma/client';
import { z } from 'zod';

const CONDITIONS = [...Object.values(ListingCondition), 'UNKNOWN'] as const;
const PHOTO_CHECKS = ['MATCH', 'DIFFERENT', 'UNCLEAR', 'PROHIBITED'] as const;

/** Schema Gemini (responseJsonSchema) */
export const reviewSchema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    condition: { type: 'string', enum: CONDITIONS },
    prohibited: { type: 'boolean' },
    mismatch: { type: 'boolean' },
    photoChecks: { type: 'array', items: { type: 'string', enum: PHOTO_CHECKS } },
    reason: { type: 'string' },
  },
  required: ['title', 'description', 'condition', 'prohibited', 'mismatch', 'photoChecks', 'reason'],
};

export const reviewAnswer = z.object({
  title: z.string(), description: z.string(), condition: z.enum(CONDITIONS), prohibited: z.boolean(), mismatch: z.boolean(), reason: z.string(),
  photoChecks: z.array(z.enum(PHOTO_CHECKS)).default([]),
});
