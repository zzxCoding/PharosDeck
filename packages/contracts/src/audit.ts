import { z } from 'zod';
import { AuditResultSchema, IdSchema } from './common.js';

export const AuditEventDtoSchema = z.object({
  id: IdSchema,
  requestId: z.string(),
  teamId: IdSchema.nullable(),
  actorUserId: IdSchema.nullable(),
  actorDisplayName: z.string(),
  actorColor: z.string(),
  action: z.string(),
  objectType: z.string(),
  objectId: z.string().nullable(),
  objectLabel: z.string(),
  result: AuditResultSchema,
  reasonCode: z.string().nullable(),
  createdAt: z.number(),
});
export type AuditEventDto = z.infer<typeof AuditEventDtoSchema>;

export const AuditQuerySchema = z.object({
  action: z.string().max(64).optional(),
  result: AuditResultSchema.optional(),
  objectType: z.string().max(64).optional(),
  actorUserId: IdSchema.optional(),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type AuditQuery = z.infer<typeof AuditQuerySchema>;
