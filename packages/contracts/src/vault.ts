import { z } from 'zod';
import {
  CredentialKindSchema,
  CredentialStatusSchema,
  GrantActionSchema,
  IdSchema,
  RevealFieldSchema,
  RevealIntentSchema,
  RotationStatusSchema,
  RotationTargetStatusSchema,
} from './common.js';

export const CredentialPayloadInputSchema = z.object({
  username: z.string().max(256).optional(),
  password: z.string().max(2048).optional(),
  secret: z.string().max(8192).optional(),
  privateKey: z.string().max(32768).optional(),
  passphrase: z.string().max(1024).optional(),
});
export type CredentialPayloadInput = z.infer<typeof CredentialPayloadInputSchema>;

export const CredentialBindingDtoSchema = z.object({
  id: IdSchema,
  serviceEnvId: IdSchema,
  serviceId: IdSchema,
  serviceName: z.string(),
  serviceIcon: z.string(),
  serviceColor: z.string(),
  envId: IdSchema,
  envName: z.string(),
  usageNote: z.string(),
});
export type CredentialBindingDto = z.infer<typeof CredentialBindingDtoSchema>;

export const CredentialSummaryDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  envId: IdSchema,
  envName: z.string(),
  isProduction: z.boolean(),
  name: z.string(),
  kind: CredentialKindSchema,
  purpose: z.string(),
  ownerMembershipId: IdSchema.nullable(),
  ownerDisplayName: z.string(),
  ownerColor: z.string(),
  expiresAt: z.number().nullable(),
  daysRemaining: z.number().int().nullable(),
  isExpired: z.boolean(),
  status: CredentialStatusSchema,
  currentVersion: z.number().int().positive(),
  availableFields: z.array(RevealFieldSchema),
  bindings: z.array(CredentialBindingDtoSchema),
  myPermissions: z.object({
    canReveal: z.boolean(),
    canUpdate: z.boolean(),
    canManage: z.boolean(),
  }),
  activeRotation: z
    .object({
      id: IdSchema,
      status: RotationStatusSchema,
      pendingCount: z.number().int(),
      totalCount: z.number().int(),
    })
    .nullable(),
  updatedAt: z.number(),
});
export type CredentialSummaryDto = z.infer<typeof CredentialSummaryDtoSchema>;

export const CreateCredentialRequestSchema = z.object({
  envId: IdSchema,
  name: z.string().trim().min(1).max(80),
  kind: CredentialKindSchema,
  purpose: z.string().trim().max(240).default(''),
  ownerMembershipId: IdSchema.optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  serviceEnvIds: z.array(IdSchema).max(50).default([]),
  grantSelfOnCreate: z.boolean().optional(),
  payload: CredentialPayloadInputSchema,
});
export type CreateCredentialRequest = z.infer<typeof CreateCredentialRequestSchema>;

export const UpdateCredentialMetaRequestSchema = z.object({
  envId: IdSchema.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  purpose: z.string().trim().max(240).optional(),
  ownerMembershipId: IdSchema.nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  status: CredentialStatusSchema.optional(),
});
export type UpdateCredentialMetaRequest = z.infer<typeof UpdateCredentialMetaRequestSchema>;

export const UpdateCredentialValueRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  payload: CredentialPayloadInputSchema,
  expiresAt: z.number().int().positive().nullable().optional(),
});
export type UpdateCredentialValueRequest = z.infer<typeof UpdateCredentialValueRequestSchema>;

export const RevealCredentialRequestSchema = z.object({
  field: RevealFieldSchema,
  intent: RevealIntentSchema,
  serviceEnvId: IdSchema.optional(),
});
export type RevealCredentialRequest = z.infer<typeof RevealCredentialRequestSchema>;

export const RevealCredentialResponseSchema = z.object({
  credentialId: IdSchema,
  field: RevealFieldSchema,
  value: z.string(),
  version: z.number().int().positive(),
  autoHideSeconds: z.number().int().positive(),
});
export type RevealCredentialResponse = z.infer<typeof RevealCredentialResponseSchema>;

export const RevealCredentialBundleRequestSchema = z.object({
  intent: RevealIntentSchema,
  serviceEnvId: IdSchema.optional(),
});
export type RevealCredentialBundleRequest = z.infer<typeof RevealCredentialBundleRequestSchema>;

export const RevealCredentialBundleResponseSchema = z.object({
  credentialId: IdSchema,
  fields: z.record(RevealFieldSchema, z.string()),
  version: z.number().int().positive(),
  autoHideSeconds: z.number().int().positive(),
});
export type RevealCredentialBundleResponse = z.infer<typeof RevealCredentialBundleResponseSchema>;

export const CredentialBindingInputSchema = z.object({
  serviceEnvId: IdSchema,
  usageNote: z.string().trim().max(200).default(''),
});
export type CredentialBindingInput = z.infer<typeof CredentialBindingInputSchema>;

export const BatchCredentialBindingsInputSchema = z.object({
  serviceEnvIds: z.array(IdSchema).min(1, '请至少选择一个服务环境').max(100),
  usageNote: z.string().trim().max(200).default(''),
});
export type BatchCredentialBindingsInput = z.infer<typeof BatchCredentialBindingsInputSchema>;

export const CreateGrantRequestSchema = z.object({
  membershipId: IdSchema,
  action: GrantActionSchema,
  expiresAt: z.number().int().positive().nullable().optional(),
});
export type CreateGrantRequest = z.infer<typeof CreateGrantRequestSchema>;

export const BatchCreateGrantsRequestSchema = z.object({
  membershipId: IdSchema,
  credentialIds: z.array(IdSchema).min(1, '请至少选择一条凭据').max(50, '单次最多同时授权 50 条凭据'),
  action: GrantActionSchema,
  expiresAt: z.number().int().positive().nullable().optional(),
});
export type BatchCreateGrantsRequest = z.infer<typeof BatchCreateGrantsRequestSchema>;

export const GrantDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  credentialId: IdSchema,
  credentialName: z.string(),
  credentialKind: CredentialKindSchema,
  credentialVersion: z.number().int(),
  envName: z.string(),
  isProduction: z.boolean(),
  membershipId: IdSchema,
  memberDisplayName: z.string(),
  action: GrantActionSchema,
  expiresAt: z.number().nullable(),
  grantedByDisplayName: z.string(),
  createdAt: z.number(),
  revokedAt: z.number().nullable(),
});
export type GrantDto = z.infer<typeof GrantDtoSchema>;

export const CreateRotationRequestSchema = z.object({
  note: z.string().trim().max(240).default(''),
});
export type CreateRotationRequest = z.infer<typeof CreateRotationRequestSchema>;

export const UpdateRotationTargetRequestSchema = z.object({
  status: z.enum(['pending', 'switched', 'verified']),
  note: z.string().trim().max(240).optional(),
});
export type UpdateRotationTargetRequest = z.infer<typeof UpdateRotationTargetRequestSchema>;

export const CompleteRotationRequestSchema = z.object({
  oldValueRevokedConfirmed: z.literal(true),
});
export type CompleteRotationRequest = z.infer<typeof CompleteRotationRequestSchema>;

export const RotationDtoSchema = z.object({
  id: IdSchema,
  credentialId: IdSchema,
  credentialName: z.string(),
  status: RotationStatusSchema,
  note: z.string(),
  startedByDisplayName: z.string(),
  oldValueRevokedConfirmed: z.boolean(),
  bindingsChangedWarning: z.boolean(),
  createdAt: z.number(),
  completedAt: z.number().nullable(),
  targets: z.array(
    z.object({
      id: IdSchema,
      serviceEnvId: IdSchema,
      serviceName: z.string(),
      envName: z.string(),
      status: RotationTargetStatusSchema,
      note: z.string(),
      updatedByDisplayName: z.string().nullable(),
      updatedAt: z.number(),
    }),
  ),
});
export type RotationDto = z.infer<typeof RotationDtoSchema>;
