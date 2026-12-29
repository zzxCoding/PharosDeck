import { z } from 'zod';
import { IdSchema } from './common.js';
import { EntryStatusSchema } from './catalog.js';

// 健康状态机阶段：正常 / 复测观察中 / 故障中 / 维护中 / 未知
export const HealthPhaseSchema = z.enum(['healthy', 'degraded', 'down', 'maintenance', 'unknown']);
export type HealthPhase = z.infer<typeof HealthPhaseSchema>;

// 单个心跳条分桶（用于服务卡片 24 格与详情页 30 格趋势展示）
export const HeartbeatSlotSchema = z.object({
  startAt: z.number().int(),
  endAt: z.number().int(),
  status: z.enum(['up', 'degraded', 'down', 'maintenance', 'empty']),
  uptimePct: z.number().nullable(),
  avgLatencyMs: z.number().int().nonnegative().nullable(),
  totalChecks: z.number().int().nonnegative(),
  failedChecks: z.number().int().nonnegative(),
});
export type HeartbeatSlotDto = z.infer<typeof HeartbeatSlotSchema>;

// 响应延迟趋势采样点
export const LatencyPointSchema = z.object({
  checkedAt: z.number().int(),
  latencyMs: z.number().int().nonnegative().nullable(),
  state: EntryStatusSchema.shape.state,
  inMaintenance: z.boolean().default(false),
});
export type LatencyPointDto = z.infer<typeof LatencyPointSchema>;

// 服务卡片摘要所需的健康趋势数据
export const EntryHealthCardSchema = z.object({
  entryId: IdSchema,
  serviceId: IdSchema,
  envId: IdSchema,
  phase: HealthPhaseSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  consecutiveSuccesses: z.number().int().nonnegative(),
  failureThreshold: z.number().int().min(1),
  uptime24h: z.number().nullable(),
  uptime7d: z.number().nullable(),
  uptime30d: z.number().nullable(),
  avgLatency24hMs: z.number().int().nonnegative().nullable(),
  lastCheckedAt: z.number().int().nullable(),
  lastAbnormalAt: z.number().int().nullable(),
  lastError: z.string(),
  certExpiresAt: z.number().int().nullable(),
  certDaysRemaining: z.number().int().nullable(),
  activeIncidentId: IdSchema.nullable(),
  activeMaintenanceId: IdSchema.nullable(),
  activeMaintenanceTitle: z.string().nullable(),
  heartbeat24h: z.array(HeartbeatSlotSchema),
});
export type EntryHealthCardDto = z.infer<typeof EntryHealthCardSchema>;

// 故障状态
export const IncidentStatusSchema = z.enum(['open', 'acknowledged', 'resolved']);
export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

// 故障处理时间线记录
export const IncidentUpdateSchema = z.object({
  id: IdSchema,
  incidentId: IdSchema,
  kind: z.enum(['detected', 'claimed', 'note', 'resolved', 'recovered', 'reopened']),
  message: z.string(),
  actorUserId: IdSchema.nullable(),
  actorDisplayName: z.string(),
  createdAt: z.number().int(),
});
export type IncidentUpdateDto = z.infer<typeof IncidentUpdateSchema>;

// 故障记录详情
export const HealthIncidentSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  serviceId: IdSchema,
  serviceEnvId: IdSchema,
  entryId: IdSchema,
  serviceName: z.string(),
  serviceColor: z.string().default('#366be6'),
  envName: z.string(),
  isProduction: z.boolean().default(false),
  entryLabel: z.string(),
  entryUrl: z.string(),
  status: IncidentStatusSchema,
  triggerState: EntryStatusSchema.shape.state,
  lastError: z.string(),
  failureCount: z.number().int().nonnegative(),
  startedAt: z.number().int(),
  lastFailedAt: z.number().int(),
  resolvedAt: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  claimedByUserId: IdSchema.nullable(),
  claimedByName: z.string().nullable(),
  claimedAt: z.number().int().nullable(),
  resolutionSummary: z.string(),
  updates: z.array(IncidentUpdateSchema).optional(),
});
export type HealthIncidentDto = z.infer<typeof HealthIncidentSchema>;

export const ClaimIncidentRequestSchema = z.object({
  note: z.string().trim().max(500).default(''),
});
export type ClaimIncidentRequest = z.infer<typeof ClaimIncidentRequestSchema>;

export const AddIncidentNoteRequestSchema = z.object({
  message: z.string().trim().min(1, '请填写处理进展说明').max(1000),
});
export type AddIncidentNoteRequest = z.infer<typeof AddIncidentNoteRequestSchema>;

export const ResolveIncidentRequestSchema = z.object({
  resolutionSummary: z.string().trim().max(1000).default(''),
});
export type ResolveIncidentRequest = z.infer<typeof ResolveIncidentRequestSchema>;

// 计划维护窗口
export const MaintenanceScopeSchema = z.enum(['all', 'services']);
export type MaintenanceScope = z.infer<typeof MaintenanceScopeSchema>;

export const MaintenanceStatusSchema = z.enum(['scheduled', 'active', 'completed', 'cancelled']);
export type MaintenanceStatus = z.infer<typeof MaintenanceStatusSchema>;

export const MaintenanceWindowSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  title: z.string(),
  description: z.string(),
  scopeType: MaintenanceScopeSchema,
  serviceIds: z.array(IdSchema),
  serviceNames: z.array(z.string()).default([]),
  envId: IdSchema.nullable(),
  envName: z.string().nullable(),
  startAt: z.number().int(),
  endAt: z.number().int(),
  pauseNotifications: z.boolean(),
  status: MaintenanceStatusSchema,
  createdByUserId: IdSchema.nullable(),
  createdByName: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type MaintenanceWindowDto = z.infer<typeof MaintenanceWindowSchema>;

export const CreateMaintenanceWindowRequestSchema = z.object({
  title: z.string().trim().min(1, '请填写维护窗口标题').max(80),
  description: z.string().trim().max(500).default(''),
  scopeType: MaintenanceScopeSchema.default('all'),
  serviceIds: z.array(IdSchema).max(200).default([]),
  envId: IdSchema.nullable().optional(),
  startAt: z.number().int().positive(),
  endAt: z.number().int().positive(),
  pauseNotifications: z.boolean().default(true),
});
export type CreateMaintenanceWindowRequest = z.infer<typeof CreateMaintenanceWindowRequestSchema>;

export const UpdateMaintenanceWindowRequestSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  scopeType: MaintenanceScopeSchema.optional(),
  serviceIds: z.array(IdSchema).max(200).optional(),
  envId: IdSchema.nullable().optional(),
  startAt: z.number().int().positive().optional(),
  endAt: z.number().int().positive().optional(),
  pauseNotifications: z.boolean().optional(),
  action: z.enum(['finish_now', 'cancel']).optional(),
});
export type UpdateMaintenanceWindowRequest = z.infer<typeof UpdateMaintenanceWindowRequestSchema>;

// 站内通知
export const NotificationKindSchema = z.enum([
  'incident_opened',
  'incident_recovered',
  'incident_claimed',
  'cert_expiring',
  'maintenance_started',
]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NotificationSeveritySchema = z.enum(['critical', 'warning', 'info', 'success']);
export type NotificationSeverity = z.infer<typeof NotificationSeveritySchema>;

export const NotificationDtoSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  kind: NotificationKindSchema,
  severity: NotificationSeveritySchema,
  title: z.string(),
  body: z.string(),
  serviceId: IdSchema.nullable(),
  incidentId: IdSchema.nullable(),
  entryId: IdSchema.nullable(),
  readAt: z.number().int().nullable(),
  createdAt: z.number().int(),
});
export type NotificationDto = z.infer<typeof NotificationDtoSchema>;

// 服务详情页健康趋势完整响应
export const ServiceHealthDetailSchema = z.object({
  serviceId: IdSchema,
  entryId: IdSchema.nullable(),
  window: z.enum(['24h', '7d', '30d']),
  summary: EntryHealthCardSchema.nullable(),
  heartbeatSlots: z.array(HeartbeatSlotSchema),
  latencySeries: z.array(LatencyPointSchema),
  activeIncident: HealthIncidentSchema.nullable(),
  recentIncidents: z.array(HealthIncidentSchema),
  activeMaintenances: z.array(MaintenanceWindowSchema),
});
export type ServiceHealthDetailDto = z.infer<typeof ServiceHealthDetailSchema>;

// 团队健康总览（用于故障中心顶部 KPI 与筛选）
export const TeamHealthOverviewSchema = z.object({
  openIncidents: z.number().int().nonnegative(),
  acknowledgedIncidents: z.number().int().nonnegative(),
  resolvedLast30d: z.number().int().nonnegative(),
  activeMaintenances: z.number().int().nonnegative(),
  expiringCerts: z.number().int().nonnegative(),
  avgUptime24h: z.number().nullable(),
  avgLatency24hMs: z.number().int().nonnegative().nullable(),
  unreadNotifications: z.number().int().nonnegative(),
});
export type TeamHealthOverviewDto = z.infer<typeof TeamHealthOverviewSchema>;

// 测试内网 Webhook 请求
export const TestWebhookRequestSchema = z.object({
  webhookUrl: z.string().trim().min(1, '请先填写内网 Webhook 地址').max(512),
  webhookFormat: z.enum(['generic', 'wecom', 'dingtalk', 'feishu']).default('generic'),
  webhookSecret: z.string().max(256).optional(),
  useSavedSecret: z.boolean().default(false),
});
export type TestWebhookRequest = z.infer<typeof TestWebhookRequestSchema>;
