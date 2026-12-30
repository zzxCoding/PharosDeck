import { z } from 'zod';
import { IdSchema } from './common.js';

export const CreatePlatformUserRequestSchema = z.object({
  username: z.string().trim().min(2).max(40).regex(/^[a-zA-Z0-9._-]+$/, '用户名仅支持字母、数字及 . _ -'),
  displayName: z.string().trim().min(1).max(40),
  jobTitle: z.string().trim().max(40).default('研发成员'),
  isPlatformAdmin: z.boolean().default(false),
});
export type CreatePlatformUserRequest = z.infer<typeof CreatePlatformUserRequestSchema>;

export const PlatformUserDtoSchema = z.object({
  id: IdSchema,
  username: z.string(),
  displayName: z.string(),
  jobTitle: z.string(),
  avatarColor: z.string(),
  isPlatformAdmin: z.boolean(),
  totpEnabled: z.boolean(),
  status: z.enum(['pending_activation', 'active', 'frozen', 'recovery_locked']),
  teamCount: z.number().int(),
  createdAt: z.number(),
  lastLoginAt: z.number().nullable(),
});
export type PlatformUserDto = z.infer<typeof PlatformUserDtoSchema>;

export const CreateTeamRequestSchema = z.object({
  name: z.string().trim().min(1).max(40),
  slug: z.string().trim().min(2).max(40).regex(/^[a-z0-9-]+$/, '团队标识仅支持小写字母、数字和连字符'),
  initialManagerUserId: IdSchema,
  mcpEnabled: z.boolean().default(true),
  requireTotpForAll: z.boolean().default(false),
});
export type CreateTeamRequest = z.infer<typeof CreateTeamRequestSchema>;

export const UpdateTeamPolicyRequestSchema = z.object({
  mcpEnabled: z.boolean().optional(),
  requireTotpForAll: z.boolean().optional(),
});
export type UpdateTeamPolicyRequest = z.infer<typeof UpdateTeamPolicyRequestSchema>;

export const SystemStatusDtoSchema = z.object({
  appVersion: z.string(),
  nodeVersion: z.string(),
  sqliteVersion: z.string(),
  installId: z.string(),
  masterKeyId: z.string(),
  recoveryMode: z.boolean(),
  dbSizeBytes: z.number().int(),
  walSizeBytes: z.number().int(),
  diskFreeBytes: z.number().int().nullable(),
  lastBackup: z
    .object({
      id: z.string(),
      fileName: z.string(),
      createdAt: z.number(),
      sizeBytes: z.number().int(),
      status: z.string(),
      transferredAt: z.number().nullable(),
    })
    .nullable(),
  allowedHostPatterns: z.array(z.string()),
  legacyHttpHosts: z.array(z.string()),
  allowHttpForAllowedHosts: z.boolean(),
  blockSensitiveUrlParams: z.boolean().default(false),
  allowProbeExternalHosts: z.boolean().default(true),
});
export type SystemStatusDto = z.infer<typeof SystemStatusDtoSchema>;

export const UrlPolicyDtoSchema = z.object({
  allowedHostPatterns: z.array(z.string().trim().min(1).max(120)).max(200),
  legacyHttpHosts: z.array(z.string().trim().min(1).max(120)).max(200),
  allowHttpForAllowedHosts: z.boolean().default(false),
  blockSensitiveUrlParams: z.boolean().default(false),
  allowProbeExternalHosts: z.boolean().default(true),
});
export type UrlPolicyDto = z.infer<typeof UrlPolicyDtoSchema>;

export const UpdateUrlPolicyRequestSchema = UrlPolicyDtoSchema.extend({
  allowProbeExternalHosts: z.boolean().optional(),
});
export type UpdateUrlPolicyRequest = z.infer<typeof UpdateUrlPolicyRequestSchema>;

export const TestUrlPolicyRequestSchema = z.object({
  url: z.string().trim().min(1).max(512),
  draftPolicy: UrlPolicyDtoSchema.optional(),
});
export type TestUrlPolicyRequest = z.infer<typeof TestUrlPolicyRequestSchema>;

export const BrandingDtoSchema = z.object({
  systemName: z.string().trim().min(1, '系统名称不能为空').max(40, '系统名称最多 40 个字符'),
  systemSubtitle: z.string().trim().max(80, '副标题最多 80 个字符').default(''),
});
export type BrandingDto = z.infer<typeof BrandingDtoSchema>;

export const UpdateBrandingRequestSchema = BrandingDtoSchema;
export type UpdateBrandingRequest = z.infer<typeof UpdateBrandingRequestSchema>;

export const SecurityPolicyDtoSchema = z.object({
  requireStepUpForReveal: z.boolean().default(true),
  requireTotpForSensitiveActions: z.boolean().default(true),
});
export type SecurityPolicyDto = z.infer<typeof SecurityPolicyDtoSchema>;

export const UpdateSecurityPolicyRequestSchema = SecurityPolicyDtoSchema;
export type UpdateSecurityPolicyRequest = z.infer<typeof UpdateSecurityPolicyRequestSchema>;

export const SessionPolicyDtoSchema = z.object({
  // 0 表示不因空闲自动注销；正数范围 5 ~ 43200 分钟（30 天）
  sessionIdleMinutes: z
    .number()
    .int()
    .refine((v) => v === 0 || (v >= 5 && v <= 43200), {
      message: '空闲超时需为 0（不限制）或 5 至 43200 分钟之间',
    }),
  // 最长会话有效期：1 ~ 720 小时（30 天）
  sessionMaxHours: z
    .number()
    .int()
    .min(1, '最长有效期至少 1 小时')
    .max(720, '最长有效期最多 720 小时（30 天）'),
  // 二次验证有效窗口：1 ~ 120 分钟
  stepUpWindowMinutes: z
    .number()
    .int()
    .min(1, '二次验证窗口至少 1 分钟')
    .max(120, '二次验证窗口最多 120 分钟'),
});
export type SessionPolicyDto = z.infer<typeof SessionPolicyDtoSchema>;

export const UpdateSessionPolicyRequestSchema = SessionPolicyDtoSchema;
export type UpdateSessionPolicyRequest = z.infer<typeof UpdateSessionPolicyRequestSchema>;

export const MigrationBundleCountsSchema = z.object({
  users: z.number().int().nonnegative(),
  teams: z.number().int().nonnegative(),
  environments: z.number().int().nonnegative(),
  services: z.number().int().nonnegative(),
  entries: z.number().int().nonnegative(),
  credentials: z.number().int().nonnegative(),
  bindings: z.number().int().nonnegative(),
  grants: z.number().int().nonnegative(),
  mcpConnections: z.number().int().nonnegative(),
  favicons: z.number().int().nonnegative(),
  auditEvents: z.number().int().nonnegative(),
});
export type MigrationBundleCounts = z.infer<typeof MigrationBundleCountsSchema>;

// 文件经过 JSON 封装后仍须小于接口的 32 MiB 请求上限。
export const MIGRATION_FILE_BYTES = 24 * 1024 * 1024;
export const MIGRATION_PAYLOAD_BYTES = 128 * 1024 * 1024;
export const MigrationProbeHistoryModeSchema = z.enum(['business_only', 'rollups_only', '24h', '7d']);
export type MigrationProbeHistoryMode = z.infer<typeof MigrationProbeHistoryModeSchema>;

export const MigrationProbeHistoryMetaSchema = z.object({
  mode: MigrationProbeHistoryModeSchema,
  exportedRawCount: z.number().int().nonnegative(),
  totalRawCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  hourlyCount: z.number().int().nonnegative(),
  dailyCount: z.number().int().nonnegative(),
});
export type MigrationProbeHistoryMeta = z.infer<typeof MigrationProbeHistoryMetaSchema>;

export const ExportMigrationBackupRequestSchema = z.object({
  passphrase: z.string().min(8, '迁移备份口令至少需要 8 位字符').max(128, '口令长度不能超过 128 位'),
  includeAudit: z.boolean().optional(),
  includeFavicons: z.boolean().optional(),
  probeHistoryMode: MigrationProbeHistoryModeSchema.optional(),
});
export type ExportMigrationBackupRequest = z.infer<typeof ExportMigrationBackupRequestSchema>;

export const ExportMigrationBackupResponseSchema = z.object({
  fileName: z.string(),
  bundleText: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  exportedAt: z.number(),
  counts: MigrationBundleCountsSchema,
  probeHistoryMeta: MigrationProbeHistoryMetaSchema.optional(),
});
export type ExportMigrationBackupResponse = z.infer<typeof ExportMigrationBackupResponseSchema>;

export const PreviewMigrationBackupRequestSchema = z.object({
  bundleText: z.string().min(1, '请先选择要导入的备份文件'),
  passphrase: z.string().min(1, '请输入备份口令').max(128),
});
export type PreviewMigrationBackupRequest = z.infer<typeof PreviewMigrationBackupRequestSchema>;

export const MigrationPreviewDtoSchema = z.object({
  formatVersion: z.number().int(),
  exportedAt: z.number(),
  sourceAppVersion: z.string(),
  sourceInstallId: z.string(),
  sourceSystemName: z.string().nullable(),
  counts: MigrationBundleCountsSchema,
  probeHistoryMeta: MigrationProbeHistoryMetaSchema.optional(),
  teams: z.array(
    z.object({
      name: z.string(),
      slug: z.string(),
      serviceCount: z.number().int().nonnegative(),
      credentialCount: z.number().int().nonnegative(),
    }),
  ),
});
export type MigrationPreviewDto = z.infer<typeof MigrationPreviewDtoSchema>;

export const ImportMigrationModeSchema = z.enum(['replace', 'merge']);
export type ImportMigrationMode = z.infer<typeof ImportMigrationModeSchema>;

export const ImportMigrationBackupRequestSchema = z.object({
  bundleText: z.string().min(1, '请先选择要导入的备份文件'),
  passphrase: z.string().min(1, '请输入备份口令').max(128),
  mode: ImportMigrationModeSchema.default('replace'),
});
export type ImportMigrationBackupRequest = z.infer<typeof ImportMigrationBackupRequestSchema>;

export const ImportMigrationBackupResultSchema = z.object({
  ok: z.literal(true),
  mode: ImportMigrationModeSchema,
  imported: z.object({
    users: z.number().int().nonnegative(),
    teams: z.number().int().nonnegative(),
    environments: z.number().int().nonnegative(),
    services: z.number().int().nonnegative(),
    entries: z.number().int().nonnegative(),
    credentials: z.number().int().nonnegative(),
    bindings: z.number().int().nonnegative(),
    grants: z.number().int().nonnegative(),
    favicons: z.number().int().nonnegative(),
    auditEvents: z.number().int().nonnegative(),
  }),
  skipped: z.object({
    users: z.number().int().nonnegative(),
    teams: z.number().int().nonnegative(),
    services: z.number().int().nonnegative(),
    entries: z.number().int().nonnegative(),
    credentials: z.number().int().nonnegative(),
  }),
  currentAdminStrategy: z.enum(['linked_same_username', 'preserved_local_admin', 'unchanged']),
  settingsRestored: z.boolean(),
});
export type ImportMigrationBackupResult = z.infer<typeof ImportMigrationBackupResultSchema>;

export const GenerateBackupKeyRequestSchema = z.object({
  savePublicKey: z.boolean().optional(),
});
export type GenerateBackupKeyRequest = z.infer<typeof GenerateBackupKeyRequestSchema>;

export const GenerateBackupKeyResponseSchema = z.object({
  recipient: z.string(),
  identity: z.string(),
  savedToConfig: z.boolean(),
  recipientPath: z.string(),
});
export type GenerateBackupKeyResponse = z.infer<typeof GenerateBackupKeyResponseSchema>;
