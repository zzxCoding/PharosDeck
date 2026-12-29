import { z } from 'zod';
import { IdSchema, TeamRoleSchema } from './common.js';

export const LoginRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_MINIMUM = 64;
export const PasswordPolicySchema = z.object({
  minLength: z.number().int().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_MINIMUM),
});
export type PasswordPolicy = z.infer<typeof PasswordPolicySchema>;

// 只校验新设的密码，不改变已有账号的登录校验，也不裁剪用户输入。
export const newPasswordSchema = (minimum = MIN_PASSWORD_LENGTH) =>
  z.string().max(256, '密码最多 256 位')
    .refine(value => Array.from(value).length >= minimum, `密码至少需要 ${minimum} 位`);

export const AdminSetPasswordRequestSchema = z.object({ newPassword: newPasswordSchema() });
export const RemovePlatformUserRequestSchema = z.object({ username: z.string().trim().min(1).max(64) });

export const ActivateAccountRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
  activationCode: z.string().trim().min(8, '请填写完整的激活码').max(128),
  password: newPasswordSchema(),
});
export type ActivateAccountRequest = z.infer<typeof ActivateAccountRequestSchema>;

export const StepUpVerifyRequestSchema = z.object({
  password: z.string().min(1).max(256),
  totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
});
export type StepUpVerifyRequest = z.infer<typeof StepUpVerifyRequestSchema>;

export const TotpConfirmRequestSchema = z.object({
  password: z.string().min(1).max(256),
  totpCode: z.string().trim().regex(/^\d{6}$/),
});
export type TotpConfirmRequest = z.infer<typeof TotpConfirmRequestSchema>;

export const RecoveryCodeRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
  recoveryCode: z.string().trim().min(8).max(64),
  newPassword: newPasswordSchema(),
});
export type RecoveryCodeRequest = z.infer<typeof RecoveryCodeRequestSchema>;

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: newPasswordSchema(),
  totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const TeamSummarySchema = z.object({
  id: IdSchema,
  name: z.string(),
  slug: z.string(),
  membershipId: IdSchema,
  roles: z.array(TeamRoleSchema),
  mcpEnabled: z.boolean(),
  requireTotpForAll: z.boolean(),
});
export type TeamSummary = z.infer<typeof TeamSummarySchema>;

export const SessionInfoSchema = z.object({
  authenticated: z.boolean(),
  recoveryMode: z.boolean(),
  csrfToken: z.string().optional(),
  user: z
    .object({
      id: IdSchema,
      username: z.string(),
      displayName: z.string(),
      jobTitle: z.string(),
      avatarColor: z.string(),
      isPlatformAdmin: z.boolean(),
      totpEnabled: z.boolean(),
      totpRequired: z.boolean(),
      status: z.enum(['pending_activation', 'active', 'frozen', 'recovery_locked']),
    })
    .optional(),
  session: z
    .object({
      verifiedUntil: z.number().nullable(),
      expiresAt: z.number(),
    })
    .optional(),
  securityPolicy: z
    .object({
      requireStepUpForReveal: z.boolean(),
      requireTotpForSensitiveActions: z.boolean(),
    })
    .optional(),
  teams: z.array(TeamSummarySchema).default([]),
});
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

export const TotpEnrollResponseSchema = z.object({
  secretBase32: z.string(),
  otpauthUrl: z.string(),
  issuer: z.string(),
  accountName: z.string(),
});
export type TotpEnrollResponse = z.infer<typeof TotpEnrollResponseSchema>;

export const TotpConfirmResponseSchema = z.object({
  totpEnabled: z.literal(true),
  recoveryCodes: z.array(z.string()),
});
export type TotpConfirmResponse = z.infer<typeof TotpConfirmResponseSchema>;
