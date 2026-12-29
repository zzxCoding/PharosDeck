import { z } from 'zod';
import { IdSchema, ServiceAccessModeSchema, TeamRoleSchema } from './common.js';

export const EnvironmentSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: z.string(),
  isProduction: z.boolean(),
  isGeneral: z.boolean(),
  sortOrder: z.number().int(),
});
export type EnvironmentDto = z.infer<typeof EnvironmentSchema>;

export const CreateEnvironmentRequestSchema = z.object({
  name: z.string().trim().min(1).max(20),
  isProduction: z.boolean().default(false),
});
export type CreateEnvironmentRequest = z.infer<typeof CreateEnvironmentRequestSchema>;

export const TeamMemberSchema = z.object({
  membershipId: IdSchema,
  userId: IdSchema,
  username: z.string(),
  displayName: z.string(),
  jobTitle: z.string(),
  avatarColor: z.string(),
  userStatus: z.enum(['pending_activation', 'active', 'frozen', 'recovery_locked']),
  totpEnabled: z.boolean(),
  roles: z.array(TeamRoleSchema),
  serviceAccessMode: ServiceAccessModeSchema.default('all'),
  allowedServiceIds: z.array(IdSchema).default([]),
  joinedAt: z.number(),
});
export type TeamMemberDto = z.infer<typeof TeamMemberSchema>;

export const AddTeamMemberRequestSchema = z.object({
  userId: IdSchema,
  roles: z.array(TeamRoleSchema).default(['member']),
  serviceAccessMode: ServiceAccessModeSchema.optional(),
  serviceIds: z.array(IdSchema).max(1000).optional(),
});
export type AddTeamMemberRequest = z.infer<typeof AddTeamMemberRequestSchema>;

export const UpdateMemberRolesRequestSchema = z.object({
  roles: z.array(TeamRoleSchema).min(1),
});
export type UpdateMemberRolesRequest = z.infer<typeof UpdateMemberRolesRequestSchema>;

export const UpdateMemberServiceAccessRequestSchema = z.object({
  mode: ServiceAccessModeSchema,
  serviceIds: z.array(IdSchema).max(1000).default([]),
});
export type UpdateMemberServiceAccessRequest = z.infer<
  typeof UpdateMemberServiceAccessRequestSchema
>;

export const HandoverItemSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  targetUserId: IdSchema,
  targetDisplayName: z.string(),
  reason: z.string(),
  status: z.enum(['open', 'completed']),
  createdAt: z.number(),
  completedAt: z.number().nullable(),
  items: z.array(
    z.object({
      credentialId: IdSchema,
      credentialName: z.string(),
      envName: z.string(),
      isProduction: z.boolean(),
      relation: z.string(),
      checked: z.boolean(),
    }),
  ),
});
export type HandoverChecklistDto = z.infer<typeof HandoverItemSchema>;
