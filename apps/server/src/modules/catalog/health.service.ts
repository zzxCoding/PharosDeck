import crypto from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  DEFAULT_MONITOR_POLICY,
  MonitorPolicySchema,
  isAbnormalStatus,
  type AddIncidentNoteRequest,
  type ClaimIncidentRequest,
  type CreateMaintenanceWindowRequest,
  type EntryHealthCardDto,
  type EntryStatus,
  type HealthIncidentDto,
  type HealthPhase,
  type HeartbeatSlotDto,
  type IncidentStatus,
  type IncidentUpdateDto,
  type LatencyPointDto,
  type MaintenanceStatus,
  type MaintenanceWindowDto,
  type MonitorPolicy,
  type NotificationDto,
  type NotificationKind,
  type NotificationSeverity,
  type ResolveIncidentRequest,
  type ServiceHealthDetailDto,
  type TeamHealthOverviewDto,
  type TestWebhookRequest,
  type UpdateMaintenanceWindowRequest,
  type WebhookFormat,
} from '@service-router/contracts';
import type { ServerConfig } from '../../config/index.js';
import {
  decryptEnvelope,
  encryptEnvelope,
  generateId,
  type EncryptedEnvelope,
  type MasterKeyRing,
} from '../../crypto/index.js';
import type { AppDatabase } from '../../db/database.js';
import { badRequestError, forbiddenError, notFoundError } from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AuthContext, IdentityService } from '../identity/identity.service.js';
import {
  isExplicitLoopbackHost,
  isForbiddenProbeAddress,
  isLoopbackAddress,
  isPrivateAddress,
} from './entry-status.js';
import {
  resolveMemberServiceAccessScope,
  type MemberServiceAccessScope,
} from './service-access.js';

const MONITOR_SETTING_PREFIX = 'entry_monitor:';
// 分层保留策略：原始探测 7 天，小时聚合 90 天，每日聚合 365 天，故障记录长期保留。
const RAW_HISTORY_RETENTION_MS = 7 * 86_400_000;
const HOURLY_RETENTION_MS = 90 * 86_400_000;
const DAILY_RETENTION_MS = 365 * 86_400_000;
const PRUNE_INTERVAL_MS = 30 * 60_000;
const CERT_NOTIFY_COOLDOWN_MS = 86_400_000;
const HEALTH_CACHE_TTL_MS = 30_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface StoredMonitorPolicy {
  enabled: boolean;
  intervalMinutes: number;
  failureThreshold?: number;
  recoveryThreshold?: number;
  certExpiryWarnDays?: number;
  webhookEnabled?: boolean;
  webhookUrl?: string;
  webhookFormat?: WebhookFormat;
  webhookSecretEnvelope?: EncryptedEnvelope | null;
}

interface EntryContextRow {
  entry_id: string;
  team_id: string;
  service_id: string;
  service_env_id: string;
  env_id: string;
  service_name: string;
  service_color: string;
  owner_membership_id: string | null;
  env_name: string;
  is_production: number;
  entry_label: string;
  entry_url: string;
}

interface EntryHealthStateRow {
  entry_id: string;
  team_id: string;
  service_id: string;
  service_env_id: string;
  entry_url: string;
  health_phase: HealthPhase;
  consecutive_failures: number;
  consecutive_successes: number;
  last_state: EntryStatus['state'];
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_error: string;
  last_checked_at: number;
  last_abnormal_at: number | null;
  cert_expires_at: number | null;
  cert_days_remaining: number | null;
  cert_last_notified_at: number | null;
  active_incident_id: string | null;
  updated_at: number;
}

interface ProbeHistoryRow {
  entry_id: string;
  state: EntryStatus['state'];
  latency_ms: number | null;
  in_maintenance: number;
  checked_at: number;
}

interface ProbeRollupRow {
  entry_id: string;
  bucket_start: number;
  service_id: string;
  total_checks: number;
  up_checks: number;
  failed_checks: number;
  maint_checks: number;
  latency_sum: number;
  latency_count: number;
}

interface IncidentRow {
  id: string;
  team_id: string;
  service_id: string;
  service_env_id: string;
  entry_id: string;
  service_name_snapshot: string;
  service_color?: string | null;
  env_name_snapshot: string;
  is_production_snapshot: number;
  entry_label_snapshot: string;
  entry_url_snapshot: string;
  status: IncidentStatus;
  trigger_state: EntryStatus['state'];
  last_error: string;
  failure_count: number;
  started_at: number;
  last_failed_at: number;
  resolved_at: number | null;
  duration_ms: number;
  claimed_by_user_id: string | null;
  claimed_by_name: string | null;
  claimed_at: number | null;
  resolution_summary: string;
  created_at: number;
  updated_at: number;
}

interface IncidentUpdateRow {
  id: string;
  incident_id: string;
  kind: IncidentUpdateDto['kind'];
  message: string;
  actor_user_id: string | null;
  actor_display_name: string;
  created_at: number;
}

interface MaintenanceRow {
  id: string;
  team_id: string;
  title: string;
  description: string;
  scope_type: 'all' | 'services';
  service_ids_json: string;
  env_id: string | null;
  env_name?: string | null;
  start_at: number;
  end_at: number;
  pause_notifications: number;
  status: MaintenanceStatus;
  created_by_user_id: string | null;
  created_by_name: string;
  created_at: number;
  updated_at: number;
}

interface NotificationRow {
  id: string;
  team_id: string;
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  body: string;
  service_id: string | null;
  incident_id: string | null;
  entry_id: string | null;
  read_at: number | null;
  created_at: number;
}

export interface WebhookEventPayload {
  event: NotificationKind | 'test';
  severity: NotificationSeverity;
  teamId: string;
  teamName: string;
  title: string;
  body: string;
  serviceName?: string;
  envName?: string;
  entryUrl?: string;
  incidentId?: string;
  durationMs?: number;
  certDaysRemaining?: number | null;
  timestamp: number;
}

interface TeamHealthCacheEntry {
  builtAt: number;
  allCards: Map<string, EntryHealthCardDto>;
  openIncidentServiceIds: string[];
  activeMaintenances: MaintenanceRow[];
}

function isUpProbeState(state: EntryStatus['state']): boolean {
  return state === 'reachable' || state === 'redirect' || state === 'auth';
}

function isTrackableProbeState(state: EntryStatus['state']): boolean {
  return isUpProbeState(state) || isAbnormalStatus(state);
}

function safeJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function formatDurationZh(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  if (hours < 24) return remMin > 0 ? `${hours} 小时 ${remMin} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function computeEffectiveMaintenanceStatus(
  row: Pick<MaintenanceRow, 'status' | 'start_at' | 'end_at'>,
  now: number,
): MaintenanceStatus {
  if (row.status === 'cancelled' || row.status === 'completed') return row.status;
  if (now >= row.end_at) return 'completed';
  if (now >= row.start_at && now < row.end_at) return 'active';
  return 'scheduled';
}

function maintenanceCoversTarget(
  row: Pick<MaintenanceRow, 'scope_type' | 'service_ids_json' | 'env_id'>,
  serviceId: string,
  envId: string,
): boolean {
  if (row.env_id && row.env_id !== envId) return false;
  if (row.scope_type === 'all') return true;
  const ids = safeJsonArray(row.service_ids_json);
  return ids.includes(serviceId);
}

function isMaintenanceVisibleForScope(
  row: Pick<MaintenanceRow, 'scope_type' | 'service_ids_json'>,
  scope: MemberServiceAccessScope,
): boolean {
  if (scope.unrestricted || row.scope_type === 'all') return true;
  const ids = safeJsonArray(row.service_ids_json);
  return ids.some((id) => scope.allowedServiceIds.has(id));
}

function buildHeartbeatSlotsFromRaw(
  rows: ProbeHistoryRow[],
  windowStart: number,
  windowEnd: number,
  slotCount: number,
): HeartbeatSlotDto[] {
  const span = Math.max(1, windowEnd - windowStart);
  const step = span / slotCount;
  const buckets = Array.from({ length: slotCount }, (_, i) => ({
    startAt: Math.round(windowStart + i * step),
    endAt: Math.round(windowStart + (i + 1) * step),
    totalChecks: 0,
    upChecks: 0,
    failedChecks: 0,
    maintChecks: 0,
    latencySum: 0,
    latencyCount: 0,
  }));

  for (const r of rows) {
    if (r.checked_at < windowStart || r.checked_at > windowEnd) continue;
    if (!isTrackableProbeState(r.state)) continue;
    const idx = Math.min(slotCount - 1, Math.max(0, Math.floor((r.checked_at - windowStart) / step)));
    const b = buckets[idx]!;
    b.totalChecks++;
    if (r.in_maintenance === 1) {
      b.maintChecks++;
    } else if (isUpProbeState(r.state)) {
      b.upChecks++;
    } else {
      b.failedChecks++;
    }
    if (r.latency_ms !== null && r.latency_ms >= 0) {
      b.latencySum += r.latency_ms;
      b.latencyCount++;
    }
  }

  return buckets.map(finalizeHeartbeatBucket);
}

function buildHeartbeatSlotsFromRollups(
  rows: ProbeRollupRow[],
  windowStart: number,
  windowEnd: number,
  slotCount: number,
): HeartbeatSlotDto[] {
  const span = Math.max(1, windowEnd - windowStart);
  const step = span / slotCount;
  const buckets = Array.from({ length: slotCount }, (_, i) => ({
    startAt: Math.round(windowStart + i * step),
    endAt: Math.round(windowStart + (i + 1) * step),
    totalChecks: 0,
    upChecks: 0,
    failedChecks: 0,
    maintChecks: 0,
    latencySum: 0,
    latencyCount: 0,
  }));

  for (const r of rows) {
    // 将小时桶中心点映射至对应展示槽位，避免边界偏移
    const mid = r.bucket_start + HOUR_MS / 2;
    if (r.bucket_start + HOUR_MS < windowStart || r.bucket_start > windowEnd) continue;
    const clamped = Math.min(windowEnd, Math.max(windowStart, mid));
    const idx = Math.min(slotCount - 1, Math.max(0, Math.floor((clamped - windowStart) / step)));
    const b = buckets[idx]!;
    b.totalChecks += r.total_checks;
    b.upChecks += r.up_checks;
    b.failedChecks += r.failed_checks;
    b.maintChecks += r.maint_checks;
    b.latencySum += r.latency_sum;
    b.latencyCount += r.latency_count;
  }

  return buckets.map(finalizeHeartbeatBucket);
}

function finalizeHeartbeatBucket(b: {
  startAt: number;
  endAt: number;
  totalChecks: number;
  upChecks: number;
  failedChecks: number;
  maintChecks: number;
  latencySum: number;
  latencyCount: number;
}): HeartbeatSlotDto {
  if (b.totalChecks === 0) {
    return {
      startAt: b.startAt,
      endAt: b.endAt,
      status: 'empty',
      uptimePct: null,
      avgLatencyMs: null,
      totalChecks: 0,
      failedChecks: 0,
    };
  }
  const nonMaint = b.upChecks + b.failedChecks;
  let status: HeartbeatSlotDto['status'];
  if (nonMaint === 0 && b.maintChecks > 0) {
    status = 'maintenance';
  } else if (b.failedChecks === 0) {
    status = 'up';
  } else if (b.upChecks === 0 || b.failedChecks >= nonMaint * 0.5) {
    status = 'down';
  } else {
    status = 'degraded';
  }
  const uptimePct = nonMaint > 0 ? Math.round((b.upChecks / nonMaint) * 10000) / 100 : null;
  const avgLatencyMs = b.latencyCount > 0 ? Math.round(b.latencySum / b.latencyCount) : null;
  return {
    startAt: b.startAt,
    endAt: b.endAt,
    status,
    uptimePct,
    avgLatencyMs,
    totalChecks: b.totalChecks,
    failedChecks: b.failedChecks,
  };
}

function computeUptimeStatsFromRollups(
  rows: ProbeRollupRow[],
  sinceBucketStart: number,
): { uptime: number | null; avgLatencyMs: number | null } {
  let up = 0;
  let failed = 0;
  let latSum = 0;
  let latCount = 0;
  for (const r of rows) {
    if (r.bucket_start < sinceBucketStart) continue;
    up += r.up_checks;
    failed += r.failed_checks;
    latSum += r.latency_sum;
    latCount += r.latency_count;
  }
  const total = up + failed;
  return {
    uptime: total > 0 ? Math.round((up / total) * 10000) / 100 : null,
    avgLatencyMs: latCount > 0 ? Math.round(latSum / latCount) : null,
  };
}

export class HealthService {
  private readonly lastPrunedByTeam = new Map<string, number>();
  private readonly teamCardsCache = new Map<string, TeamHealthCacheEntry>();

  constructor(
    private readonly appDb: AppDatabase,
    private readonly keyRing: MasterKeyRing,
    private readonly config: ServerConfig,
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
  ) {}

  static monitorSettingKey(teamId: string): string {
    return MONITOR_SETTING_PREFIX + teamId;
  }

  invalidateTeamCache(teamId?: string): void {
    if (teamId) this.teamCardsCache.delete(teamId);
    else this.teamCardsCache.clear();
  }

  private getRawStoredPolicy(teamId: string): StoredMonitorPolicy | null {
    const raw = this.appDb.getPlatformSetting<StoredMonitorPolicy>(
      HealthService.monitorSettingKey(teamId),
    );
    return raw && typeof raw === 'object' ? raw : null;
  }

  getMonitorPolicy(teamId: string): MonitorPolicy {
    const raw = this.getRawStoredPolicy(teamId);
    if (!raw) return { ...DEFAULT_MONITOR_POLICY };
    const parsed = MonitorPolicySchema.safeParse({
      enabled: raw.enabled,
      intervalMinutes: raw.intervalMinutes,
      failureThreshold: raw.failureThreshold,
      recoveryThreshold: raw.recoveryThreshold,
      certExpiryWarnDays: raw.certExpiryWarnDays,
      webhookEnabled: raw.webhookEnabled,
      webhookUrl: raw.webhookUrl,
      webhookFormat: raw.webhookFormat,
      hasWebhookSecret: Boolean(raw.webhookSecretEnvelope),
    });
    if (!parsed.success) {
      return { ...DEFAULT_MONITOR_POLICY };
    }
    return {
      ...parsed.data,
      webhookSecret: undefined,
      clearWebhookSecret: undefined,
      hasWebhookSecret: Boolean(raw.webhookSecretEnvelope),
    };
  }

  private decryptTeamWebhookSecret(teamId: string, stored: StoredMonitorPolicy | null): string | null {
    if (!stored?.webhookSecretEnvelope) return null;
    try {
      return decryptEnvelope(
        this.keyRing,
        {
          formatVersion: 1,
          purpose: 'webhook_secret',
          scopeId: teamId,
          objectId: 'monitor_webhook',
          recordVersion: 1,
        },
        stored.webhookSecretEnvelope,
      );
    } catch {
      return null;
    }
  }

  validateWebhookUrlFormat(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw badRequestError('Webhook 地址格式无效，请填写完整的 http(s) URL', 'INVALID_WEBHOOK_URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw badRequestError('Webhook 仅支持 http 或 https 协议', 'INVALID_WEBHOOK_PROTOCOL');
    }
    if (parsed.username || parsed.password) {
      throw badRequestError('Webhook 地址禁止内嵌用户名或密码', 'WEBHOOK_CREDENTIALS_FORBIDDEN');
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host) {
      throw badRequestError('Webhook 主机名不能为空', 'INVALID_WEBHOOK_HOST');
    }
    if (isIP(host) && isForbiddenProbeAddress(host)) {
      throw badRequestError('禁止向云元数据、链路本地或保留地址发送 Webhook', 'WEBHOOK_HOST_FORBIDDEN');
    }
    return parsed;
  }

  saveMonitorPolicy(
    ctx: AuthContext,
    teamId: string,
    input: MonitorPolicy,
    requestId: string,
  ): MonitorPolicy {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.getRawStoredPolicy(teamId);

    const webhookUrl = input.webhookUrl.trim();
    if (input.webhookEnabled && !webhookUrl) {
      throw badRequestError('开启 Webhook 通知前请填写有效的内网回调地址', 'WEBHOOK_URL_REQUIRED');
    }
    if (webhookUrl) {
      this.validateWebhookUrlFormat(webhookUrl);
    }

    let webhookSecretEnvelope: EncryptedEnvelope | null = existing?.webhookSecretEnvelope ?? null;
    if (input.clearWebhookSecret) {
      webhookSecretEnvelope = null;
    } else if (typeof input.webhookSecret === 'string' && input.webhookSecret.trim().length > 0) {
      webhookSecretEnvelope = encryptEnvelope(
        this.keyRing,
        {
          formatVersion: 1,
          purpose: 'webhook_secret',
          scopeId: teamId,
          objectId: 'monitor_webhook',
          recordVersion: 1,
        },
        input.webhookSecret.trim(),
      );
    }

    const stored: StoredMonitorPolicy = {
      enabled: input.enabled,
      intervalMinutes: input.intervalMinutes,
      failureThreshold: input.failureThreshold,
      recoveryThreshold: input.recoveryThreshold,
      certExpiryWarnDays: input.certExpiryWarnDays,
      webhookEnabled: input.webhookEnabled,
      webhookUrl,
      webhookFormat: input.webhookFormat,
      webhookSecretEnvelope,
    };

    this.appDb.setPlatformSetting(HealthService.monitorSettingKey(teamId), stored, ctx.user.id);
    this.invalidateTeamCache(teamId);
    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'monitor.policy.update',
      objectType: 'team',
      objectId: teamId,
      objectLabel: stored.enabled
        ? `每 ${stored.intervalMinutes} 分钟 · 连续 ${stored.failureThreshold} 次失败告警 / ${stored.recoveryThreshold} 次恢复${stored.webhookEnabled ? ' · 已启用 Webhook' : ''}`
        : '关闭自动检测',
      result: 'success',
    });

    return this.getMonitorPolicy(teamId);
  }

  // 当入口改址或归档时在同一事务中自动结束其关联的进行中故障，避免残留无法恢复的旧故障
  closeActiveIncidentsForEntry(
    teamId: string,
    entryId: string,
    reason: string,
    actorUserId: string | null,
    actorDisplayName: string,
    now = Date.now(),
  ): void {
    const activeRows = this.appDb.db
      .prepare(
        `SELECT id, started_at FROM health_incidents
         WHERE team_id = ? AND entry_id = ? AND status IN ('open', 'acknowledged')`,
      )
      .all(teamId, entryId) as Array<{ id: string; started_at: number }>;

    const resolveInc = this.appDb.db.prepare(
      `UPDATE health_incidents
       SET status = 'resolved', resolved_at = ?, duration_ms = ?,
           resolution_summary = CASE WHEN resolution_summary = '' THEN ? ELSE resolution_summary END,
           updated_at = ?
       WHERE id = ?`,
    );
    const insertUpd = this.appDb.db.prepare(
      `INSERT INTO incident_updates (
         id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
       ) VALUES (?, ?, ?, 'resolved', ?, ?, ?, ?)`,
    );

    for (const row of activeRows) {
      const durationMs = Math.max(0, now - row.started_at);
      resolveInc.run(now, durationMs, reason, now, row.id);
      insertUpd.run(
        generateId('iup'),
        row.id,
        teamId,
        reason,
        actorUserId,
        actorDisplayName,
        now,
      );
    }

    this.appDb.db
      .prepare(
        `UPDATE entry_health_states
         SET active_incident_id = NULL,
             consecutive_failures = 0,
             consecutive_successes = 0,
             health_phase = 'unknown',
             updated_at = ?
         WHERE team_id = ? AND entry_id = ?`,
      )
      .run(now, teamId, entryId);

    this.invalidateTeamCache(teamId);
  }

  closeActiveIncidentsForService(
    teamId: string,
    serviceId: string,
    reason: string,
    actorUserId: string | null,
    actorDisplayName: string,
    now = Date.now(),
  ): void {
    const entries = this.appDb.db
      .prepare(
        `SELECT en.id FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         WHERE en.team_id = ? AND se.service_id = ?`,
      )
      .all(teamId, serviceId) as Array<{ id: string }>;
    for (const e of entries) {
      this.closeActiveIncidentsForEntry(teamId, e.id, reason, actorUserId, actorDisplayName, now);
    }
  }

  // 加载入口最新健康缓存（用于服务重启后恢复快照）
  loadLatestHealthySnapshotRows(teamId: string): Array<{
    entryId: string;
    url: string;
    status: EntryStatus;
  }> {
    const rows = this.appDb.db
      .prepare(
        `SELECT s.entry_id, s.entry_url, s.last_state, s.last_http_status, s.last_latency_ms,
                s.last_error, s.last_checked_at, s.cert_expires_at, s.cert_days_remaining
         FROM entry_health_states s
         JOIN entries en ON en.id = s.entry_id AND en.team_id = s.team_id
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services svc ON svc.id = se.service_id AND svc.team_id = s.team_id
         WHERE s.team_id = ? AND en.archived_at IS NULL AND svc.archived_at IS NULL
           AND en.url = s.entry_url`,
      )
      .all(teamId) as Array<{
      entry_id: string;
      entry_url: string;
      last_state: EntryStatus['state'];
      last_http_status: number | null;
      last_latency_ms: number | null;
      last_error: string;
      last_checked_at: number;
      cert_expires_at: number | null;
      cert_days_remaining: number | null;
    }>;

    return rows.map((r) => ({
      entryId: r.entry_id,
      url: r.entry_url,
      status: {
        state: r.last_state,
        httpStatus: r.last_http_status,
        latencyMs: r.last_latency_ms,
        checkedAt: r.last_checked_at,
        ...(r.cert_expires_at !== null
          ? { certExpiresAt: r.cert_expires_at, certDaysRemaining: r.cert_days_remaining }
          : {}),
        ...(r.last_error ? { errorMessage: r.last_error } : {}),
      },
    }));
  }

  private getEntryContext(teamId: string, entryId: string): EntryContextRow | null {
    const row = this.appDb.db
      .prepare(
        `SELECT en.id AS entry_id, en.team_id, s.id AS service_id, se.id AS service_env_id,
                se.env_id, s.name AS service_name, s.color AS service_color,
                s.owner_membership_id, env.name AS env_name, env.is_production,
                en.label AS entry_label, en.url AS entry_url
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id AND se.team_id = en.team_id
         JOIN services s ON s.id = se.service_id AND s.team_id = en.team_id
         JOIN environments env ON env.id = se.env_id AND env.team_id = en.team_id
         WHERE en.team_id = ? AND en.id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL`,
      )
      .get(teamId, entryId) as EntryContextRow | undefined;
    return row ?? null;
  }

  private findActiveMaintenancesForTeam(teamId: string, now: number): MaintenanceRow[] {
    return this.appDb.db
      .prepare(
        `SELECT mw.*, env.name AS env_name
         FROM maintenance_windows mw
         LEFT JOIN environments env ON env.id = mw.env_id
         WHERE mw.team_id = ? AND mw.status IN ('scheduled', 'active')
           AND mw.start_at <= ? AND mw.end_at > ?
         ORDER BY mw.start_at ASC`,
      )
      .all(teamId, now, now) as unknown as MaintenanceRow[];
  }

  private getServiceNotificationRecipients(
    teamId: string,
    serviceId: string,
    ownerMembershipId: string | null,
  ): string[] {
    const userIds = new Set<string>();

    if (ownerMembershipId) {
      const owner = this.appDb.db
        .prepare(
          `SELECT user_id FROM team_memberships
           WHERE id = ? AND team_id = ? AND status = 'active'`,
        )
        .get(ownerMembershipId, teamId) as { user_id: string } | undefined;
      if (owner) userIds.add(owner.user_id);
    }

    const managers = this.appDb.db
      .prepare(
        `SELECT DISTINCT tm.user_id, tm.id AS membership_id, tm.service_access_mode
         FROM team_memberships tm
         JOIN team_member_roles r ON r.membership_id = tm.id
         WHERE tm.team_id = ? AND tm.status = 'active'
           AND r.role IN ('grant_manager', 'directory_maintainer')`,
      )
      .all(teamId) as Array<{
      user_id: string;
      membership_id: string;
      service_access_mode: 'all' | 'selected';
    }>;

    const accessCheck = this.appDb.db.prepare(
      `SELECT 1 FROM member_service_access
       WHERE membership_id = ? AND team_id = ? AND service_id = ?`,
    );

    for (const m of managers) {
      if (m.service_access_mode === 'all') {
        userIds.add(m.user_id);
      } else if (accessCheck.get(m.membership_id, teamId, serviceId)) {
        userIds.add(m.user_id);
      }
    }

    return Array.from(userIds);
  }

  private insertNotifications(params: {
    teamId: string;
    userIds: string[];
    kind: NotificationKind;
    severity: NotificationSeverity;
    title: string;
    body: string;
    serviceId?: string | null;
    incidentId?: string | null;
    entryId?: string | null;
    now: number;
  }): void {
    if (!params.userIds.length) return;
    const stmt = this.appDb.db.prepare(
      `INSERT INTO notifications (
         id, team_id, user_id, kind, severity, title, body,
         service_id, incident_id, entry_id, read_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    for (const uid of params.userIds) {
      stmt.run(
        generateId('ntf'),
        params.teamId,
        uid,
        params.kind,
        params.severity,
        params.title,
        params.body,
        params.serviceId ?? null,
        params.incidentId ?? null,
        params.entryId ?? null,
        params.now,
      );
    }
  }

  private maybePruneHistory(teamId: string, now: number): void {
    const last = this.lastPrunedByTeam.get(teamId) ?? 0;
    if (now - last < PRUNE_INTERVAL_MS) return;
    this.lastPrunedByTeam.set(teamId, now);
    try {
      this.appDb.db
        .prepare('DELETE FROM entry_probe_history WHERE team_id = ? AND checked_at < ?')
        .run(teamId, now - RAW_HISTORY_RETENTION_MS);
      this.appDb.db
        .prepare('DELETE FROM entry_probe_hourly WHERE team_id = ? AND bucket_start < ?')
        .run(teamId, now - HOURLY_RETENTION_MS);
      this.appDb.db
        .prepare('DELETE FROM entry_probe_daily WHERE team_id = ? AND day_start < ?')
        .run(teamId, now - DAILY_RETENTION_MS);
    } catch {
      // 忽略清理异常，不影响探测主流程
    }
  }

  // 核心智能异常判定状态机：连续失败阈值触发、持续故障合并、连续成功恢复、维护窗口暂停通知、HTTPS 证书预警 + 增量小时/日聚合
  recordProbeResult(teamId: string, entryId: string, status: EntryStatus): void {
    if (this.appDb.isRecoveryMode()) return;
    const entryCtx = this.getEntryContext(teamId, entryId);
    if (!entryCtx) return;

    const now = status.checkedAt || Date.now();
    const policy = this.getMonitorPolicy(teamId);
    const activeMaints = this.findActiveMaintenancesForTeam(teamId, now).filter((mw) =>
      maintenanceCoversTarget(mw, entryCtx.service_id, entryCtx.env_id),
    );
    const inMaintenance = activeMaints.length > 0;
    const suppressNotifications = activeMaints.some((mw) => mw.pause_notifications === 1);
    const errorMessage = (status.errorMessage ?? '').slice(0, 240);

    const webhooksToSend: WebhookEventPayload[] = [];
    let incidentMembershipChanged = false;
    const teamRow = this.appDb.db
      .prepare('SELECT name FROM teams WHERE id = ?')
      .get(teamId) as { name: string } | undefined;
    const teamName = teamRow?.name ?? teamId;

    this.appDb.transaction(() => {
      const abnormal = isAbnormalStatus(status.state);
      const up = isUpProbeState(status.state);

      if (isTrackableProbeState(status.state)) {
        this.appDb.db
          .prepare(
            `INSERT INTO entry_probe_history (
               id, team_id, service_id, service_env_id, entry_id,
               state, http_status, latency_ms, error_message,
               cert_expires_at, cert_days_remaining, in_maintenance, checked_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            generateId('prb'),
            teamId,
            entryCtx.service_id,
            entryCtx.service_env_id,
            entryId,
            status.state,
            status.httpStatus,
            status.latencyMs,
            errorMessage,
            status.certExpiresAt ?? null,
            status.certDaysRemaining ?? null,
            inMaintenance ? 1 : 0,
            now,
          );

        // O(1) 增量更新小时与每日聚合表，彻底避免首页监控快照全表扫描原始历史
        const hourBucket = Math.floor(now / HOUR_MS) * HOUR_MS;
        const dayBucket = Math.floor(now / DAY_MS) * DAY_MS;
        const upInc = !inMaintenance && up ? 1 : 0;
        const failInc = !inMaintenance && abnormal ? 1 : 0;
        const maintInc = inMaintenance ? 1 : 0;
        const latVal = up && status.latencyMs !== null && status.latencyMs >= 0 ? status.latencyMs : 0;
        const latCnt = up && status.latencyMs !== null && status.latencyMs >= 0 ? 1 : 0;

        this.appDb.db
          .prepare(
            `INSERT INTO entry_probe_hourly (
               entry_id, bucket_start, team_id, service_id,
               total_checks, up_checks, failed_checks, maint_checks, latency_sum, latency_count
             ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(entry_id, bucket_start) DO UPDATE SET
               service_id = excluded.service_id,
               total_checks = total_checks + 1,
               up_checks = up_checks + excluded.up_checks,
               failed_checks = failed_checks + excluded.failed_checks,
               maint_checks = maint_checks + excluded.maint_checks,
               latency_sum = latency_sum + excluded.latency_sum,
               latency_count = latency_count + excluded.latency_count`,
          )
          .run(entryId, hourBucket, teamId, entryCtx.service_id, upInc, failInc, maintInc, latVal, latCnt);

        this.appDb.db
          .prepare(
            `INSERT INTO entry_probe_daily (
               entry_id, day_start, team_id, service_id,
               total_checks, up_checks, failed_checks, maint_checks, latency_sum, latency_count
             ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(entry_id, day_start) DO UPDATE SET
               service_id = excluded.service_id,
               total_checks = total_checks + 1,
               up_checks = up_checks + excluded.up_checks,
               failed_checks = failed_checks + excluded.failed_checks,
               maint_checks = maint_checks + excluded.maint_checks,
               latency_sum = latency_sum + excluded.latency_sum,
               latency_count = latency_count + excluded.latency_count`,
          )
          .run(entryId, dayBucket, teamId, entryCtx.service_id, upInc, failInc, maintInc, latVal, latCnt);
      }

      const prev = this.appDb.db
        .prepare('SELECT * FROM entry_health_states WHERE entry_id = ?')
        .get(entryId) as EntryHealthStateRow | undefined;

      // 兜底防御：若入口地址已变化且残留未关闭的旧故障，自动结单以免产生悬挂故障
      const sameUrl = prev && prev.entry_url === entryCtx.entry_url;
      if (prev && !sameUrl && prev.active_incident_id) {
        this.closeActiveIncidentsForEntry(
          teamId,
          entryId,
          '入口地址变更，旧地址关联故障已自动结束',
          null,
          '系统巡检',
          now,
        );
        incidentMembershipChanged = true;
      }

      let consecutiveFailures = sameUrl ? prev.consecutive_failures : 0;
      let consecutiveSuccesses = sameUrl ? prev.consecutive_successes : 0;
      let lastAbnormalAt = sameUrl ? prev.last_abnormal_at : null;
      let certExpiresAt =
        status.certExpiresAt !== undefined && status.certExpiresAt !== null
          ? status.certExpiresAt
          : sameUrl
            ? prev.cert_expires_at
            : null;
      let certDaysRemaining =
        status.certDaysRemaining !== undefined && status.certDaysRemaining !== null
          ? status.certDaysRemaining
          : certExpiresAt !== null
            ? Math.floor((certExpiresAt - now) / DAY_MS)
            : null;
      let certLastNotifiedAt = sameUrl ? prev.cert_last_notified_at : null;
      let activeIncidentId = sameUrl ? prev.active_incident_id : null;
      let healthPhase: HealthPhase = sameUrl ? prev.health_phase : 'unknown';

      let activeIncident: IncidentRow | undefined;
      if (activeIncidentId) {
        activeIncident = this.appDb.db
          .prepare(
            `SELECT * FROM health_incidents
             WHERE id = ? AND team_id = ? AND status IN ('open', 'acknowledged')`,
          )
          .get(activeIncidentId, teamId) as IncidentRow | undefined;
        if (!activeIncident) activeIncidentId = null;
      }

      if (abnormal) {
        consecutiveFailures += 1;
        consecutiveSuccesses = 0;
        lastAbnormalAt = now;

        if (suppressNotifications) {
          healthPhase = 'maintenance';
          if (activeIncident) {
            this.appDb.db
              .prepare(
                `UPDATE health_incidents
                 SET failure_count = failure_count + 1, last_failed_at = ?, last_error = ?,
                     trigger_state = ?, duration_ms = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                now,
                errorMessage || activeIncident.last_error,
                status.state,
                Math.max(0, now - activeIncident.started_at),
                now,
                activeIncident.id,
              );
          }
        } else if (consecutiveFailures < policy.failureThreshold) {
          healthPhase = activeIncident ? 'down' : 'degraded';
          if (activeIncident) {
            this.appDb.db
              .prepare(
                `UPDATE health_incidents
                 SET failure_count = failure_count + 1, last_failed_at = ?, last_error = ?,
                     trigger_state = ?, duration_ms = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                now,
                errorMessage || activeIncident.last_error,
                status.state,
                Math.max(0, now - activeIncident.started_at),
                now,
                activeIncident.id,
              );
          }
        } else {
          healthPhase = 'down';
          if (activeIncident) {
            this.appDb.db
              .prepare(
                `UPDATE health_incidents
                 SET failure_count = failure_count + 1, last_failed_at = ?, last_error = ?,
                     trigger_state = ?, duration_ms = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                now,
                errorMessage || activeIncident.last_error,
                status.state,
                Math.max(0, now - activeIncident.started_at),
                now,
                activeIncident.id,
              );
          } else {
            const recentFails = this.appDb.db
              .prepare(
                `SELECT checked_at FROM entry_probe_history
                 WHERE entry_id = ? ORDER BY checked_at DESC LIMIT ?`,
              )
              .all(entryId, policy.failureThreshold) as Array<{ checked_at: number }>;
            const startedAt =
              recentFails.length > 0
                ? recentFails[recentFails.length - 1]!.checked_at
                : now;
            const incId = generateId('inc');
            const summaryErr = errorMessage || `探测状态异常（${status.state}）`;
            this.appDb.db
              .prepare(
                `INSERT INTO health_incidents (
                   id, team_id, service_id, service_env_id, entry_id,
                   service_name_snapshot, env_name_snapshot, is_production_snapshot,
                   entry_label_snapshot, entry_url_snapshot, status, trigger_state,
                   last_error, failure_count, started_at, last_failed_at,
                   resolved_at, duration_ms, claimed_by_user_id, claimed_by_name,
                   claimed_at, resolution_summary, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, '', ?, ?)`,
              )
              .run(
                incId,
                teamId,
                entryCtx.service_id,
                entryCtx.service_env_id,
                entryId,
                entryCtx.service_name,
                entryCtx.env_name,
                entryCtx.is_production,
                entryCtx.entry_label,
                entryCtx.entry_url,
                status.state,
                summaryErr,
                consecutiveFailures,
                startedAt,
                now,
                Math.max(0, now - startedAt),
                now,
                now,
              );

            this.appDb.db
              .prepare(
                `INSERT INTO incident_updates (
                   id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
                 ) VALUES (?, ?, ?, 'detected', ?, NULL, '系统巡检', ?)`,
              )
              .run(
                generateId('iup'),
                incId,
                teamId,
                `连续 ${consecutiveFailures} 次检测异常，已触发故障告警：${summaryErr}`,
                now,
              );

            activeIncidentId = incId;
            incidentMembershipChanged = true;
            const recipients = this.getServiceNotificationRecipients(
              teamId,
              entryCtx.service_id,
              entryCtx.owner_membership_id,
            );
            const title = `【故障告警】${entryCtx.service_name} · ${entryCtx.env_name}环境`;
            const body = `入口「${entryCtx.entry_label}」连续 ${consecutiveFailures} 次探测失败（${summaryErr}），请及时排查。`;
            this.insertNotifications({
              teamId,
              userIds: recipients,
              kind: 'incident_opened',
              severity: entryCtx.is_production ? 'critical' : 'warning',
              title,
              body,
              serviceId: entryCtx.service_id,
              incidentId: incId,
              entryId,
              now,
            });
            webhooksToSend.push({
              event: 'incident_opened',
              severity: entryCtx.is_production ? 'critical' : 'warning',
              teamId,
              teamName,
              title,
              body,
              serviceName: entryCtx.service_name,
              envName: entryCtx.env_name,
              entryUrl: entryCtx.entry_url,
              incidentId: incId,
              timestamp: now,
            });
          }
        }
      } else if (up) {
        consecutiveSuccesses += 1;
        consecutiveFailures = 0;

        if (activeIncident) {
          if (consecutiveSuccesses >= policy.recoveryThreshold) {
            const durationMs = Math.max(0, now - activeIncident.started_at);
            this.appDb.db
              .prepare(
                `UPDATE health_incidents
                 SET status = 'resolved', resolved_at = ?, duration_ms = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(now, durationMs, now, activeIncident.id);

            this.appDb.db
              .prepare(
                `INSERT INTO incident_updates (
                   id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
                 ) VALUES (?, ?, ?, 'recovered', ?, NULL, '系统巡检', ?)`,
              )
              .run(
                generateId('iup'),
                activeIncident.id,
                teamId,
                `连续 ${consecutiveSuccesses} 次探测正常，服务已自动恢复（故障持续 ${formatDurationZh(durationMs)}）`,
                now,
              );

            activeIncidentId = null;
            incidentMembershipChanged = true;
            healthPhase = inMaintenance ? 'maintenance' : 'healthy';

            if (!suppressNotifications) {
              const recipients = this.getServiceNotificationRecipients(
                teamId,
                entryCtx.service_id,
                entryCtx.owner_membership_id,
              );
              const title = `【故障恢复】${entryCtx.service_name} · ${entryCtx.env_name}环境`;
              const body = `入口「${entryCtx.entry_label}」已恢复正常，本次异常持续 ${formatDurationZh(durationMs)}。`;
              this.insertNotifications({
                teamId,
                userIds: recipients,
                kind: 'incident_recovered',
                severity: 'success',
                title,
                body,
                serviceId: entryCtx.service_id,
                incidentId: activeIncident.id,
                entryId,
                now,
              });
              webhooksToSend.push({
                event: 'incident_recovered',
                severity: 'success',
                teamId,
                teamName,
                title,
                body,
                serviceName: entryCtx.service_name,
                envName: entryCtx.env_name,
                entryUrl: entryCtx.entry_url,
                incidentId: activeIncident.id,
                durationMs,
                timestamp: now,
              });
            }
          } else {
            healthPhase = inMaintenance ? 'maintenance' : 'degraded';
          }
        } else {
          healthPhase = inMaintenance ? 'maintenance' : 'healthy';
        }
      } else if (inMaintenance) {
        healthPhase = 'maintenance';
      }

      if (
        !suppressNotifications &&
        certDaysRemaining !== null &&
        certDaysRemaining <= policy.certExpiryWarnDays &&
        (!certLastNotifiedAt || now - certLastNotifiedAt >= CERT_NOTIFY_COOLDOWN_MS)
      ) {
        certLastNotifiedAt = now;
        const recipients = this.getServiceNotificationRecipients(
          teamId,
          entryCtx.service_id,
          entryCtx.owner_membership_id,
        );
        const expired = certDaysRemaining < 0;
        const title = expired
          ? `【证书已过期】${entryCtx.service_name} · ${entryCtx.env_name}环境`
          : `【证书即将到期】${entryCtx.service_name} · 剩余 ${certDaysRemaining} 天`;
        const body = expired
          ? `入口「${entryCtx.entry_label}」的 HTTPS 证书已过期，请立即更新证书。`
          : `入口「${entryCtx.entry_label}」的 HTTPS 证书将在 ${certDaysRemaining} 天后到期，请安排续期替换。`;
        this.insertNotifications({
          teamId,
          userIds: recipients,
          kind: 'cert_expiring',
          severity: certDaysRemaining <= 3 ? 'critical' : 'warning',
          title,
          body,
          serviceId: entryCtx.service_id,
          entryId,
          now,
        });
        webhooksToSend.push({
          event: 'cert_expiring',
          severity: certDaysRemaining <= 3 ? 'critical' : 'warning',
          teamId,
          teamName,
          title,
          body,
          serviceName: entryCtx.service_name,
          envName: entryCtx.env_name,
          entryUrl: entryCtx.entry_url,
          certDaysRemaining,
          timestamp: now,
        });
      }

      this.appDb.db
        .prepare(
          `INSERT INTO entry_health_states (
             entry_id, team_id, service_id, service_env_id, entry_url,
             health_phase, consecutive_failures, consecutive_successes,
             last_state, last_http_status, last_latency_ms, last_error,
             last_checked_at, last_abnormal_at, cert_expires_at, cert_days_remaining,
             cert_last_notified_at, active_incident_id, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entry_id) DO UPDATE SET
             service_id = excluded.service_id,
             service_env_id = excluded.service_env_id,
             entry_url = excluded.entry_url,
             health_phase = excluded.health_phase,
             consecutive_failures = excluded.consecutive_failures,
             consecutive_successes = excluded.consecutive_successes,
             last_state = excluded.last_state,
             last_http_status = excluded.last_http_status,
             last_latency_ms = excluded.last_latency_ms,
             last_error = excluded.last_error,
             last_checked_at = excluded.last_checked_at,
             last_abnormal_at = excluded.last_abnormal_at,
             cert_expires_at = excluded.cert_expires_at,
             cert_days_remaining = excluded.cert_days_remaining,
             cert_last_notified_at = excluded.cert_last_notified_at,
             active_incident_id = excluded.active_incident_id,
             updated_at = excluded.updated_at`,
        )
        .run(
          entryId,
          teamId,
          entryCtx.service_id,
          entryCtx.service_env_id,
          entryCtx.entry_url,
          healthPhase,
          consecutiveFailures,
          consecutiveSuccesses,
          status.state,
          status.httpStatus,
          status.latencyMs,
          errorMessage,
          now,
          lastAbnormalAt,
          certExpiresAt,
          certDaysRemaining,
          certLastNotifiedAt,
          activeIncidentId,
          now,
        );
    });

    this.refreshSingleEntryInCache(
      teamId,
      entryId,
      entryCtx.service_id,
      entryCtx.env_id,
      policy.failureThreshold,
      activeMaints[0] ?? null,
      incidentMembershipChanged,
      now,
    );
    this.maybePruneHistory(teamId, now);

    if (webhooksToSend.length > 0 && policy.webhookEnabled && policy.webhookUrl) {
      const stored = this.getRawStoredPolicy(teamId);
      const secret = this.decryptTeamWebhookSecret(teamId, stored);
      for (const payload of webhooksToSend) {
        void this.deliverWebhook({
          webhookUrl: policy.webhookUrl,
          format: policy.webhookFormat,
          secret,
          payload,
        }).catch(() => {});
      }
    }
  }

  private getScope(ctx: AuthContext, teamId: string): MemberServiceAccessScope {
    const team = this.identity.getTeamMembership(ctx, teamId);
    return resolveMemberServiceAccessScope(this.appDb, teamId, team.membershipId, team.roles);
  }

  private buildEntryHealthCard(params: {
    entryId: string;
    serviceId: string;
    envId: string;
    st: EntryHealthStateRow | undefined;
    rollups: ProbeRollupRow[];
    matchingMaint: MaintenanceRow | undefined;
    failureThreshold: number;
    now: number;
    since24hBucket: number;
    since7dBucket: number;
    since30dBucket: number;
  }): EntryHealthCardDto | null {
    const {
      entryId,
      serviceId,
      envId,
      st,
      rollups,
      matchingMaint,
      failureThreshold,
      now,
      since24hBucket,
      since7dBucket,
      since30dBucket,
    } = params;
    if (!st && !rollups.length && !matchingMaint) return null;

    const s24 = computeUptimeStatsFromRollups(rollups, since24hBucket);
    const s7 = computeUptimeStatsFromRollups(rollups, since7dBucket);
    const s30 = computeUptimeStatsFromRollups(rollups, since30dBucket);
    const certDaysRemaining =
      st?.cert_expires_at !== null && st?.cert_expires_at !== undefined
        ? Math.floor((st.cert_expires_at - now) / DAY_MS)
        : null;

    let phase: HealthPhase = st ? st.health_phase : 'unknown';
    if (matchingMaint) phase = 'maintenance';
    else if (phase === 'maintenance') {
      phase = st?.active_incident_id
        ? 'down'
        : (st?.consecutive_failures ?? 0) > 0
          ? 'degraded'
          : st
            ? 'healthy'
            : 'unknown';
    }

    return {
      entryId,
      serviceId,
      envId,
      phase,
      consecutiveFailures: st?.consecutive_failures ?? 0,
      consecutiveSuccesses: st?.consecutive_successes ?? 0,
      failureThreshold,
      uptime24h: s24.uptime,
      uptime7d: s7.uptime,
      uptime30d: s30.uptime,
      avgLatency24hMs: s24.avgLatencyMs,
      lastCheckedAt: st?.last_checked_at ?? null,
      lastAbnormalAt: st?.last_abnormal_at ?? null,
      lastError: st?.last_error ?? '',
      certExpiresAt: st?.cert_expires_at ?? null,
      certDaysRemaining,
      activeIncidentId: st?.active_incident_id ?? null,
      activeMaintenanceId: matchingMaint?.id ?? null,
      activeMaintenanceTitle: matchingMaint?.title ?? null,
      heartbeat24h: buildHeartbeatSlotsFromRollups(rollups, now - DAY_MS, now, 24),
    };
  }

  // 单条探测落库后仅按主键增量刷新缓存中的对应入口，避免大规模巡检时整队缓存抖动失效
  private refreshSingleEntryInCache(
    teamId: string,
    entryId: string,
    serviceId: string,
    envId: string,
    failureThreshold: number,
    matchingMaint: MaintenanceRow | null,
    incidentMembershipChanged: boolean,
    now: number,
  ): void {
    const cached = this.teamCardsCache.get(teamId);
    if (!cached) return;
    if (now - cached.builtAt >= HEALTH_CACHE_TTL_MS) {
      this.teamCardsCache.delete(teamId);
      return;
    }

    const since30dBucket = Math.floor((now - 30 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const since7dBucket = Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const since24hBucket = Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;

    const st = this.appDb.db
      .prepare('SELECT * FROM entry_health_states WHERE entry_id = ?')
      .get(entryId) as EntryHealthStateRow | undefined;
    const rollups = this.appDb.db
      .prepare(
        `SELECT entry_id, bucket_start, service_id, total_checks, up_checks,
                failed_checks, maint_checks, latency_sum, latency_count
         FROM entry_probe_hourly
         WHERE entry_id = ? AND bucket_start >= ?
         ORDER BY bucket_start ASC`,
      )
      .all(entryId, since30dBucket) as unknown as ProbeRollupRow[];

    const card = this.buildEntryHealthCard({
      entryId,
      serviceId,
      envId,
      st,
      rollups,
      matchingMaint: matchingMaint ?? undefined,
      failureThreshold,
      now,
      since24hBucket,
      since7dBucket,
      since30dBucket,
    });
    if (card) {
      cached.allCards.set(entryId, card);
    } else {
      cached.allCards.delete(entryId);
    }

    if (incidentMembershipChanged) {
      const openIncRows = this.appDb.db
        .prepare(
          `SELECT service_id FROM health_incidents
           WHERE team_id = ? AND status IN ('open', 'acknowledged')`,
        )
        .all(teamId) as Array<{ service_id: string }>;
      cached.openIncidentServiceIds = openIncRows.map((r) => r.service_id);
    }
  }

  private getOrBuildTeamHealthCache(teamId: string): TeamHealthCacheEntry {
    const now = Date.now();
    const cached = this.teamCardsCache.get(teamId);
    if (cached && now - cached.builtAt < HEALTH_CACHE_TTL_MS) {
      return cached;
    }

    const policy = this.getMonitorPolicy(teamId);
    const activeMaints = this.findActiveMaintenancesForTeam(teamId, now);

    const entryRows = this.appDb.db
      .prepare(
        `SELECT en.id AS entry_id, en.url AS entry_url, se.service_id, se.env_id
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id AND se.team_id = en.team_id
         JOIN services s ON s.id = se.service_id AND s.team_id = en.team_id
         WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL`,
      )
      .all(teamId) as Array<{
      entry_id: string;
      entry_url: string;
      service_id: string;
      env_id: string;
    }>;

    const states = this.appDb.db
      .prepare('SELECT * FROM entry_health_states WHERE team_id = ?')
      .all(teamId) as unknown as EntryHealthStateRow[];
    const stateByEntry = new Map<string, EntryHealthStateRow>();
    for (const s of states) stateByEntry.set(s.entry_id, s);

    // 仅从轻量小时聚合表读取 30 天数据（最多 720 桶/入口），完全避免扫描百万级原始探测表
    const since30dBucket = Math.floor((now - 30 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const since7dBucket = Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const since24hBucket = Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;

    const hourlyRows = this.appDb.db
      .prepare(
        `SELECT entry_id, bucket_start, service_id, total_checks, up_checks,
                failed_checks, maint_checks, latency_sum, latency_count
         FROM entry_probe_hourly
         WHERE team_id = ? AND bucket_start >= ?
         ORDER BY bucket_start ASC`,
      )
      .all(teamId, since30dBucket) as unknown as ProbeRollupRow[];

    const hourlyByEntry = new Map<string, ProbeRollupRow[]>();
    for (const h of hourlyRows) {
      let list = hourlyByEntry.get(h.entry_id);
      if (!list) {
        list = [];
        hourlyByEntry.set(h.entry_id, list);
      }
      list.push(h);
    }

    const allCards = new Map<string, EntryHealthCardDto>();
    for (const entry of entryRows) {
      const card = this.buildEntryHealthCard({
        entryId: entry.entry_id,
        serviceId: entry.service_id,
        envId: entry.env_id,
        st: stateByEntry.get(entry.entry_id),
        rollups: hourlyByEntry.get(entry.entry_id) ?? [],
        matchingMaint: activeMaints.find((mw) =>
          maintenanceCoversTarget(mw, entry.service_id, entry.env_id),
        ),
        failureThreshold: policy.failureThreshold,
        now,
        since24hBucket,
        since7dBucket,
        since30dBucket,
      });
      if (card) {
        allCards.set(entry.entry_id, card);
      }
    }

    const openIncRows = this.appDb.db
      .prepare(
        `SELECT service_id FROM health_incidents
         WHERE team_id = ? AND status IN ('open', 'acknowledged')`,
      )
      .all(teamId) as Array<{ service_id: string }>;

    const entry: TeamHealthCacheEntry = {
      builtAt: now,
      allCards,
      openIncidentServiceIds: openIncRows.map((r) => r.service_id),
      activeMaintenances: activeMaints,
    };
    this.teamCardsCache.set(teamId, entry);
    return entry;
  }

  // 首页监控快照读取：命中内存摘要缓存 + 统一按成员权限过滤服务、故障与维护窗口计数
  getTeamEntryHealthCards(
    ctx: AuthContext,
    teamId: string,
  ): {
    healthByEntry: Record<string, EntryHealthCardDto>;
    openIncidentCount: number;
    activeMaintenanceCount: number;
  } {
    const scope = this.getScope(ctx, teamId);
    const cached = this.getOrBuildTeamHealthCache(teamId);

    const healthByEntry: Record<string, EntryHealthCardDto> = {};
    for (const [entryId, card] of cached.allCards) {
      if (scope.unrestricted || scope.allowedServiceIds.has(card.serviceId)) {
        healthByEntry[entryId] = card;
      }
    }

    const openIncidentCount = scope.unrestricted
      ? cached.openIncidentServiceIds.length
      : cached.openIncidentServiceIds.filter((sid) => scope.allowedServiceIds.has(sid)).length;

    const activeMaintenanceCount = cached.activeMaintenances.filter((mw) =>
      isMaintenanceVisibleForScope(mw, scope),
    ).length;

    return {
      healthByEntry,
      openIncidentCount,
      activeMaintenanceCount,
    };
  }

  private buildVisibleServiceNameMap(teamId: string, scope: MemberServiceAccessScope): Map<string, string> {
    const svcs = this.appDb.db
      .prepare('SELECT id, name FROM services WHERE team_id = ?')
      .all(teamId) as Array<{ id: string; name: string }>;
    const map = new Map<string, string>();
    for (const s of svcs) {
      if (scope.unrestricted || scope.allowedServiceIds.has(s.id)) {
        map.set(s.id, s.name);
      }
    }
    return map;
  }

  private filterAndMapMaintenances(
    rows: MaintenanceRow[],
    scope: MemberServiceAccessScope,
    now: number,
    serviceNameMap: Map<string, string>,
  ): MaintenanceWindowDto[] {
    return rows
      .filter((row) => isMaintenanceVisibleForScope(row, scope))
      .map((row) => {
        const rawServiceIds = safeJsonArray(row.service_ids_json);
        const visibleIds =
          row.scope_type === 'services' && !scope.unrestricted
            ? rawServiceIds.filter((id) => scope.allowedServiceIds.has(id))
            : rawServiceIds;
        const serviceNames = visibleIds
          .map((id) => serviceNameMap.get(id))
          .filter((x): x is string => Boolean(x));
        return {
          id: row.id,
          teamId: row.team_id,
          title: row.title,
          description: row.description,
          scopeType: row.scope_type,
          serviceIds: visibleIds,
          serviceNames,
          envId: row.env_id,
          envName: row.env_name ?? null,
          startAt: row.start_at,
          endAt: row.end_at,
          pauseNotifications: Boolean(row.pause_notifications),
          status: computeEffectiveMaintenanceStatus(row, now),
          createdByUserId: row.created_by_user_id,
          createdByName: row.created_by_name,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });
  }

  getServiceHealthDetail(
    ctx: AuthContext,
    teamId: string,
    serviceId: string,
    entryId: string | undefined,
    windowKey: '24h' | '7d' | '30d' = '24h',
  ): ServiceHealthDetailDto {
    const scope = this.getScope(ctx, teamId);
    if (!scope.unrestricted && !scope.allowedServiceIds.has(serviceId)) {
      throw notFoundError('服务不存在或无权访问');
    }

    const svcExists = this.appDb.db
      .prepare('SELECT id FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL')
      .get(serviceId, teamId);
    if (!svcExists) {
      throw notFoundError('服务不存在');
    }

    const now = Date.now();
    const policy = this.getMonitorPolicy(teamId);

    let targetEntry: { entry_id: string; env_id: string } | undefined;
    if (entryId) {
      targetEntry = this.appDb.db
        .prepare(
          `SELECT en.id AS entry_id, se.env_id
           FROM entries en
           JOIN service_environments se ON se.id = en.service_env_id AND se.team_id = en.team_id
           WHERE en.id = ? AND en.team_id = ? AND se.service_id = ? AND en.archived_at IS NULL`,
        )
        .get(entryId, teamId, serviceId) as { entry_id: string; env_id: string } | undefined;
    }
    if (!targetEntry) {
      targetEntry = this.appDb.db
        .prepare(
          `SELECT en.id AS entry_id, se.env_id
           FROM entries en
           JOIN service_environments se ON se.id = en.service_env_id AND se.team_id = en.team_id
           JOIN environments env ON env.id = se.env_id
           WHERE en.team_id = ? AND se.service_id = ? AND en.archived_at IS NULL
           ORDER BY env.sort_order ASC, en.sort_order ASC, en.created_at ASC
           LIMIT 1`,
        )
        .get(teamId, serviceId) as { entry_id: string; env_id: string } | undefined;
    }

    const windowMs =
      windowKey === '30d' ? 30 * DAY_MS : windowKey === '7d' ? 7 * DAY_MS : DAY_MS;
    const windowStart = now - windowMs;

    const serviceNameMap = this.buildVisibleServiceNameMap(teamId, scope);
    const matchingMaintRows = this.findActiveMaintenancesForTeam(teamId, now).filter((mw) =>
      targetEntry
        ? maintenanceCoversTarget(mw, serviceId, targetEntry.env_id)
        : mw.scope_type === 'all' || safeJsonArray(mw.service_ids_json).includes(serviceId),
    );
    // 统一通过权限过滤，剥离同一维护窗口中成员无权查看的其他服务 ID 与名称
    const activeMaints = this.filterAndMapMaintenances(matchingMaintRows, scope, now, serviceNameMap);

    let summary: EntryHealthCardDto | null = null;
    let heartbeatSlots: HeartbeatSlotDto[] = buildHeartbeatSlotsFromRaw([], windowStart, now, 30);
    let latencySeries: LatencyPointDto[] = [];

    if (targetEntry) {
      const st = this.appDb.db
        .prepare('SELECT * FROM entry_health_states WHERE entry_id = ? AND team_id = ?')
        .get(targetEntry.entry_id, teamId) as EntryHealthStateRow | undefined;

      const since30dBucket = Math.floor((now - 30 * DAY_MS) / HOUR_MS) * HOUR_MS;
      const since7dBucket = Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
      const since24hBucket = Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;

      const hourly30 = this.appDb.db
        .prepare(
          `SELECT entry_id, bucket_start, service_id, total_checks, up_checks,
                  failed_checks, maint_checks, latency_sum, latency_count
           FROM entry_probe_hourly
           WHERE entry_id = ? AND team_id = ? AND bucket_start >= ?
           ORDER BY bucket_start ASC`,
        )
        .all(targetEntry.entry_id, teamId, since30dBucket) as unknown as ProbeRollupRow[];

      const s24 = computeUptimeStatsFromRollups(hourly30, since24hBucket);
      const s7 = computeUptimeStatsFromRollups(hourly30, since7dBucket);
      const s30 = computeUptimeStatsFromRollups(hourly30, since30dBucket);

      if (windowKey === '30d') {
        heartbeatSlots = buildHeartbeatSlotsFromRollups(hourly30, windowStart, now, 30);
        const stride = Math.max(1, Math.ceil(hourly30.length / 120));
        latencySeries = hourly30
          .filter((_, idx) => idx % stride === 0 || idx === hourly30.length - 1)
          .map((h) => ({
            checkedAt: h.bucket_start,
            latencyMs: h.latency_count > 0 ? Math.round(h.latency_sum / h.latency_count) : null,
            state: h.failed_checks > h.up_checks ? 'http_error' : 'reachable',
            inMaintenance: h.up_checks === 0 && h.failed_checks === 0 && h.maint_checks > 0,
          }));
      } else {
        const rawWindow = this.appDb.db
          .prepare(
            `SELECT entry_id, state, latency_ms, in_maintenance, checked_at
             FROM entry_probe_history
             WHERE entry_id = ? AND team_id = ? AND checked_at >= ?
             ORDER BY checked_at ASC`,
          )
          .all(targetEntry.entry_id, teamId, windowStart) as unknown as ProbeHistoryRow[];

        heartbeatSlots = buildHeartbeatSlotsFromRaw(rawWindow, windowStart, now, 30);
        const trackable = rawWindow.filter((h) => isTrackableProbeState(h.state));
        const stride = Math.max(1, Math.ceil(trackable.length / 120));
        latencySeries = trackable
          .filter((_, idx) => idx % stride === 0 || idx === trackable.length - 1)
          .map((h) => ({
            checkedAt: h.checked_at,
            latencyMs: h.latency_ms,
            state: h.state,
            inMaintenance: h.in_maintenance === 1,
          }));
      }

      const matchingMaint = activeMaints[0] ?? null;
      let phase: HealthPhase = st ? st.health_phase : 'unknown';
      if (matchingMaint) phase = 'maintenance';
      else if (phase === 'maintenance') {
        phase = st?.active_incident_id
          ? 'down'
          : (st?.consecutive_failures ?? 0) > 0
            ? 'degraded'
            : st
              ? 'healthy'
              : 'unknown';
      }

      summary = {
        entryId: targetEntry.entry_id,
        serviceId,
        envId: targetEntry.env_id,
        phase,
        consecutiveFailures: st?.consecutive_failures ?? 0,
        consecutiveSuccesses: st?.consecutive_successes ?? 0,
        failureThreshold: policy.failureThreshold,
        uptime24h: s24.uptime,
        uptime7d: s7.uptime,
        uptime30d: s30.uptime,
        avgLatency24hMs: s24.avgLatencyMs,
        lastCheckedAt: st?.last_checked_at ?? null,
        lastAbnormalAt: st?.last_abnormal_at ?? null,
        lastError: st?.last_error ?? '',
        certExpiresAt: st?.cert_expires_at ?? null,
        certDaysRemaining:
          st?.cert_expires_at !== null && st?.cert_expires_at !== undefined
            ? Math.floor((st.cert_expires_at - now) / DAY_MS)
            : null,
        activeIncidentId: st?.active_incident_id ?? null,
        activeMaintenanceId: matchingMaint?.id ?? null,
        activeMaintenanceTitle: matchingMaint?.title ?? null,
        heartbeat24h: buildHeartbeatSlotsFromRollups(hourly30, now - DAY_MS, now, 24),
      };
    }

    const incRows = this.appDb.db
      .prepare(
        `SELECT hi.*, s.color AS service_color
         FROM health_incidents hi
         LEFT JOIN services s ON s.id = hi.service_id AND s.team_id = hi.team_id
         WHERE hi.team_id = ? AND hi.service_id = ?
           ${targetEntry ? 'AND hi.entry_id = ?' : ''}
         ORDER BY hi.started_at DESC
         LIMIT 20`,
      )
      .all(...(targetEntry ? [teamId, serviceId, targetEntry.entry_id] : [teamId, serviceId])) as unknown as IncidentRow[];

    const recentIncidents = incRows.map((r) => this.mapIncidentRow(r, now));
    const activeRow = incRows.find((r) => r.status === 'open' || r.status === 'acknowledged');
    const activeIncident = activeRow
      ? this.mapIncidentRow(activeRow, now, this.listIncidentUpdates(activeRow.id))
      : null;

    return {
      serviceId,
      entryId: targetEntry?.entry_id ?? null,
      window: windowKey,
      summary,
      heartbeatSlots,
      latencySeries,
      activeIncident,
      recentIncidents,
      activeMaintenances: activeMaints,
    };
  }

  getTeamHealthOverview(ctx: AuthContext, teamId: string): TeamHealthOverviewDto {
    const scope = this.getScope(ctx, teamId);
    const now = Date.now();
    const policy = this.getMonitorPolicy(teamId);
    const since30d = now - 30 * DAY_MS;

    const incRows = this.appDb.db
      .prepare(
        `SELECT service_id, status, started_at, resolved_at
         FROM health_incidents
         WHERE team_id = ? AND (status IN ('open', 'acknowledged') OR resolved_at >= ?)`,
      )
      .all(teamId, since30d) as Array<{
      service_id: string;
      status: IncidentStatus;
      started_at: number;
      resolved_at: number | null;
    }>;

    let openIncidents = 0;
    let acknowledgedIncidents = 0;
    let resolvedLast30d = 0;
    for (const r of incRows) {
      if (!scope.unrestricted && !scope.allowedServiceIds.has(r.service_id)) continue;
      if (r.status === 'open') openIncidents++;
      else if (r.status === 'acknowledged') acknowledgedIncidents++;
      else if (r.status === 'resolved' && r.resolved_at && r.resolved_at >= since30d) {
        resolvedLast30d++;
      }
    }

    // 统一按成员可见服务范围过滤活跃维护窗口统计
    const activeMaintenances = this.findActiveMaintenancesForTeam(teamId, now).filter((mw) =>
      isMaintenanceVisibleForScope(mw, scope),
    ).length;

    const certRows = this.appDb.db
      .prepare(
        `SELECT service_id, cert_expires_at
         FROM entry_health_states
         WHERE team_id = ? AND cert_expires_at IS NOT NULL`,
      )
      .all(teamId) as Array<{ service_id: string; cert_expires_at: number }>;
    const expiringCerts = certRows.filter((r) => {
      if (!scope.unrestricted && !scope.allowedServiceIds.has(r.service_id)) return false;
      const days = Math.floor((r.cert_expires_at - now) / DAY_MS);
      return days <= policy.certExpiryWarnDays;
    }).length;

    const since24hBucket = Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;
    const hourly24 = this.appDb.db
      .prepare(
        `SELECT entry_id, bucket_start, service_id, total_checks, up_checks,
                failed_checks, maint_checks, latency_sum, latency_count
         FROM entry_probe_hourly
         WHERE team_id = ? AND bucket_start >= ?`,
      )
      .all(teamId, since24hBucket) as unknown as ProbeRollupRow[];
    const visibleRollups = scope.unrestricted
      ? hourly24
      : hourly24.filter((r) => scope.allowedServiceIds.has(r.service_id));
    const stats24 = computeUptimeStatsFromRollups(visibleRollups, since24hBucket);

    const unreadNotifications = this.countUnreadNotifications(ctx, teamId);

    return {
      openIncidents,
      acknowledgedIncidents,
      resolvedLast30d,
      activeMaintenances,
      expiringCerts,
      avgUptime24h: stats24.uptime,
      avgLatency24hMs: stats24.avgLatencyMs,
      unreadNotifications,
    };
  }

  private listIncidentUpdates(incidentId: string): IncidentUpdateDto[] {
    const rows = this.appDb.db
      .prepare(
        `SELECT id, incident_id, kind, message, actor_user_id, actor_display_name, created_at
         FROM incident_updates
         WHERE incident_id = ?
         ORDER BY created_at ASC`,
      )
      .all(incidentId) as unknown as IncidentUpdateRow[];
    return rows.map((r) => ({
      id: r.id,
      incidentId: r.incident_id,
      kind: r.kind,
      message: r.message,
      actorUserId: r.actor_user_id,
      actorDisplayName: r.actor_display_name,
      createdAt: r.created_at,
    }));
  }

  private mapIncidentRow(
    row: IncidentRow,
    now: number,
    updates?: IncidentUpdateDto[],
  ): HealthIncidentDto {
    const liveDuration =
      row.status === 'resolved'
        ? row.duration_ms
        : Math.max(row.duration_ms, now - row.started_at);
    return {
      id: row.id,
      teamId: row.team_id,
      serviceId: row.service_id,
      serviceEnvId: row.service_env_id,
      entryId: row.entry_id,
      serviceName: row.service_name_snapshot,
      serviceColor: row.service_color || '#366be6',
      envName: row.env_name_snapshot,
      isProduction: Boolean(row.is_production_snapshot),
      entryLabel: row.entry_label_snapshot,
      entryUrl: row.entry_url_snapshot,
      status: row.status,
      triggerState: row.trigger_state,
      lastError: row.last_error,
      failureCount: row.failure_count,
      startedAt: row.started_at,
      lastFailedAt: row.last_failed_at,
      resolvedAt: row.resolved_at,
      durationMs: liveDuration,
      claimedByUserId: row.claimed_by_user_id,
      claimedByName: row.claimed_by_name,
      claimedAt: row.claimed_at,
      resolutionSummary: row.resolution_summary,
      ...(updates ? { updates } : {}),
    };
  }

  // 权限条件直接下推到 SQL WHERE（在 ORDER BY / LIMIT 之前），避免不可见记录挤占分页额度导致列表遗漏
  listIncidents(
    ctx: AuthContext,
    teamId: string,
    filter?: { status?: 'active' | IncidentStatus; serviceId?: string; limit?: number; offset?: number },
  ): HealthIncidentDto[] {
    const scope = this.getScope(ctx, teamId);
    if (!scope.unrestricted && scope.allowedServiceIds.size === 0) {
      return [];
    }
    const now = Date.now();
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 80));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));

    const where = ['hi.team_id = ?'];
    const args: Array<string | number> = [teamId];

    if (!scope.unrestricted) {
      where.push(
        'hi.service_id IN (SELECT service_id FROM member_service_access WHERE membership_id = ? AND team_id = ?)',
      );
      args.push(scope.membershipId, teamId);
    }

    if (filter?.status === 'active') {
      where.push("hi.status IN ('open', 'acknowledged')");
    } else if (filter?.status) {
      where.push('hi.status = ?');
      args.push(filter.status);
    }
    if (filter?.serviceId) {
      where.push('hi.service_id = ?');
      args.push(filter.serviceId);
    }

    const rows = this.appDb.db
      .prepare(
        `SELECT hi.*, s.color AS service_color
         FROM health_incidents hi
         LEFT JOIN services s ON s.id = hi.service_id AND s.team_id = hi.team_id
         WHERE ${where.join(' AND ')}
         ORDER BY CASE WHEN hi.status = 'open' THEN 0 WHEN hi.status = 'acknowledged' THEN 1 ELSE 2 END,
                  hi.started_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as unknown as IncidentRow[];

    return rows.map((r) => this.mapIncidentRow(r, now));
  }

  countIncidents(
    ctx: AuthContext,
    teamId: string,
    filter?: { status?: 'active' | IncidentStatus; serviceId?: string },
  ): number {
    const scope = this.getScope(ctx, teamId);
    if (!scope.unrestricted && scope.allowedServiceIds.size === 0) {
      return 0;
    }
    const where = ['hi.team_id = ?'];
    const args: Array<string | number> = [teamId];

    if (!scope.unrestricted) {
      where.push(
        'hi.service_id IN (SELECT service_id FROM member_service_access WHERE membership_id = ? AND team_id = ?)',
      );
      args.push(scope.membershipId, teamId);
    }
    if (filter?.status === 'active') {
      where.push("hi.status IN ('open', 'acknowledged')");
    } else if (filter?.status) {
      where.push('hi.status = ?');
      args.push(filter.status);
    }
    if (filter?.serviceId) {
      where.push('hi.service_id = ?');
      args.push(filter.serviceId);
    }
    const row = this.appDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM health_incidents hi WHERE ${where.join(' AND ')}`)
      .get(...args) as { cnt: number };
    return row.cnt;
  }

  getIncidentDetail(ctx: AuthContext, teamId: string, incidentId: string): HealthIncidentDto {
    const scope = this.getScope(ctx, teamId);
    const row = this.appDb.db
      .prepare(
        `SELECT hi.*, s.color AS service_color
         FROM health_incidents hi
         LEFT JOIN services s ON s.id = hi.service_id AND s.team_id = hi.team_id
         WHERE hi.id = ? AND hi.team_id = ?`,
      )
      .get(incidentId, teamId) as IncidentRow | undefined;

    if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
      throw notFoundError('故障记录不存在或无权访问');
    }
    return this.mapIncidentRow(row, Date.now(), this.listIncidentUpdates(row.id));
  }

  claimIncident(
    ctx: AuthContext,
    teamId: string,
    incidentId: string,
    input: ClaimIncidentRequest,
    requestId: string,
  ): HealthIncidentDto {
    const scope = this.getScope(ctx, teamId);
    const row = this.appDb.db
      .prepare('SELECT * FROM health_incidents WHERE id = ? AND team_id = ?')
      .get(incidentId, teamId) as IncidentRow | undefined;
    if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
      throw notFoundError('故障记录不存在或无权访问');
    }
    if (row.status === 'resolved') {
      throw badRequestError('该故障已恢复，无需认领', 'INCIDENT_ALREADY_RESOLVED');
    }

    const now = Date.now();
    const msg = input.note.trim()
      ? `${ctx.user.display_name} 认领了故障：${input.note.trim()}`
      : `${ctx.user.display_name} 认领了该故障并开始排查`;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `UPDATE health_incidents
           SET status = 'acknowledged', claimed_by_user_id = ?, claimed_by_name = ?,
               claimed_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(ctx.user.id, ctx.user.display_name, now, now, incidentId);

      this.appDb.db
        .prepare(
          `INSERT INTO incident_updates (
             id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
           ) VALUES (?, ?, ?, 'claimed', ?, ?, ?, ?)`,
        )
        .run(generateId('iup'), incidentId, teamId, msg, ctx.user.id, ctx.user.display_name, now);

      const svcOwner = this.appDb.db
        .prepare('SELECT owner_membership_id FROM services WHERE id = ? AND team_id = ?')
        .get(row.service_id, teamId) as { owner_membership_id: string | null } | undefined;
      const recipients = this.getServiceNotificationRecipients(
        teamId,
        row.service_id,
        svcOwner?.owner_membership_id ?? null,
      ).filter((uid) => uid !== ctx.user.id);

      this.insertNotifications({
        teamId,
        userIds: recipients,
        kind: 'incident_claimed',
        severity: 'info',
        title: `【故障已认领】${row.service_name_snapshot} · ${row.env_name_snapshot}环境`,
        body: msg,
        serviceId: row.service_id,
        incidentId,
        entryId: row.entry_id,
        now,
      });
    });

    this.invalidateTeamCache(teamId);
    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'health.incident.claim',
      objectType: 'incident',
      objectId: incidentId,
      objectLabel: `${row.service_name_snapshot} · ${row.env_name_snapshot}`,
      result: 'success',
    });

    return this.getIncidentDetail(ctx, teamId, incidentId);
  }

  addIncidentNote(
    ctx: AuthContext,
    teamId: string,
    incidentId: string,
    input: AddIncidentNoteRequest,
    requestId: string,
  ): HealthIncidentDto {
    const scope = this.getScope(ctx, teamId);
    const row = this.appDb.db
      .prepare('SELECT * FROM health_incidents WHERE id = ? AND team_id = ?')
      .get(incidentId, teamId) as IncidentRow | undefined;
    if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
      throw notFoundError('故障记录不存在或无权访问');
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO incident_updates (
             id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
           ) VALUES (?, ?, ?, 'note', ?, ?, ?, ?)`,
        )
        .run(
          generateId('iup'),
          incidentId,
          teamId,
          input.message.trim(),
          ctx.user.id,
          ctx.user.display_name,
          now,
        );
      this.appDb.db
        .prepare('UPDATE health_incidents SET updated_at = ? WHERE id = ?')
        .run(now, incidentId);
    });

    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'health.incident.note',
      objectType: 'incident',
      objectId: incidentId,
      objectLabel: `${row.service_name_snapshot} · ${row.env_name_snapshot}`,
      result: 'success',
    });

    return this.getIncidentDetail(ctx, teamId, incidentId);
  }

  resolveIncident(
    ctx: AuthContext,
    teamId: string,
    incidentId: string,
    input: ResolveIncidentRequest,
    requestId: string,
  ): HealthIncidentDto {
    const scope = this.getScope(ctx, teamId);
    const row = this.appDb.db
      .prepare('SELECT * FROM health_incidents WHERE id = ? AND team_id = ?')
      .get(incidentId, teamId) as IncidentRow | undefined;
    if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
      throw notFoundError('故障记录不存在或无权访问');
    }
    const team = this.identity.getTeamMembership(ctx, teamId);
    const isMaintainer =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');
    if (!isMaintainer && row.claimed_by_user_id !== ctx.user.id) {
      throw forbiddenError(
        '仅故障认领人、目录维护者或授权负责人可手动标记故障恢复',
        'INCIDENT_RESOLVE_FORBIDDEN',
      );
    }
    if (row.status === 'resolved') {
      return this.getIncidentDetail(ctx, teamId, incidentId);
    }

    const now = Date.now();
    const durationMs = Math.max(0, now - row.started_at);
    const summary = input.resolutionSummary.trim();

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `UPDATE health_incidents
           SET status = 'resolved', resolved_at = ?, duration_ms = ?,
               resolution_summary = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, durationMs, summary, now, incidentId);

      this.appDb.db
        .prepare(
          `UPDATE entry_health_states
           SET active_incident_id = NULL,
               health_phase = CASE WHEN health_phase = 'down' THEN 'healthy' ELSE health_phase END,
               consecutive_failures = 0,
               updated_at = ?
           WHERE entry_id = ? AND active_incident_id = ?`,
        )
        .run(now, row.entry_id, incidentId);

      this.appDb.db
        .prepare(
          `INSERT INTO incident_updates (
             id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
           ) VALUES (?, ?, ?, 'resolved', ?, ?, ?, ?)`,
        )
        .run(
          generateId('iup'),
          incidentId,
          teamId,
          summary
            ? `手动标记已恢复：${summary}`
            : `手动标记已恢复（故障持续 ${formatDurationZh(durationMs)}）`,
          ctx.user.id,
          ctx.user.display_name,
          now,
        );
    });

    this.invalidateTeamCache(teamId);
    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'health.incident.resolve',
      objectType: 'incident',
      objectId: incidentId,
      objectLabel: `${row.service_name_snapshot} · ${row.env_name_snapshot}`,
      result: 'success',
    });

    return this.getIncidentDetail(ctx, teamId, incidentId);
  }

  listMaintenanceWindows(ctx: AuthContext, teamId: string): MaintenanceWindowDto[] {
    const scope = this.getScope(ctx, teamId);
    const now = Date.now();
    const rows = this.appDb.db
      .prepare(
        `SELECT mw.*, env.name AS env_name
         FROM maintenance_windows mw
         LEFT JOIN environments env ON env.id = mw.env_id
         WHERE mw.team_id = ?
         ORDER BY mw.start_at DESC
         LIMIT 100`,
      )
      .all(teamId) as unknown as MaintenanceRow[];

    const nameMap = this.buildVisibleServiceNameMap(teamId, scope);
    return this.filterAndMapMaintenances(rows, scope, now, nameMap);
  }

  createMaintenanceWindow(
    ctx: AuthContext,
    teamId: string,
    input: CreateMaintenanceWindowRequest,
    requestId: string,
  ): MaintenanceWindowDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    if (input.endAt <= input.startAt) {
      throw badRequestError('维护结束时间必须晚于开始时间', 'INVALID_MAINTENANCE_RANGE');
    }
    if (input.endAt - input.startAt > 30 * DAY_MS) {
      throw badRequestError('单次维护窗口最长不超过 30 天', 'MAINTENANCE_RANGE_TOO_LONG');
    }

    const envId = input.envId ?? null;
    if (envId) {
      const envOk = this.appDb.db
        .prepare('SELECT 1 FROM environments WHERE id = ? AND team_id = ?')
        .get(envId, teamId);
      if (!envOk) throw badRequestError('指定环境不存在', 'ENV_NOT_FOUND');
    }

    let serviceIds: string[] = [];
    if (input.scopeType === 'services') {
      const dedup = Array.from(new Set(input.serviceIds));
      if (!dedup.length) {
        throw badRequestError('按服务范围创建维护窗口时请至少选择一个服务', 'SERVICES_REQUIRED');
      }
      const validRows = this.appDb.db
        .prepare('SELECT id FROM services WHERE team_id = ? AND archived_at IS NULL')
        .all(teamId) as Array<{ id: string }>;
      const validSet = new Set(validRows.map((r) => r.id));
      serviceIds = dedup.filter((id) => validSet.has(id));
      if (serviceIds.length !== dedup.length) {
        throw badRequestError('包含不存在或已归档的服务', 'INVALID_SERVICE_SCOPE');
      }
    }

    const now = Date.now();
    const id = generateId('mnt');
    const initialStatus: MaintenanceStatus =
      now >= input.endAt ? 'completed' : now >= input.startAt ? 'active' : 'scheduled';

    this.appDb.db
      .prepare(
        `INSERT INTO maintenance_windows (
           id, team_id, title, description, scope_type, service_ids_json,
           env_id, start_at, end_at, pause_notifications, status,
           created_by_user_id, created_by_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        teamId,
        input.title.trim(),
        input.description.trim(),
        input.scopeType,
        JSON.stringify(serviceIds),
        envId,
        input.startAt,
        input.endAt,
        input.pauseNotifications ? 1 : 0,
        initialStatus,
        ctx.user.id,
        ctx.user.display_name,
        now,
        now,
      );

    this.invalidateTeamCache(teamId);
    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'health.maintenance.create',
      objectType: 'maintenance_window',
      objectId: id,
      objectLabel: input.title.trim(),
      result: 'success',
    });

    const created = this.listMaintenanceWindows(ctx, teamId).find((m) => m.id === id);
    if (!created) throw notFoundError('维护窗口创建失败');
    return created;
  }

  updateMaintenanceWindow(
    ctx: AuthContext,
    teamId: string,
    windowId: string,
    input: UpdateMaintenanceWindowRequest,
    requestId: string,
  ): MaintenanceWindowDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT * FROM maintenance_windows WHERE id = ? AND team_id = ?')
      .get(windowId, teamId) as MaintenanceRow | undefined;
    if (!existing) throw notFoundError('维护窗口不存在');

    const now = Date.now();
    if (input.action === 'cancel') {
      this.appDb.db
        .prepare("UPDATE maintenance_windows SET status = 'cancelled', updated_at = ? WHERE id = ?")
        .run(now, windowId);
    } else if (input.action === 'finish_now') {
      const nextEnd = Math.min(existing.end_at, now);
      this.appDb.db
        .prepare(
          "UPDATE maintenance_windows SET status = 'completed', end_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(nextEnd, now, windowId);
    } else {
      const title = input.title !== undefined ? input.title.trim() : existing.title;
      const description =
        input.description !== undefined ? input.description.trim() : existing.description;
      const scopeType = input.scopeType ?? existing.scope_type;
      const envId = input.envId !== undefined ? input.envId : existing.env_id;
      const startAt = input.startAt ?? existing.start_at;
      const endAt = input.endAt ?? existing.end_at;
      const pauseNotifications =
        input.pauseNotifications !== undefined
          ? input.pauseNotifications
            ? 1
            : 0
          : existing.pause_notifications;

      if (endAt <= startAt) {
        throw badRequestError('维护结束时间必须晚于开始时间', 'INVALID_MAINTENANCE_RANGE');
      }

      let serviceIds = safeJsonArray(existing.service_ids_json);
      if (scopeType === 'all') {
        serviceIds = [];
      } else if (input.serviceIds !== undefined) {
        const dedup = Array.from(new Set(input.serviceIds));
        if (!dedup.length) {
          throw badRequestError('请至少选择一个受维护服务', 'SERVICES_REQUIRED');
        }
        serviceIds = dedup;
      }

      const nextStatus: MaintenanceStatus =
        existing.status === 'cancelled'
          ? 'cancelled'
          : now >= endAt
            ? 'completed'
            : now >= startAt
              ? 'active'
              : 'scheduled';

      this.appDb.db
        .prepare(
          `UPDATE maintenance_windows
           SET title = ?, description = ?, scope_type = ?, service_ids_json = ?,
               env_id = ?, start_at = ?, end_at = ?, pause_notifications = ?,
               status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          title,
          description,
          scopeType,
          JSON.stringify(serviceIds),
          envId,
          startAt,
          endAt,
          pauseNotifications,
          nextStatus,
          now,
          windowId,
        );
    }

    this.invalidateTeamCache(teamId);
    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'health.maintenance.update',
      objectType: 'maintenance_window',
      objectId: windowId,
      objectLabel: input.action ? `${existing.title} (${input.action})` : existing.title,
      result: 'success',
    });

    const updated = this.listMaintenanceWindows(ctx, teamId).find((m) => m.id === windowId);
    if (!updated) throw notFoundError('维护窗口不存在');
    return updated;
  }

  deleteMaintenanceWindow(
    ctx: AuthContext,
    teamId: string,
    windowId: string,
    requestId: string,
  ): void {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT id, title FROM maintenance_windows WHERE id = ? AND team_id = ?')
      .get(windowId, teamId) as { id: string; title: string } | undefined;
    if (!existing) throw notFoundError('维护窗口不存在');

    this.appDb.db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(windowId);
    this.invalidateTeamCache(teamId);
    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'health.maintenance.delete',
      objectType: 'maintenance_window',
      objectId: windowId,
      objectLabel: existing.title,
      result: 'success',
    });
  }

  // 通知分页同样在 SQL LIMIT 之前过滤成员可见服务范围
  listNotifications(
    ctx: AuthContext,
    teamId: string,
    options?: { unreadOnly?: boolean; limit?: number },
  ): { notifications: NotificationDto[]; unreadCount: number } {
    const scope = this.getScope(ctx, teamId);
    const limit = Math.min(100, Math.max(1, options?.limit ?? 40));

    const where = ['team_id = ?', 'user_id = ?'];
    const args: Array<string | number> = [teamId, ctx.user.id];

    if (options?.unreadOnly) {
      where.push('read_at IS NULL');
    }
    if (!scope.unrestricted) {
      where.push(
        '(service_id IS NULL OR service_id IN (SELECT service_id FROM member_service_access WHERE membership_id = ? AND team_id = ?))',
      );
      args.push(scope.membershipId, teamId);
    }

    const rows = this.appDb.db
      .prepare(
        `SELECT id, team_id, kind, severity, title, body, service_id, incident_id, entry_id, read_at, created_at
         FROM notifications
         WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...args, limit) as unknown as NotificationRow[];

    const notifications = rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      kind: r.kind,
      severity: r.severity,
      title: r.title,
      body: r.body,
      serviceId: r.service_id,
      incidentId: r.incident_id,
      entryId: r.entry_id,
      readAt: r.read_at,
      createdAt: r.created_at,
    }));

    return {
      notifications,
      unreadCount: this.countUnreadNotifications(ctx, teamId),
    };
  }

  countUnreadNotifications(ctx: AuthContext, teamId: string): number {
    const scope = this.getScope(ctx, teamId);
    if (scope.unrestricted) {
      const row = this.appDb.db
        .prepare(
          'SELECT COUNT(*) AS c FROM notifications WHERE team_id = ? AND user_id = ? AND read_at IS NULL',
        )
        .get(teamId, ctx.user.id) as { c: number };
      return row.c;
    }
    const row = this.appDb.db
      .prepare(
        `SELECT COUNT(*) AS c FROM notifications
         WHERE team_id = ? AND user_id = ? AND read_at IS NULL
           AND (service_id IS NULL OR service_id IN (
             SELECT service_id FROM member_service_access WHERE membership_id = ? AND team_id = ?
           ))`,
      )
      .get(teamId, ctx.user.id, scope.membershipId, teamId) as { c: number };
    return row.c;
  }

  markNotificationRead(ctx: AuthContext, teamId: string, notificationId: string): void {
    this.identity.getTeamMembership(ctx, teamId);
    this.appDb.db
      .prepare(
        'UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND team_id = ? AND user_id = ?',
      )
      .run(Date.now(), notificationId, teamId, ctx.user.id);
  }

  markAllNotificationsRead(ctx: AuthContext, teamId: string): void {
    this.identity.getTeamMembership(ctx, teamId);
    this.appDb.db
      .prepare(
        'UPDATE notifications SET read_at = ? WHERE team_id = ? AND user_id = ? AND read_at IS NULL',
      )
      .run(Date.now(), teamId, ctx.user.id);
  }

  private buildWebhookBody(
    format: WebhookFormat,
    payload: WebhookEventPayload,
    secret: string | null,
  ): { bodyText: string; extraHeaders: Record<string, string>; queryAppend: string } {
    const extraHeaders: Record<string, string> = {};
    let queryAppend = '';
    const timeStr = new Date(payload.timestamp).toLocaleString('zh-CN', { hour12: false });

    if (format === 'wecom') {
      const colorTag =
        payload.severity === 'success'
          ? 'info'
          : payload.severity === 'critical'
            ? 'warning'
            : 'comment';
      const md = [
        `### <font color="${colorTag}">${payload.title}</font>`,
        `> 团队：${payload.teamName}`,
        payload.serviceName ? `> 服务：${payload.serviceName}${payload.envName ? `（${payload.envName}）` : ''}` : '',
        `> 详情：${payload.body}`,
        `> 时间：${timeStr}`,
      ]
        .filter(Boolean)
        .join('\n');
      return {
        bodyText: JSON.stringify({ msgtype: 'markdown', markdown: { content: md } }),
        extraHeaders,
        queryAppend,
      };
    }

    if (format === 'dingtalk') {
      const md = [
        `### ${payload.title}`,
        `- 团队：${payload.teamName}`,
        payload.serviceName ? `- 服务：${payload.serviceName}${payload.envName ? `（${payload.envName}）` : ''}` : '',
        `- 详情：${payload.body}`,
        `- 时间：${timeStr}`,
      ]
        .filter(Boolean)
        .join('\n');
      if (secret) {
        const ts = String(payload.timestamp);
        const sign = crypto
          .createHmac('sha256', secret)
          .update(`${ts}\n${secret}`)
          .digest('base64');
        queryAppend = `timestamp=${encodeURIComponent(ts)}&sign=${encodeURIComponent(sign)}`;
      }
      return {
        bodyText: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title: payload.title, text: md },
        }),
        extraHeaders,
        queryAppend,
      };
    }

    if (format === 'feishu') {
      const content = [
        payload.title,
        `团队：${payload.teamName}`,
        payload.serviceName ? `服务：${payload.serviceName}${payload.envName ? `（${payload.envName}）` : ''}` : '',
        payload.body,
        `时间：${timeStr}`,
      ]
        .filter(Boolean)
        .join('\n');
      const bodyObj: Record<string, unknown> = {
        msg_type: 'text',
        content: { text: content },
      };
      if (secret) {
        const tsSec = String(Math.floor(payload.timestamp / 1000));
        const sign = crypto
          .createHmac('sha256', `${tsSec}\n${secret}`)
          .update('')
          .digest('base64');
        bodyObj.timestamp = tsSec;
        bodyObj.sign = sign;
      }
      return {
        bodyText: JSON.stringify(bodyObj),
        extraHeaders,
        queryAppend,
      };
    }

    const bodyText = JSON.stringify(payload);
    if (secret) {
      const sig = crypto.createHmac('sha256', secret).update(bodyText).digest('hex');
      extraHeaders['X-Service-Router-Signature'] = `sha256=${sig}`;
    }
    return { bodyText, extraHeaders, queryAppend };
  }

  private isWebhookAddressAllowed(host: string, address: string): boolean {
    if (isForbiddenProbeAddress(address)) return false;
    if (isPrivateAddress(address)) return true;
    if (!this.config.allowProbeExternalHosts) return false;
    if (isLoopbackAddress(address)) {
      return isExplicitLoopbackHost(host);
    }
    return true;
  }

  async deliverWebhook(params: {
    webhookUrl: string;
    format: WebhookFormat;
    secret: string | null;
    payload: WebhookEventPayload;
  }): Promise<{ ok: boolean; httpStatus: number | null; latencyMs: number; error?: string }> {
    const start = performance.now();
    let parsed: URL;
    try {
      parsed = this.validateWebhookUrlFormat(params.webhookUrl);
    } catch (err) {
      return {
        ok: false,
        httpStatus: null,
        latencyMs: Math.round(performance.now() - start),
        error: err instanceof Error ? err.message : 'Webhook 地址无效',
      };
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const controller = new AbortController();
    const deadline = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    const timer = setTimeout(() => controller.abort(), 5000);

    try {
      const address = isIP(host)
        ? host
        : (await Promise.race([lookup(host, { order: 'ipv4first' }), deadline])).address;
      if (!this.isWebhookAddressAllowed(host, address)) {
        return {
          ok: false,
          httpStatus: null,
          latencyMs: Math.round(performance.now() - start),
          error: '目标 Webhook 地址不在允许的内网或已放行外联范围内，已拦截',
        };
      }

      const { bodyText, extraHeaders, queryAppend } = this.buildWebhookBody(
        params.format,
        params.payload,
        params.secret,
      );
      const bodyBuf = Buffer.from(bodyText, 'utf8');
      let requestPath = parsed.pathname + parsed.search;
      if (queryAppend) {
        requestPath += (parsed.search ? '&' : '?') + queryAppend;
      }

      const transport = parsed.protocol === 'https:' ? https : http;
      const statusCode = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          fn();
        };
        const req = transport.request(
          {
            hostname: address,
            port: parsed.port || undefined,
            servername: isIP(host) ? '' : host,
            rejectUnauthorized: true,
            method: 'POST',
            path: requestPath,
            agent: false,
            signal: controller.signal,
            headers: {
              Host: parsed.host,
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': String(bodyBuf.byteLength),
              'User-Agent': 'ServiceRouter-Webhook/1.0',
              Connection: 'close',
              ...extraHeaders,
            },
          },
          (res) => {
            const code = res.statusCode ?? 0;
            res.on('error', () => {});
            finish(() => resolve(code));
            res.destroy();
            req.destroy();
          },
        );
        req.on('error', (err) => finish(() => reject(err)));
        req.end(bodyBuf);
      });

      const ok = statusCode >= 200 && statusCode < 300;
      return {
        ok,
        httpStatus: statusCode,
        latencyMs: Math.round(performance.now() - start),
        ...(ok ? {} : { error: `目标服务返回 HTTP ${statusCode}` }),
      };
    } catch (err) {
      return {
        ok: false,
        httpStatus: null,
        latencyMs: Math.round(performance.now() - start),
        error: controller.signal.aborted
          ? '发送超时（5 秒内未响应）'
          : err instanceof Error
            ? `连接失败：${err.message}`
            : 'Webhook 发送失败',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async testWebhook(
    ctx: AuthContext,
    teamId: string,
    input: TestWebhookRequest,
    requestId: string,
  ): Promise<{ ok: boolean; httpStatus: number | null; latencyMs: number; error?: string }> {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    this.validateWebhookUrlFormat(input.webhookUrl);

    let secret: string | null = null;
    if (input.webhookSecret && input.webhookSecret.trim()) {
      secret = input.webhookSecret.trim();
    } else if (input.useSavedSecret) {
      secret = this.decryptTeamWebhookSecret(teamId, this.getRawStoredPolicy(teamId));
    }

    const teamRow = this.appDb.db
      .prepare('SELECT name FROM teams WHERE id = ?')
      .get(teamId) as { name: string } | undefined;

    const result = await this.deliverWebhook({
      webhookUrl: input.webhookUrl,
      format: input.webhookFormat,
      secret,
      payload: {
        event: 'test',
        severity: 'info',
        teamId,
        teamName: teamRow?.name ?? teamId,
        title: `【连通性测试】${this.config.systemName} 告警通道正常`,
        body: `由 ${ctx.user.display_name} 发起测试通知，当前 Webhook 通道工作正常。`,
        timestamp: Date.now(),
      },
    });

    this.audit.record({
      requestId,
      teamId,
      actorUserId: ctx.user.id,
      actorDisplayName: ctx.user.display_name,
      action: 'monitor.webhook.test',
      objectType: 'team',
      objectId: teamId,
      objectLabel: new URL(input.webhookUrl).host,
      result: result.ok ? 'success' : 'error',
      reasonCode: result.ok ? null : 'WEBHOOK_TEST_FAILED',
    });

    return result;
  }
}
