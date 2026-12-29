import { z } from 'zod';
import { IdSchema, ServiceGroupSchema } from './common.js';

export const EntryDtoSchema = z.object({
  id: IdSchema,
  serviceEnvId: IdSchema,
  serviceId: IdSchema,
  serviceName: z.string(),
  serviceGroup: z.string(),
  serviceIcon: z.string(),
  serviceColor: z.string(),
  serviceDesc: z.string(),
  ownerDisplayName: z.string(),
  ownerColor: z.string(),
  envId: IdSchema,
  envName: z.string(),
  isProduction: z.boolean(),
  label: z.string(),
  url: z.string(),
  host: z.string(),
  icon: z.string(),
  isLegacyHttp: z.boolean(),
  isFavorite: z.boolean(),
  linkedCredentialCount: z.number().int().nonnegative(),
  archivedAt: z.number().nullable(),
});
export type EntryDto = z.infer<typeof EntryDtoSchema>;

// 表示入口在检测时的 HTTP 响应，不代表业务流程可用或用户具有登录权限。
export const EntryStatusSchema = z.object({
  state: z.enum([
    'reachable', 'redirect', 'auth', 'http_error', 'unsupported', 'timeout',
    'unreachable', 'tls_error', 'blocked', 'example',
  ]),
  checkedAt: z.number().int(),
  latencyMs: z.number().int().nonnegative().nullable(),
  httpStatus: z.number().int().nullable(),
  certExpiresAt: z.number().int().nullable().optional(),
  certDaysRemaining: z.number().int().nullable().optional(),
  errorMessage: z.string().max(240).nullable().optional(),
});
export type EntryStatus = z.infer<typeof EntryStatusSchema>;

export const WebhookFormatSchema = z.enum(['generic', 'wecom', 'dingtalk', 'feishu']);
export type WebhookFormat = z.infer<typeof WebhookFormatSchema>;

export const MonitorPolicySchema = z.object({
  enabled: z.boolean(),
  intervalMinutes: z.number().int().min(1).max(1440),
  failureThreshold: z.number().int().min(1).max(10).default(3),
  recoveryThreshold: z.number().int().min(1).max(5).default(2),
  certExpiryWarnDays: z.number().int().min(1).max(90).default(14),
  webhookEnabled: z.boolean().default(false),
  webhookUrl: z.string().trim().max(512).default(''),
  webhookFormat: WebhookFormatSchema.default('generic'),
  webhookSecret: z.string().max(256).optional(),
  clearWebhookSecret: z.boolean().optional(),
  hasWebhookSecret: z.boolean().optional(),
}).strict();
export type MonitorPolicy = z.infer<typeof MonitorPolicySchema>;
export const DEFAULT_MONITOR_POLICY: MonitorPolicy = {
  enabled: false,
  intervalMinutes: 5,
  failureThreshold: 3,
  recoveryThreshold: 2,
  certExpiryWarnDays: 14,
  webhookEnabled: false,
  webhookUrl: '',
  webhookFormat: 'generic',
  hasWebhookSecret: false,
};
export interface MonitorSnapshot {
  policy: MonitorPolicy;
  serverNow: number;
  running: boolean;
  lastRunAt: number | null;
  nextRunAt: number | null;
  failedCount: number;
  results: Array<{ entryId: string; url: string; status: EntryStatus; expiresAt: number }>;
  healthByEntry?: Record<string, import('./health.js').EntryHealthCardDto>;
  openIncidentCount?: number;
  activeMaintenanceCount?: number;
}

export function isAbnormalStatus(state: EntryStatus['state']): boolean {
  return ['http_error', 'timeout', 'unreachable', 'tls_error'].includes(state);
}

export const QuickLinkParamSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/, '参数名须以字母开头，仅含字母、数字或下划线'),
  label: z.string().trim().min(1, '请填写参数中文名').max(24),
  placeholder: z.string().trim().max(60).default(''),
});
export type QuickLinkParam = z.infer<typeof QuickLinkParamSchema>;

export const ServiceQuickLinkDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  serviceId: IdSchema,
  serviceName: z.string().optional(),
  envId: IdSchema.nullable(),
  envName: z.string().nullable(),
  isProduction: z.boolean(),
  envMismatch: z.boolean().optional(),
  label: z.string(),
  urlTemplate: z.string(),
  host: z.string(),
  params: z.array(QuickLinkParamSchema),
  description: z.string(),
  sortOrder: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type ServiceQuickLinkDto = z.infer<typeof ServiceQuickLinkDtoSchema>;

export const CreateQuickLinkRequestSchema = z.object({
  envId: IdSchema.nullable().optional(),
  label: z.string().trim().min(1, '请填写快捷入口名称').max(32),
  urlTemplate: z.string().trim().min(1, '请填写 URL 模板').max(512),
  params: z.array(QuickLinkParamSchema).max(6).default([]),
  description: z.string().trim().max(120).default(''),
});
export type CreateQuickLinkRequest = z.infer<typeof CreateQuickLinkRequestSchema>;

export const UpdateQuickLinkRequestSchema = z.object({
  envId: IdSchema.nullable().optional(),
  label: z.string().trim().min(1).max(32).optional(),
  urlTemplate: z.string().trim().min(1).max(512).optional(),
  params: z.array(QuickLinkParamSchema).max(6).optional(),
  description: z.string().trim().max(120).optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
export type UpdateQuickLinkRequest = z.infer<typeof UpdateQuickLinkRequestSchema>;

export const OpenQuickLinkRequestSchema = z.object({
  params: z.record(z.string(), z.string().max(160)).default({}),
});
export type OpenQuickLinkRequest = z.infer<typeof OpenQuickLinkRequestSchema>;

export const OpenQuickLinkResponseSchema = z.object({
  quickLinkId: IdSchema,
  serviceId: IdSchema,
  serviceName: z.string(),
  envName: z.string().nullable(),
  label: z.string(),
  url: z.string(),
  host: z.string(),
  isLegacyHttp: z.boolean(),
  warning: z.string().nullable(),
});
export type OpenQuickLinkResponse = z.infer<typeof OpenQuickLinkResponseSchema>;

export const BatchOpenQuickLinksRequestSchema = z.object({
  quickLinkIds: z.array(IdSchema).min(1).max(20),
  params: z.record(z.string(), z.string().max(160)).default({}),
});
export type BatchOpenQuickLinksRequest = z.infer<typeof BatchOpenQuickLinksRequestSchema>;

export const BatchOpenQuickLinksResponseSchema = z.object({
  items: z.array(OpenQuickLinkResponseSchema),
  skippedCount: z.number().int().nonnegative(),
});
export type BatchOpenQuickLinksResponse = z.infer<typeof BatchOpenQuickLinksResponseSchema>;

export const ServiceSummaryDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  groupName: z.string(),
  description: z.string(),
  icon: z.string(),
  color: z.string(),
  ownerMembershipId: IdSchema.nullable(),
  ownerDisplayName: z.string(),
  ownerColor: z.string(),
  archivedAt: z.number().nullable(),
  quickLinks: z.array(ServiceQuickLinkDtoSchema).default([]),
  environments: z.array(
    z.object({
      serviceEnvId: IdSchema,
      envId: IdSchema,
      envName: z.string(),
      isProduction: z.boolean(),
      primaryEntry: EntryDtoSchema.nullable(),
      entryCount: z.number().int(),
      linkedCredentialCount: z.number().int(),
    }),
  ),
});
export type ServiceSummaryDto = z.infer<typeof ServiceSummaryDtoSchema>;

export const ServiceDetailDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  groupName: z.string(),
  description: z.string(),
  runbookMd: z.string().default(''),
  icon: z.string(),
  color: z.string(),
  ownerMembershipId: IdSchema.nullable(),
  ownerDisplayName: z.string(),
  ownerColor: z.string(),
  archivedAt: z.number().nullable(),
  quickLinks: z.array(ServiceQuickLinkDtoSchema).default([]),
  environments: z.array(
    z.object({
      serviceEnvId: IdSchema,
      envId: IdSchema,
      envName: z.string(),
      isProduction: z.boolean(),
      entries: z.array(EntryDtoSchema),
    }),
  ),
});
export type ServiceDetailDto = z.infer<typeof ServiceDetailDtoSchema>;

export const CreateServiceRequestSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).default(''),
  runbookMd: z.string().max(50000, '服务操作说明文档最多 50000 字').optional(),
  groupName: ServiceGroupSchema.default('业务系统'),
  aliases: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  tags: z.array(z.string().trim().min(1).max(24)).max(10).default([]),
  icon: z.string().trim().min(1).max(80).default('Globe'),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).default('#366be6'),
  ownerMembershipId: IdSchema.optional(),
  envId: IdSchema.optional(), // omitted => defaults to team's '通用' env
  entryLabel: z.string().trim().min(1).max(40).default('主入口'),
  entryUrl: z.string().trim().min(1).max(512),
  entryIcon: z.string().trim().min(1).max(80).default('Globe'),
});
export type CreateServiceRequest = z.infer<typeof CreateServiceRequestSchema>;

export const UpdateServiceRequestSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  description: z.string().trim().max(200).optional(),
  runbookMd: z.string().max(50000, '服务操作说明文档最多 50000 字').optional(),
  groupName: ServiceGroupSchema.optional(),
  aliases: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  tags: z.array(z.string().trim().min(1).max(24)).max(10).optional(),
  icon: z.string().trim().min(1).max(80).optional(),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  ownerMembershipId: IdSchema.nullable().optional(),
});
export type UpdateServiceRequest = z.infer<typeof UpdateServiceRequestSchema>;

export const CreateEntryRequestSchema = z.object({
  envId: IdSchema,
  label: z.string().trim().min(1).max(40),
  url: z.string().trim().min(1).max(512),
  icon: z.string().trim().min(1).max(80).default('Globe'),
});
export type CreateEntryRequest = z.infer<typeof CreateEntryRequestSchema>;

export const FetchFaviconRequestSchema = z.object({
  url: z.string().trim().min(1).max(512),
});
export type FetchFaviconRequest = z.infer<typeof FetchFaviconRequestSchema>;

export const FetchFaviconResponseSchema = z.object({
  ok: z.boolean(),
  icon: z.string().optional(),
  previewUrl: z.string().optional(),
  sourceUrl: z.string().optional(),
  contentType: z.string().optional(),
  reason: z.string().optional(),
});
export type FetchFaviconResponse = z.infer<typeof FetchFaviconResponseSchema>;

export const UpdateEntryRequestSchema = z.object({
  envId: IdSchema.optional(),
  label: z.string().trim().min(1).max(40).optional(),
  url: z.string().trim().min(1).max(512).optional(),
  icon: z.string().trim().min(1).max(80).optional(),
});
export type UpdateEntryRequest = z.infer<typeof UpdateEntryRequestSchema>;

export const ServiceGroupDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: ServiceGroupSchema,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  sortOrder: z.number().int(),
  serviceCount: z.number().int().nonnegative(),
  pendingProposalCount: z.number().int().nonnegative().default(0),
});
export type ServiceGroupDto = z.infer<typeof ServiceGroupDtoSchema>;

export const CreateServiceGroupRequestSchema = z.object({
  name: ServiceGroupSchema,
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, '颜色须为标准十六进制色值')
    .default('#7b61ff'),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
export type CreateServiceGroupRequest = z.infer<typeof CreateServiceGroupRequestSchema>;

export const UpdateServiceGroupRequestSchema = z.object({
  name: ServiceGroupSchema.optional(),
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, '颜色须为标准十六进制色值')
    .optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
export type UpdateServiceGroupRequest = z.infer<typeof UpdateServiceGroupRequestSchema>;

export const ReorderServiceGroupsRequestSchema = z.object({
  groupIds: z.array(IdSchema).min(1).max(200),
});
export type ReorderServiceGroupsRequest = z.infer<typeof ReorderServiceGroupsRequestSchema>;

export const DeleteServiceGroupRequestSchema = z.object({
  targetGroupId: IdSchema.optional(),
});
export type DeleteServiceGroupRequest = z.infer<typeof DeleteServiceGroupRequestSchema>;

export const UpdateServiceOrderRequestSchema = z.object({
  serviceIds: z.array(IdSchema).max(500),
});
export type UpdateServiceOrderRequest = z.infer<typeof UpdateServiceOrderRequestSchema>;

export const MoveServiceEnvironmentRequestSchema = z.object({
  targetEnvId: IdSchema,
});
export type MoveServiceEnvironmentRequest = z.infer<typeof MoveServiceEnvironmentRequestSchema>;

export const TeamSearchRequestSchema = z.object({
  query: z.string().max(120).default(''),
  envId: IdSchema.optional(),
  groupName: z.string().max(32).optional(),
  limit: z.number().int().min(1).max(100).default(30),
});
export type TeamSearchRequest = z.infer<typeof TeamSearchRequestSchema>;

export const OpenEntryResponseSchema = z.object({
  entryId: IdSchema,
  url: z.string(),
  host: z.string(),
  isLegacyHttp: z.boolean(),
  warning: z.string().nullable(),
});
export type OpenEntryResponse = z.infer<typeof OpenEntryResponseSchema>;

export const CommandIndexEntrySchema = EntryDtoSchema.extend({
  serviceAliases: z.array(z.string()),
  serviceTags: z.array(z.string()),
  hasRunbook: z.boolean(),
  allEnvNames: z.array(z.string()),
  recentOpenedAt: z.number().int().nullable(),
});
export type CommandIndexEntryDto = z.infer<typeof CommandIndexEntrySchema>;

export const CommandIndexCredentialSchema = z.object({
  id: IdSchema,
  name: z.string(),
  kind: z.enum(['password', 'api_key', 'token', 'ssh_key']),
  envId: IdSchema,
  envName: z.string(),
  isProduction: z.boolean(),
  purpose: z.string(),
  daysRemaining: z.number().int().nullable(),
  isExpired: z.boolean(),
  canReveal: z.boolean(),
  canUpdate: z.boolean(),
});
export type CommandIndexCredentialDto = z.infer<typeof CommandIndexCredentialSchema>;

export const CommandIndexWorkspaceSchema = z.object({
  id: IdSchema,
  name: z.string(),
  description: z.string(),
  scope: z.enum(['personal', 'team']),
  icon: z.string(),
  color: z.string(),
  envName: z.string().nullable(),
  isProduction: z.boolean(),
  entryCount: z.number().int().nonnegative(),
  abnormalCount: z.number().int().nonnegative(),
  serviceNames: z.array(z.string()),
});
export type CommandIndexWorkspaceDto = z.infer<typeof CommandIndexWorkspaceSchema>;

export const CommandIndexResponseSchema = z.object({
  entries: z.array(CommandIndexEntrySchema),
  credentials: z.array(CommandIndexCredentialSchema),
  workspaces: z.array(CommandIndexWorkspaceSchema).default([]),
  statuses: z.record(z.string(), EntryStatusSchema),
  todo: z.object({
    expiringCredentials: z.number().int().nonnegative(),
    pendingProposals: z.number().int().nonnegative(),
    openHandovers: z.number().int().nonnegative(),
    abnormalEntries: z.number().int().nonnegative(),
  }),
});
export type CommandIndexResponse = z.infer<typeof CommandIndexResponseSchema>;
