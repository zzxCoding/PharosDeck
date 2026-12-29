import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  DEFAULT_SERVICE_GROUPS,
  MIGRATION_FILE_BYTES,
  MIGRATION_PAYLOAD_BYTES,
  type BrandingDto,
  type ExportMigrationBackupResponse,
  type ImportMigrationBackupResult,
  type ImportMigrationMode,
  type MigrationBundleCounts,
  type MigrationPreviewDto,
  type MigrationProbeHistoryMeta,
  type MigrationProbeHistoryMode,
} from '@service-router/contracts';
import type { ServerConfig } from '../../config/index.js';
import {
  decryptEnvelope,
  encryptEnvelope,
  generateId,
  type EncryptedEnvelope,
  type MasterKeyRing,
} from '../../crypto/index.js';
import { backfillProbeRollups, type AppDatabase } from '../../db/database.js';
import { badRequestError } from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import { FAVICON_FILE_PATTERN } from '../catalog/favicon-fetcher.js';

const ARCHIVE_FORMAT = 'service-router-migration' as const;
const ARCHIVE_VERSION = 1 as const;
// 压缩前和加密封装后分别校验，与导入端使用相同上限。
export function checkMigrationSize(bytes: number, stage: 'payload' | 'file'): void {
  const limit = stage === 'payload' ? MIGRATION_PAYLOAD_BYTES : MIGRATION_FILE_BYTES;
  if (bytes > limit) {
    throw badRequestError(
      `${stage === 'payload' ? '解压后数据' : '迁移文件'}超过 ${limit / 1024 / 1024} MiB，请选择仅业务数据或减少审计、图标等导出内容`,
      'MIGRATION_TOO_LARGE',
    );
  }
}
const MAX_TOTAL_FAVICON_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_FAVICON_BYTES = 256 * 1024;
const PROBE_HISTORY_RAW_CAPS: Record<MigrationProbeHistoryMode, number> = {
  business_only: 0,
  rollups_only: 0,
  '24h': 50_000,
  '7d': 200_000,
};

interface MigrationArchiveEnvelope {
  format: typeof ARCHIVE_FORMAT;
  version: typeof ARCHIVE_VERSION;
  exportedAt: number;
  sourceAppVersion: string;
  sourceInstallId: string;
  compression: 'gzip';
  kdf: {
    alg: 'scrypt';
    N: number;
    r: number;
    p: number;
    salt: string;
  };
  cipher: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

interface ExportedUserRow {
  id: string;
  username: string;
  display_name: string;
  job_title: string;
  avatar_color: string;
  password_hash: string | null;
  is_platform_admin: number;
  status: 'pending_activation' | 'active' | 'frozen' | 'recovery_locked';
  totp_enabled: number;
  totp_seed_plaintext: string | null;
  totp_seed_version: number;
  totp_last_step: number | null;
  totp_pending_plaintext: string | null;
  totp_pending_version: number;
  failed_login_count: number;
  locked_until: number | null;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
  removed_at: number | null;
}

interface ExportedRecoveryCodeRow {
  id: string;
  user_id: string;
  code_hash: string;
  used_at: number | null;
  created_at: number;
}

interface ExportedTeamRow {
  id: string;
  name: string;
  slug: string;
  mcp_enabled: number;
  require_totp_for_all: number;
  created_at: number;
  updated_at: number;
}

interface ExportedMembershipRow {
  id: string;
  team_id: string;
  user_id: string;
  status: 'active' | 'removed';
  service_access_mode?: 'all' | 'selected';
  joined_at: number;
  removed_at: number | null;
}

interface ExportedMemberServiceAccessRow {
  membership_id: string;
  team_id: string;
  service_id: string;
  granted_by_membership_id: string | null;
  created_at: number;
}

interface ExportedMemberRoleRow {
  membership_id: string;
  role: 'member' | 'directory_maintainer' | 'grant_manager' | 'auditor';
}

interface ExportedEnvironmentRow {
  id: string;
  team_id: string;
  name: string;
  is_production: number;
  is_general: number;
  sort_order: number;
  created_at: number;
}

interface ExportedServiceGroupRow {
  id: string;
  team_id: string;
  name: string;
  color: string;
  sort_order: number;
  created_at: number;
}

interface ExportedServiceRow {
  id: string;
  team_id: string;
  name: string;
  aliases_json: string;
  tags_json: string;
  group_name: string;
  description: string;
  runbook_md?: string;
  icon: string;
  color: string;
  owner_membership_id: string | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

interface ExportedServiceEnvironmentRow {
  id: string;
  team_id: string;
  service_id: string;
  env_id: string;
  created_at: number;
}

interface ExportedUserServiceOrderRow {
  user_id: string;
  team_id: string;
  service_id: string;
  sort_order: number;
  updated_at: number;
}

interface ExportedEntryRow {
  id: string;
  team_id: string;
  service_env_id: string;
  label: string;
  url: string;
  host: string;
  port: number | null;
  protocol: string;
  is_legacy_http: number;
  icon: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

interface ExportedFavoriteRow {
  user_id: string;
  entry_id: string;
  created_at: number;
}

interface ExportedRecentEntryRow {
  user_id: string;
  entry_id: string;
  opened_at: number;
}

interface ExportedWorkspaceRow {
  id: string;
  team_id: string;
  scope: 'personal' | 'team';
  owner_user_id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  env_id: string | null;
  runbook_md: string;
  checklist_json: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface ExportedWorkspaceEntryRow {
  workspace_id: string;
  team_id: string;
  entry_id: string;
  sort_order: number;
  note: string;
  created_at: number;
}

interface ExportedServiceQuickLinkRow {
  id: string;
  team_id: string;
  service_id: string;
  env_id: string | null;
  label: string;
  url_template: string;
  host: string;
  params_json: string;
  description: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface ExportedWorkspaceQuickLinkRow {
  workspace_id: string;
  team_id: string;
  quick_link_id: string;
  sort_order: number;
  created_at: number;
}

interface ExportedCredentialRow {
  id: string;
  team_id: string;
  env_id: string;
  name: string;
  kind: 'password' | 'api_key' | 'token' | 'ssh_key';
  purpose: string;
  owner_membership_id: string | null;
  expires_at: number | null;
  status: 'active' | 'disabled';
  current_version: number;
  available_fields_json: string;
  payload_plaintext: string | null;
  created_by_user_id: string;
  created_at: number;
  updated_at: number;
  deleted_at?: number | null;
}

interface ExportedCredentialBindingRow {
  id: string;
  team_id: string;
  env_id: string;
  credential_id: string;
  service_env_id: string;
  usage_note: string;
  created_at: number;
}

interface ExportedCredentialGrantRow {
  id: string;
  team_id: string;
  credential_id: string;
  membership_id: string;
  action: 'reveal' | 'update';
  expires_at: number | null;
  granted_by_membership_id: string;
  created_at: number;
  revoked_at: number | null;
  revoked_by_user_id: string | null;
}

interface ExportedCredentialRotationRow {
  id: string;
  team_id: string;
  credential_id: string;
  status: 'in_progress' | 'completed' | 'cancelled';
  note: string;
  started_by_user_id: string;
  old_value_revoked_confirmed: number;
  snapshot_binding_ids_json: string;
  created_at: number;
  completed_at: number | null;
}

interface ExportedCredentialRotationTargetRow {
  id: string;
  rotation_id: string;
  service_env_id: string;
  service_name_snapshot: string;
  env_name_snapshot: string;
  status: 'pending' | 'switched' | 'verified' | 'reconfirm_required';
  note: string;
  updated_by_user_id: string | null;
  updated_at: number;
}

interface ExportedHandoverChecklistRow {
  id: string;
  team_id: string;
  target_user_id: string;
  target_display_name: string;
  reason: string;
  status: 'open' | 'completed';
  items_json: string;
  created_at: number;
  completed_at: number | null;
}

interface ExportedMcpConnectionRow {
  id: string;
  team_id: string;
  membership_id: string;
  user_id: string;
  client_name: string;
  token_hash: string;
  allowed_tools_json: string;
  expires_at: number | null;
  created_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
}

interface ExportedMcpProposalRow {
  id: string;
  code: string;
  team_id: string;
  connection_id: string | null;
  submitted_by_user_id: string;
  submitted_by_membership_id: string;
  service_name: string;
  env_id: string;
  entry_url: string;
  group_name: string;
  description: string;
  proposal_kind?: string;
  payload_json?: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewed_by_user_id: string | null;
  created_service_id: string | null;
  created_at: number;
  reviewed_at: number | null;
}

interface ExportedPlatformSettingRow {
  key: string;
  value_json: string;
  updated_by_user_id: string | null;
  updated_at: number;
}

interface ExportedAuditEventRow {
  id: string;
  request_id: string;
  team_id: string | null;
  actor_user_id: string | null;
  actor_display_name: string;
  action: string;
  object_type: string;
  object_id: string | null;
  object_label: string;
  result: 'success' | 'denied' | 'error';
  reason_code: string | null;
  created_at: number;
}

interface ExportedEntryProbeHistoryRow {
  id: string;
  team_id: string;
  service_id: string;
  service_env_id: string;
  entry_id: string;
  state: string;
  http_status: number | null;
  latency_ms: number | null;
  error_message: string;
  cert_expires_at: number | null;
  cert_days_remaining: number | null;
  in_maintenance: number;
  checked_at: number;
}

interface ExportedEntryProbeHourlyRow {
  entry_id: string;
  bucket_start: number;
  team_id: string;
  service_id: string;
  total_checks: number;
  up_checks: number;
  failed_checks: number;
  maint_checks: number;
  latency_sum: number;
  latency_count: number;
}

interface ExportedEntryProbeDailyRow {
  entry_id: string;
  day_start: number;
  team_id: string;
  service_id: string;
  total_checks: number;
  up_checks: number;
  failed_checks: number;
  maint_checks: number;
  latency_sum: number;
  latency_count: number;
}

interface ExportedEntryHealthStateRow {
  entry_id: string;
  team_id: string;
  service_id: string;
  service_env_id: string;
  entry_url: string;
  health_phase: string;
  consecutive_failures: number;
  consecutive_successes: number;
  last_state: string;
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

interface ExportedHealthIncidentRow {
  id: string;
  team_id: string;
  service_id: string;
  service_env_id: string;
  entry_id: string;
  service_name_snapshot: string;
  env_name_snapshot: string;
  is_production_snapshot: number;
  entry_label_snapshot: string;
  entry_url_snapshot: string;
  status: string;
  trigger_state: string;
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

interface ExportedIncidentUpdateRow {
  id: string;
  incident_id: string;
  team_id: string;
  kind: string;
  message: string;
  actor_user_id: string | null;
  actor_display_name: string;
  created_at: number;
}

interface ExportedMaintenanceWindowRow {
  id: string;
  team_id: string;
  title: string;
  description: string;
  scope_type: 'all' | 'services';
  service_ids_json: string;
  env_id: string | null;
  start_at: number;
  end_at: number;
  pause_notifications: number;
  status: string;
  created_by_user_id: string | null;
  created_by_name: string;
  created_at: number;
  updated_at: number;
}

interface ExportedNotificationRow {
  id: string;
  team_id: string;
  user_id: string;
  kind: string;
  severity: string;
  title: string;
  body: string;
  service_id: string | null;
  incident_id: string | null;
  entry_id: string | null;
  read_at: number | null;
  created_at: number;
}

interface MigrationPayloadV1 {
  formatVersion: 1;
  exportedAt: number;
  sourceAppVersion: string;
  sourceInstallId: string;
  users: ExportedUserRow[];
  recoveryCodes: ExportedRecoveryCodeRow[];
  teams: ExportedTeamRow[];
  teamMemberships: ExportedMembershipRow[];
  teamMemberRoles: ExportedMemberRoleRow[];
  memberServiceAccess?: ExportedMemberServiceAccessRow[];
  environments: ExportedEnvironmentRow[];
  serviceGroups?: ExportedServiceGroupRow[];
  services: ExportedServiceRow[];
  serviceEnvironments: ExportedServiceEnvironmentRow[];
  userServiceOrders: ExportedUserServiceOrderRow[];
  entries: ExportedEntryRow[];
  favorites: ExportedFavoriteRow[];
  recentEntries: ExportedRecentEntryRow[];
  workspaces?: ExportedWorkspaceRow[];
  workspaceEntries?: ExportedWorkspaceEntryRow[];
  serviceQuickLinks?: ExportedServiceQuickLinkRow[];
  workspaceQuickLinks?: ExportedWorkspaceQuickLinkRow[];
  entryProbeHistory?: ExportedEntryProbeHistoryRow[];
  entryProbeHourly?: ExportedEntryProbeHourlyRow[];
  entryProbeDaily?: ExportedEntryProbeDailyRow[];
  probeHistoryMeta?: MigrationProbeHistoryMeta;
  entryHealthStates?: ExportedEntryHealthStateRow[];
  healthIncidents?: ExportedHealthIncidentRow[];
  incidentUpdates?: ExportedIncidentUpdateRow[];
  maintenanceWindows?: ExportedMaintenanceWindowRow[];
  notifications?: ExportedNotificationRow[];
  credentials: ExportedCredentialRow[];
  credentialBindings: ExportedCredentialBindingRow[];
  credentialGrants: ExportedCredentialGrantRow[];
  credentialRotations: ExportedCredentialRotationRow[];
  credentialRotationTargets: ExportedCredentialRotationTargetRow[];
  handoverChecklists: ExportedHandoverChecklistRow[];
  mcpConnections: ExportedMcpConnectionRow[];
  mcpProposals: ExportedMcpProposalRow[];
  platformSettings: ExportedPlatformSettingRow[];
  auditEvents: ExportedAuditEventRow[];
  favicons: Record<string, string>;
}

export interface MigrationActor {
  userId: string;
  username: string;
  displayName: string;
  sessionId: string;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function buildArchiveAad(header: {
  format: string;
  version: number;
  exportedAt: number;
  sourceAppVersion: string;
  sourceInstallId: string;
  compression: string;
  kdf: MigrationArchiveEnvelope['kdf'];
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      format: header.format,
      version: header.version,
      exportedAt: header.exportedAt,
      sourceAppVersion: header.sourceAppVersion,
      sourceInstallId: header.sourceInstallId,
      compression: header.compression,
      kdf: header.kdf,
    }),
    'utf8',
  );
}

function deriveArchiveKey(
  passphrase: string,
  salt: Buffer,
  params: { N: number; r: number; p: number },
): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: 128 * 1024 * 1024,
  });
}

function encryptMigrationPayload(
  payload: MigrationPayloadV1,
  passphrase: string,
  fastKdfForTests: boolean,
): string {
  const kdfParams = {
    alg: 'scrypt' as const,
    N: fastKdfForTests ? 1024 : 32768,
    r: 8,
    p: 1,
  };
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const kdf = {
    ...kdfParams,
    salt: salt.toString('base64'),
  };
  const header = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exportedAt: payload.exportedAt,
    sourceAppVersion: payload.sourceAppVersion,
    sourceInstallId: payload.sourceInstallId,
    compression: 'gzip' as const,
    kdf,
  };

  const json = JSON.stringify(payload);
  checkMigrationSize(Buffer.byteLength(json), 'payload');
  const compressed = zlib.gzipSync(Buffer.from(json), { level: 6 });
  const key = deriveArchiveKey(passphrase, salt, kdfParams);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(buildArchiveAad(header));
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope: MigrationArchiveEnvelope = {
      ...header,
      cipher: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
    return JSON.stringify(envelope, null, 2);
  } finally {
    key.fill(0);
  }
}

function decryptMigrationPayload(bundleText: string, passphrase: string): MigrationPayloadV1 {
  let raw: unknown;
  try {
    raw = JSON.parse(bundleText);
  } catch {
    throw badRequestError('备份文件格式无效，请选择完整的 .srbak 迁移备份文件', 'INVALID_MIGRATION_FILE');
  }

  if (!raw || typeof raw !== 'object') {
    throw badRequestError('备份文件结构无效', 'INVALID_MIGRATION_FILE');
  }
  const env = raw as Partial<MigrationArchiveEnvelope>;
  if (
    env.format !== ARCHIVE_FORMAT ||
    env.version !== ARCHIVE_VERSION ||
    env.cipher !== 'aes-256-gcm' ||
    env.compression !== 'gzip' ||
    !env.kdf ||
    env.kdf.alg !== 'scrypt' ||
    typeof env.kdf.salt !== 'string' ||
    typeof env.iv !== 'string' ||
    typeof env.tag !== 'string' ||
    typeof env.ciphertext !== 'string' ||
    typeof env.exportedAt !== 'number' ||
    typeof env.sourceAppVersion !== 'string' ||
    typeof env.sourceInstallId !== 'string'
  ) {
    throw badRequestError('不是受支持的 PharosDeck 迁移备份包（.srbak v1）', 'INVALID_MIGRATION_FILE');
  }

  const { N, r, p } = env.kdf;
  if (
    !isPowerOfTwo(N) ||
    N < 1024 ||
    N > 65536 ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > 8 ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > 4
  ) {
    throw badRequestError('备份包的加密参数超出安全范围', 'INVALID_MIGRATION_FILE');
  }

  const salt = Buffer.from(env.kdf.salt, 'base64');
  const iv = Buffer.from(env.iv, 'base64');
  const tag = Buffer.from(env.tag, 'base64');
  const ciphertext = Buffer.from(env.ciphertext, 'base64');
  if (salt.length < 8 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw badRequestError('备份包密文结构损坏', 'INVALID_MIGRATION_FILE');
  }

  const key = deriveArchiveKey(passphrase, salt, { N, r, p });
  let compressed: Buffer;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(
      buildArchiveAad({
        format: env.format,
        version: env.version,
        exportedAt: env.exportedAt,
        sourceAppVersion: env.sourceAppVersion,
        sourceInstallId: env.sourceInstallId,
        compression: env.compression,
        kdf: env.kdf,
      }),
    );
    decipher.setAuthTag(tag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw badRequestError('备份口令错误，或备份文件已被篡改/损坏', 'INVALID_MIGRATION_PASSPHRASE');
  } finally {
    key.fill(0);
  }

  let jsonText: string;
  try {
    const decompressed = zlib.gunzipSync(compressed, { maxOutputLength: MIGRATION_PAYLOAD_BYTES });
    jsonText = decompressed.toString('utf8');
  } catch {
    throw badRequestError('备份包解压失败，文件可能已损坏或超出体积上限', 'CORRUPTED_MIGRATION_BUNDLE');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw badRequestError('备份包内部数据损坏', 'CORRUPTED_MIGRATION_BUNDLE');
  }

  const payload = parsed as Partial<MigrationPayloadV1>;
  const requiredArrays: Array<keyof MigrationPayloadV1> = [
    'users',
    'recoveryCodes',
    'teams',
    'teamMemberships',
    'teamMemberRoles',
    'environments',
    'services',
    'serviceEnvironments',
    'userServiceOrders',
    'entries',
    'favorites',
    'recentEntries',
    'credentials',
    'credentialBindings',
    'credentialGrants',
    'credentialRotations',
    'credentialRotationTargets',
    'handoverChecklists',
    'mcpConnections',
    'mcpProposals',
    'platformSettings',
    'auditEvents',
  ];
  if (payload.formatVersion !== 1 || typeof payload.favicons !== 'object' || !payload.favicons) {
    throw badRequestError('备份包内容版本不受支持', 'CORRUPTED_MIGRATION_BUNDLE');
  }
  for (const field of requiredArrays) {
    if (!Array.isArray(payload[field])) {
      throw badRequestError(`备份包缺少必要数据段：${field}`, 'CORRUPTED_MIGRATION_BUNDLE');
    }
  }

  return payload as MigrationPayloadV1;
}

function summarizePayloadCounts(payload: MigrationPayloadV1): MigrationBundleCounts {
  return {
    users: payload.users.filter((u) => u.removed_at === null).length,
    teams: payload.teams.length,
    environments: payload.environments.length,
    services: payload.services.filter((s) => s.archived_at === null).length,
    entries: payload.entries.filter((e) => e.archived_at === null).length,
    credentials: payload.credentials.filter((c) => (c.deleted_at ?? null) === null).length,
    bindings: payload.credentialBindings.length,
    grants: payload.credentialGrants.filter((g) => g.revoked_at === null).length,
    mcpConnections: payload.mcpConnections.filter((c) => c.revoked_at === null).length,
    favicons: Object.keys(payload.favicons).length,
    auditEvents: payload.auditEvents.length,
  };
}

function collectCachedFavicons(faviconDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(faviconDir)) return result;

  let totalBytes = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(faviconDir).sort();
  } catch {
    return result;
  }

  for (const fileName of entries) {
    if (!FAVICON_FILE_PATTERN.test(fileName)) continue;
    const fullPath = path.join(faviconDir, fileName);
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_SINGLE_FAVICON_BYTES) continue;
      if (totalBytes + st.size > MAX_TOTAL_FAVICON_BYTES) break;
      const buf = fs.readFileSync(fullPath);
      result[fileName] = buf.toString('base64');
      totalBytes += buf.length;
    } catch {
      // skip unreadable favicon files
    }
  }
  return result;
}

function writeRestoredFavicons(
  faviconDir: string,
  favicons: Record<string, string>,
  overwriteExisting: boolean,
): number {
  let written = 0;
  let totalBytes = 0;
  fs.mkdirSync(faviconDir, { recursive: true });
  for (const [fileName, base64] of Object.entries(favicons)) {
    if (!FAVICON_FILE_PATTERN.test(fileName) || typeof base64 !== 'string') continue;
    const targetPath = path.join(faviconDir, fileName);
    if (!overwriteExisting && fs.existsSync(targetPath)) continue;
    const buf = Buffer.from(base64, 'base64');
    if (buf.length === 0 || buf.length > MAX_SINGLE_FAVICON_BYTES) continue;
    if (totalBytes + buf.length > MAX_TOTAL_FAVICON_BYTES) break;
    fs.writeFileSync(targetPath, buf, { mode: 0o600 });
    totalBytes += buf.length;
    written++;
  }
  return written;
}

function exportMonitorSettingForMigration(
  ps: ExportedPlatformSettingRow,
  keyRing: MasterKeyRing,
): ExportedPlatformSettingRow {
  if (!ps.key.startsWith('entry_monitor:')) return ps;
  const teamId = ps.key.slice('entry_monitor:'.length);
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(ps.value_json) as Record<string, unknown>;
  } catch {
    throw badRequestError(
      `监控配置（${ps.key}）JSON 格式损坏，已中止导出以避免迁移不一致`,
      'MIGRATION_MONITOR_SETTING_CORRUPT',
    );
  }
  if (!obj || typeof obj !== 'object' || !obj.webhookSecretEnvelope) {
    return ps;
  }
  let plain: string;
  try {
    plain = decryptEnvelope(
      keyRing,
      {
        formatVersion: 1,
        purpose: 'webhook_secret',
        scopeId: teamId,
        objectId: 'monitor_webhook',
        recordVersion: 1,
      },
      obj.webhookSecretEnvelope as EncryptedEnvelope,
    );
  } catch {
    throw badRequestError(
      `团队（${teamId}）的 Webhook 密钥信封无法使用当前主密钥解密，已中止导出`,
      'MIGRATION_WEBHOOK_SECRET_DECRYPT_FAILED',
    );
  }
  const { webhookSecretEnvelope: _drop, ...rest } = obj;
  return {
    ...ps,
    value_json: JSON.stringify({ ...rest, webhookSecretPlaintext: plain }),
  };
}

function importMonitorSettingForMigration(
  targetTeamId: string,
  rawValueJson: string,
  keyRing: MasterKeyRing,
): string {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(rawValueJson) as Record<string, unknown>;
  } catch {
    throw badRequestError(
      `监控配置（team=${targetTeamId}）格式无效，已中止导入并回滚`,
      'MIGRATION_MONITOR_SETTING_INVALID',
    );
  }
  if (!obj || typeof obj !== 'object') {
    throw badRequestError(
      `监控配置（team=${targetTeamId}）结构无效，已中止导入并回滚`,
      'MIGRATION_MONITOR_SETTING_INVALID',
    );
  }

  let outputJson: string;
  if ('webhookSecretPlaintext' in obj && obj.webhookSecretPlaintext !== null && obj.webhookSecretPlaintext !== undefined) {
    if (typeof obj.webhookSecretPlaintext !== 'string') {
      throw badRequestError(
        `监控配置（team=${targetTeamId}）Webhook 密钥类型无效，拒绝写入`,
        'MIGRATION_WEBHOOK_SECRET_INVALID',
      );
    }
    const { webhookSecretPlaintext, webhookSecretEnvelope: _oldEnv, ...rest } = obj;
    try {
      const env = encryptEnvelope(
        keyRing,
        {
          formatVersion: 1,
          purpose: 'webhook_secret',
          scopeId: targetTeamId,
          objectId: 'monitor_webhook',
          recordVersion: 1,
        },
        webhookSecretPlaintext,
      );
      outputJson = JSON.stringify({ ...rest, webhookSecretEnvelope: env });
    } catch {
      throw badRequestError(
        `监控配置（team=${targetTeamId}）Webhook 密钥重新加密失败，已中止导入并回滚`,
        'MIGRATION_WEBHOOK_SECRET_ENCRYPT_FAILED',
      );
    }
  } else {
    const { webhookSecretPlaintext: _dropPlain, ...rest } = obj;
    outputJson = JSON.stringify(rest);
  }

  // 落库前强校验：绝不允许任何明文 Webhook 密钥字段写入数据库
  if (outputJson.includes('webhookSecretPlaintext')) {
    throw badRequestError(
      '检测到未加密的 Webhook 密钥字段，已强制中止导入并回滚',
      'MIGRATION_PLAINTEXT_WEBHOOK_FORBIDDEN',
    );
  }
  return outputJson;
}

export function exportMigrationBundle(options: {
  appDb: AppDatabase;
  keyRing: MasterKeyRing;
  config: ServerConfig;
  audit: AuditService;
  passphrase: string;
  includeAudit: boolean;
  includeFavicons: boolean;
  probeHistoryMode?: MigrationProbeHistoryMode;
  maxRawRowsOverride?: number;
  actor: { userId: string | null; displayName: string };
  requestId: string;
}): ExportMigrationBackupResponse {
  const {
    appDb,
    keyRing,
    config,
    audit,
    passphrase,
    includeAudit,
    includeFavicons,
    probeHistoryMode = '24h',
    maxRawRowsOverride,
    actor,
    requestId,
  } = options;
  const meta = appDb.getInstallMeta()!;
  const now = Date.now();

  const rawUsers = appDb.db
    .prepare(
      `SELECT id, username, display_name, job_title, avatar_color, password_hash,
              is_platform_admin, status, totp_enabled, totp_seed_envelope, totp_seed_version,
              totp_last_step, totp_pending_envelope, totp_pending_version,
              failed_login_count, locked_until, created_at, updated_at, last_login_at, removed_at
       FROM users ORDER BY created_at ASC, id ASC`,
    )
    .all() as Array<
    Omit<ExportedUserRow, 'totp_seed_plaintext' | 'totp_pending_plaintext'> & {
      totp_seed_envelope: string | null;
      totp_pending_envelope: string | null;
    }
  >;

  const users: ExportedUserRow[] = rawUsers.map((u) => {
    const totpSeedPlaintext = u.totp_seed_envelope
      ? decryptEnvelope(
          keyRing,
          {
            formatVersion: 1,
            purpose: 'totp_seed',
            scopeId: u.id,
            objectId: 'totp_seed',
            recordVersion: u.totp_seed_version,
          },
          JSON.parse(u.totp_seed_envelope) as EncryptedEnvelope,
        )
      : null;

    const totpPendingPlaintext = u.totp_pending_envelope
      ? decryptEnvelope(
          keyRing,
          {
            formatVersion: 1,
            purpose: 'totp_seed',
            scopeId: u.id,
            objectId: 'totp_pending',
            recordVersion: u.totp_pending_version,
          },
          JSON.parse(u.totp_pending_envelope) as EncryptedEnvelope,
        )
      : null;

    return {
      id: u.id,
      username: u.username,
      display_name: u.display_name,
      job_title: u.job_title,
      avatar_color: u.avatar_color,
      password_hash: u.password_hash,
      is_platform_admin: u.is_platform_admin,
      status: u.status,
      totp_enabled: u.totp_enabled,
      totp_seed_plaintext: totpSeedPlaintext,
      totp_seed_version: u.totp_seed_version,
      totp_last_step: u.totp_last_step,
      totp_pending_plaintext: totpPendingPlaintext,
      totp_pending_version: u.totp_pending_version,
      failed_login_count: u.failed_login_count,
      locked_until: u.locked_until,
      created_at: u.created_at,
      updated_at: u.updated_at,
      last_login_at: u.last_login_at,
      removed_at: u.removed_at,
    };
  });

  const rawCredentials = appDb.db
    .prepare(
      `SELECT id, team_id, env_id, name, kind, purpose, owner_membership_id,
              expires_at, status, current_version, available_fields_json,
              payload_envelope_json, created_by_user_id, created_at, updated_at, deleted_at
       FROM credentials ORDER BY created_at ASC, id ASC`,
    )
    .all() as Array<
    Omit<ExportedCredentialRow, 'payload_plaintext'> & {
      payload_envelope_json: string;
      deleted_at: number | null;
    }
  >;

  const credentials: ExportedCredentialRow[] = rawCredentials.map((c) => {
    const isDeleted = c.deleted_at !== null || !c.payload_envelope_json;
    const payloadPlaintext = isDeleted
      ? null
      : decryptEnvelope(
          keyRing,
          {
            formatVersion: 1,
            purpose: 'credential_payload',
            scopeId: c.team_id,
            objectId: c.id,
            recordVersion: c.current_version,
          },
          JSON.parse(c.payload_envelope_json) as EncryptedEnvelope,
        );
    return {
      id: c.id,
      team_id: c.team_id,
      env_id: c.env_id,
      name: c.name,
      kind: c.kind,
      purpose: c.purpose,
      owner_membership_id: c.owner_membership_id,
      expires_at: c.expires_at,
      status: c.status,
      current_version: c.current_version,
      available_fields_json: c.available_fields_json,
      payload_plaintext: payloadPlaintext,
      created_by_user_id: c.created_by_user_id,
      created_at: c.created_at,
      updated_at: c.updated_at,
      deleted_at: c.deleted_at,
    };
  });

  // 监控探测历史按所选分级导出，并计算精确的截断与聚合统计元数据
  const businessOnly = probeHistoryMode === 'business_only';
  const rawWindowMs = probeHistoryMode === '24h' ? 86_400_000 : 7 * 86_400_000;
  const rawSince = now - rawWindowMs;
  const rawLimit =
    maxRawRowsOverride !== undefined && maxRawRowsOverride >= 0
      ? maxRawRowsOverride
      : PROBE_HISTORY_RAW_CAPS[probeHistoryMode];
  const totalRawCount = businessOnly ? 0 : (
    appDb.db
      .prepare('SELECT COUNT(*) AS cnt FROM entry_probe_history WHERE checked_at >= ?')
      .get(rawSince) as { cnt: number }
  ).cnt;
  // 每个聚合对象仅字段名和 JSON 分隔符就超过 140 字节，超大库提前拒绝，避免装载整表。
  if (!businessOnly) {
    const buckets = appDb.db.prepare(
      `SELECT (SELECT COUNT(*) FROM entry_probe_hourly WHERE bucket_start >= ?) +
              (SELECT COUNT(*) FROM entry_probe_daily WHERE day_start >= ?) AS total`,
    ).get(now - 90 * 86_400_000, now - 365 * 86_400_000) as { total: number };
    checkMigrationSize(buckets.total * 140, 'payload');
  }
  const entryProbeHistory: ExportedEntryProbeHistoryRow[] =
    businessOnly || probeHistoryMode === 'rollups_only' || rawLimit === 0
      ? []
      : (appDb.db
          .prepare(
            `SELECT id, team_id, service_id, service_env_id, entry_id, state, http_status,
                    latency_ms, error_message, cert_expires_at, cert_days_remaining, in_maintenance, checked_at
             FROM entry_probe_history
             WHERE checked_at >= ?
             ORDER BY checked_at DESC
             LIMIT ?`,
          )
          .all(rawSince, rawLimit) as unknown as ExportedEntryProbeHistoryRow[]);
  const entryProbeHourly = businessOnly ? [] : appDb.db
    .prepare(
      `SELECT entry_id, bucket_start, team_id, service_id, total_checks, up_checks,
              failed_checks, maint_checks, latency_sum, latency_count
       FROM entry_probe_hourly
       WHERE bucket_start >= ?`,
    )
    .all(now - 90 * 86_400_000) as unknown as ExportedEntryProbeHourlyRow[];
  const entryProbeDaily = businessOnly ? [] : appDb.db
    .prepare(
      `SELECT entry_id, day_start, team_id, service_id, total_checks, up_checks,
              failed_checks, maint_checks, latency_sum, latency_count
       FROM entry_probe_daily
       WHERE day_start >= ?`,
    )
    .all(now - 365 * 86_400_000) as unknown as ExportedEntryProbeDailyRow[];
  const probeHistoryMeta: MigrationProbeHistoryMeta = {
    mode: probeHistoryMode,
    exportedRawCount: entryProbeHistory.length,
    totalRawCount,
    truncated: probeHistoryMode !== 'rollups_only' && totalRawCount > entryProbeHistory.length,
    hourlyCount: entryProbeHourly.length,
    dailyCount: entryProbeDaily.length,
  };

  const payload: MigrationPayloadV1 = {
    formatVersion: 1,
    exportedAt: now,
    sourceAppVersion: config.appVersion,
    sourceInstallId: meta.installId,
    users,
    recoveryCodes: appDb.db
      .prepare('SELECT id, user_id, code_hash, used_at, created_at FROM recovery_codes')
      .all() as unknown as ExportedRecoveryCodeRow[],
    teams: appDb.db
      .prepare('SELECT id, name, slug, mcp_enabled, require_totp_for_all, created_at, updated_at FROM teams')
      .all() as unknown as ExportedTeamRow[],
    teamMemberships: appDb.db
      .prepare('SELECT id, team_id, user_id, status, service_access_mode, joined_at, removed_at FROM team_memberships')
      .all() as unknown as ExportedMembershipRow[],
    teamMemberRoles: appDb.db
      .prepare('SELECT membership_id, role FROM team_member_roles')
      .all() as unknown as ExportedMemberRoleRow[],
    memberServiceAccess: appDb.db
      .prepare(
        'SELECT membership_id, team_id, service_id, granted_by_membership_id, created_at FROM member_service_access',
      )
      .all() as unknown as ExportedMemberServiceAccessRow[],
    environments: appDb.db
      .prepare('SELECT id, team_id, name, is_production, is_general, sort_order, created_at FROM environments')
      .all() as unknown as ExportedEnvironmentRow[],
    serviceGroups: appDb.db
      .prepare('SELECT id, team_id, name, color, sort_order, created_at FROM service_groups')
      .all() as unknown as ExportedServiceGroupRow[],
    services: appDb.db
      .prepare(
        `SELECT id, team_id, name, aliases_json, tags_json, group_name, description, runbook_md,
                icon, color, owner_membership_id, created_at, updated_at, archived_at
         FROM services`,
      )
      .all() as unknown as ExportedServiceRow[],
    serviceEnvironments: appDb.db
      .prepare('SELECT id, team_id, service_id, env_id, created_at FROM service_environments')
      .all() as unknown as ExportedServiceEnvironmentRow[],
    userServiceOrders: appDb.db
      .prepare('SELECT user_id, team_id, service_id, sort_order, updated_at FROM user_service_orders')
      .all() as unknown as ExportedUserServiceOrderRow[],
    entries: appDb.db
      .prepare(
        `SELECT id, team_id, service_env_id, label, url, host, port, protocol,
                is_legacy_http, icon, sort_order, created_at, updated_at, archived_at
         FROM entries`,
      )
      .all() as unknown as ExportedEntryRow[],
    favorites: appDb.db
      .prepare('SELECT user_id, entry_id, created_at FROM favorites')
      .all() as unknown as ExportedFavoriteRow[],
    recentEntries: appDb.db
      .prepare('SELECT user_id, entry_id, opened_at FROM recent_entries')
      .all() as unknown as ExportedRecentEntryRow[],
    workspaces: appDb.db
      .prepare(
        `SELECT id, team_id, scope, owner_user_id, name, description, icon, color,
                env_id, runbook_md, checklist_json, sort_order, created_at, updated_at
         FROM workspaces`,
      )
      .all() as unknown as ExportedWorkspaceRow[],
    workspaceEntries: appDb.db
      .prepare(
        'SELECT workspace_id, team_id, entry_id, sort_order, note, created_at FROM workspace_entries',
      )
      .all() as unknown as ExportedWorkspaceEntryRow[],
    serviceQuickLinks: appDb.db
      .prepare(
        `SELECT id, team_id, service_id, env_id, label, url_template, host,
                params_json, description, sort_order, created_at, updated_at
         FROM service_quick_links`,
      )
      .all() as unknown as ExportedServiceQuickLinkRow[],
    workspaceQuickLinks: appDb.db
      .prepare(
        'SELECT workspace_id, team_id, quick_link_id, sort_order, created_at FROM workspace_quick_links',
      )
      .all() as unknown as ExportedWorkspaceQuickLinkRow[],
    entryProbeHistory,
    entryProbeHourly,
    entryProbeDaily,
    probeHistoryMeta,
    entryHealthStates: businessOnly ? [] : appDb.db
      .prepare(
        `SELECT entry_id, team_id, service_id, service_env_id, entry_url, health_phase,
                consecutive_failures, consecutive_successes, last_state, last_http_status,
                last_latency_ms, last_error, last_checked_at, last_abnormal_at, cert_expires_at,
                cert_days_remaining, cert_last_notified_at, active_incident_id, updated_at
         FROM entry_health_states`,
      )
      .all() as unknown as ExportedEntryHealthStateRow[],
    healthIncidents: businessOnly ? [] : appDb.db
      .prepare(
        `SELECT id, team_id, service_id, service_env_id, entry_id, service_name_snapshot,
                env_name_snapshot, is_production_snapshot, entry_label_snapshot, entry_url_snapshot,
                status, trigger_state, last_error, failure_count, started_at, last_failed_at,
                resolved_at, duration_ms, claimed_by_user_id, claimed_by_name, claimed_at,
                resolution_summary, created_at, updated_at
         FROM health_incidents`,
      )
      .all() as unknown as ExportedHealthIncidentRow[],
    incidentUpdates: businessOnly ? [] : appDb.db
      .prepare(
        `SELECT id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
         FROM incident_updates`,
      )
      .all() as unknown as ExportedIncidentUpdateRow[],
    maintenanceWindows: appDb.db
      .prepare(
        `SELECT id, team_id, title, description, scope_type, service_ids_json, env_id,
                start_at, end_at, pause_notifications, status, created_by_user_id,
                created_by_name, created_at, updated_at
         FROM maintenance_windows`,
      )
      .all() as unknown as ExportedMaintenanceWindowRow[],
    notifications: businessOnly ? [] : appDb.db
      .prepare(
        `SELECT id, team_id, user_id, kind, severity, title, body, service_id,
                incident_id, entry_id, read_at, created_at
         FROM notifications
         ORDER BY created_at DESC
         LIMIT 5000`,
      )
      .all() as unknown as ExportedNotificationRow[],
    credentials,
    credentialBindings: appDb.db
      .prepare(
        'SELECT id, team_id, env_id, credential_id, service_env_id, usage_note, created_at FROM credential_bindings',
      )
      .all() as unknown as ExportedCredentialBindingRow[],
    credentialGrants: appDb.db
      .prepare(
        `SELECT id, team_id, credential_id, membership_id, action, expires_at,
                granted_by_membership_id, created_at, revoked_at, revoked_by_user_id
         FROM credential_grants`,
      )
      .all() as unknown as ExportedCredentialGrantRow[],
    credentialRotations: appDb.db
      .prepare(
        `SELECT id, team_id, credential_id, status, note, started_by_user_id,
                old_value_revoked_confirmed, snapshot_binding_ids_json, created_at, completed_at
         FROM credential_rotations`,
      )
      .all() as unknown as ExportedCredentialRotationRow[],
    credentialRotationTargets: appDb.db
      .prepare(
        `SELECT id, rotation_id, service_env_id, service_name_snapshot, env_name_snapshot,
                status, note, updated_by_user_id, updated_at
         FROM credential_rotation_targets`,
      )
      .all() as unknown as ExportedCredentialRotationTargetRow[],
    handoverChecklists: appDb.db
      .prepare(
        `SELECT id, team_id, target_user_id, target_display_name, reason, status,
                items_json, created_at, completed_at
         FROM handover_checklists`,
      )
      .all() as unknown as ExportedHandoverChecklistRow[],
    mcpConnections: appDb.db
      .prepare(
        `SELECT id, team_id, membership_id, user_id, client_name, token_hash,
                allowed_tools_json, expires_at, created_at, revoked_at, last_used_at
         FROM mcp_connections`,
      )
      .all() as unknown as ExportedMcpConnectionRow[],
    mcpProposals: appDb.db
      .prepare(
        `SELECT id, code, team_id, connection_id, submitted_by_user_id, submitted_by_membership_id,
                service_name, env_id, entry_url, group_name, description, proposal_kind, payload_json,
                status, reviewed_by_user_id, created_service_id, created_at, reviewed_at
         FROM mcp_proposals`,
      )
      .all() as unknown as ExportedMcpProposalRow[],
    platformSettings: (
      appDb.db
        .prepare('SELECT key, value_json, updated_by_user_id, updated_at FROM platform_settings')
        .all() as unknown as ExportedPlatformSettingRow[]
    ).map((ps) => exportMonitorSettingForMigration(ps, keyRing)),
    auditEvents: includeAudit
      ? (appDb.db
          .prepare(
            `SELECT id, request_id, team_id, actor_user_id, actor_display_name, action,
                    object_type, object_id, object_label, result, reason_code, created_at
             FROM audit_events ORDER BY created_at DESC LIMIT 5000`,
          )
          .all() as unknown as ExportedAuditEventRow[])
      : [],
    favicons: includeFavicons ? collectCachedFavicons(config.faviconDir) : {},
  };

  const counts = summarizePayloadCounts(payload);
  const bundleText = encryptMigrationPayload(payload, passphrase, config.fastKdfForTests);
  checkMigrationSize(Buffer.byteLength(bundleText), 'file');
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fileName = `service-router-migration-${stamp}.srbak`;

  appDb.transaction(() => {
    audit.record({
      requestId,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      action: '导出系统迁移备份包',
      objectType: 'backup',
      objectLabel: `${fileName}（团队 ${counts.teams} / 服务 ${counts.services} / 凭据 ${counts.credentials} / 账号 ${counts.users}）`,
      result: 'success',
    });
  });

  return {
    fileName,
    bundleText,
    sizeBytes: Buffer.byteLength(bundleText, 'utf8'),
    exportedAt: now,
    counts,
    probeHistoryMeta,
  };
}

export function previewMigrationBundle(bundleText: string, passphrase: string): MigrationPreviewDto {
  const payload = decryptMigrationPayload(bundleText, passphrase);
  const counts = summarizePayloadCounts(payload);
  const rawLen = Array.isArray(payload.entryProbeHistory) ? payload.entryProbeHistory.length : 0;
  const hourlyLen = Array.isArray(payload.entryProbeHourly) ? payload.entryProbeHourly.length : 0;
  const dailyLen = Array.isArray(payload.entryProbeDaily) ? payload.entryProbeDaily.length : 0;
  const probeHistoryMeta: MigrationProbeHistoryMeta = payload.probeHistoryMeta ?? {
    mode: rawLen === 0 ? 'rollups_only' : '7d',
    exportedRawCount: rawLen,
    totalRawCount: rawLen,
    truncated: rawLen >= 20_000,
    hourlyCount: hourlyLen,
    dailyCount: dailyLen,
  };

  let sourceSystemName: string | null = null;
  const brandingRow = payload.platformSettings.find((s) => s.key === 'branding');
  if (brandingRow) {
    try {
      const parsed = JSON.parse(brandingRow.value_json) as Partial<BrandingDto>;
      if (typeof parsed.systemName === 'string' && parsed.systemName.trim()) {
        sourceSystemName = parsed.systemName.trim();
      }
    } catch {
      // ignore invalid branding JSON
    }
  }

  const serviceCountByTeam = new Map<string, number>();
  for (const s of payload.services) {
    if (s.archived_at !== null) continue;
    serviceCountByTeam.set(s.team_id, (serviceCountByTeam.get(s.team_id) ?? 0) + 1);
  }
  const credCountByTeam = new Map<string, number>();
  for (const c of payload.credentials) {
    credCountByTeam.set(c.team_id, (credCountByTeam.get(c.team_id) ?? 0) + 1);
  }

  return {
    formatVersion: payload.formatVersion,
    exportedAt: payload.exportedAt,
    sourceAppVersion: payload.sourceAppVersion,
    sourceInstallId: payload.sourceInstallId,
    sourceSystemName,
    counts,
    probeHistoryMeta,
    teams: payload.teams.map((t) => ({
      name: t.name,
      slug: t.slug,
      serviceCount: serviceCountByTeam.get(t.id) ?? 0,
      credentialCount: credCountByTeam.get(t.id) ?? 0,
    })),
  };
}

function wrapTotpSeed(
  keyRing: MasterKeyRing,
  userId: string,
  objectId: 'totp_seed' | 'totp_pending',
  recordVersion: number,
  plaintext: string | null,
): string | null {
  if (!plaintext) return null;
  return JSON.stringify(
    encryptEnvelope(
      keyRing,
      {
        formatVersion: 1,
        purpose: 'totp_seed',
        scopeId: userId,
        objectId,
        recordVersion,
      },
      plaintext,
    ),
  );
}

function wrapCredentialPayload(
  keyRing: MasterKeyRing,
  teamId: string,
  credentialId: string,
  recordVersion: number,
  plaintext: string,
): string {
  // Validate that decrypted payload is valid JSON before storing
  try {
    const parsed = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('non-object');
    }
  } catch {
    throw badRequestError(`凭据「${credentialId}」密文内容格式无效`, 'CORRUPTED_MIGRATION_BUNDLE');
  }
  return JSON.stringify(
    encryptEnvelope(
      keyRing,
      {
        formatVersion: 1,
        purpose: 'credential_payload',
        scopeId: teamId,
        objectId: credentialId,
        recordVersion,
      },
      plaintext,
    ),
  );
}

export function importMigrationBundle(options: {
  appDb: AppDatabase;
  keyRing: MasterKeyRing;
  config: ServerConfig;
  audit: AuditService;
  bundleText: string;
  passphrase: string;
  mode: ImportMigrationMode;
  actor: MigrationActor;
  requestId: string;
}): ImportMigrationBackupResult {
  const { appDb, keyRing, config, audit, bundleText, passphrase, mode, actor, requestId } = options;
  const payload = decryptMigrationPayload(bundleText, passphrase);

  if (mode === 'replace') {
    return executeReplaceImport(payload, appDb, keyRing, config, audit, actor, requestId);
  }
  return executeMergeImport(payload, appDb, keyRing, config, audit, actor, requestId);
}

function executeReplaceImport(
  payload: MigrationPayloadV1,
  appDb: AppDatabase,
  keyRing: MasterKeyRing,
  config: ServerConfig,
  audit: AuditService,
  actor: MigrationActor,
  requestId: string,
): ImportMigrationBackupResult {
  if (payload.users.length === 0) {
    throw badRequestError('备份包中不包含任何账号，拒绝全量替换', 'EMPTY_MIGRATION_BUNDLE');
  }

  let currentAdminStrategy: ImportMigrationBackupResult['currentAdminStrategy'] = 'unchanged';

  appDb.transaction(() => {
    // Capture current admin account + active session so importing never locks out the operator
    const currentAdminRow = appDb.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(actor.userId) as Record<string, unknown> | undefined;
    const currentSessionRow = appDb.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(actor.sessionId) as
      | {
          id: string;
          user_id: string;
          csrf_token: string;
          created_at: number;
          last_seen_at: number;
          expires_at: number;
          verified_until: number | null;
          revoked_at: number | null;
          user_agent_hash: string;
        }
      | undefined;

    // 1. Clear all portable tables in strict reverse foreign-key DAG order
    const tablesToClear = [
      'audit_events',
      'platform_settings',
      'notifications',
      'maintenance_windows',
      'incident_updates',
      'health_incidents',
      'entry_health_states',
      'entry_probe_daily',
      'entry_probe_hourly',
      'entry_probe_history',
      'mcp_proposals',
      'mcp_connections',
      'handover_checklists',
      'credential_rotation_targets',
      'credential_rotations',
      'credential_grants',
      'credential_bindings',
      'credentials',
      'recent_entries',
      'favorites',
      'workspace_quick_links',
      'workspace_entries',
      'workspaces',
      'service_quick_links',
      'entries',
      'user_service_orders',
      'member_service_access',
      'service_environments',
      'services',
      'service_groups',
      'environments',
      'team_member_roles',
      'team_memberships',
      'teams',
      'sessions',
      'activation_codes',
      'recovery_codes',
      'users',
    ];
    for (const table of tablesToClear) {
      appDb.db.exec(`DELETE FROM ${table}`);
    }

    // 2. Insert users with TOTP seeds freshly encrypted under the TARGET host's master key
    const insertUser = appDb.db.prepare(
      `INSERT INTO users (
         id, username, display_name, job_title, avatar_color, password_hash,
         is_platform_admin, status, totp_enabled, totp_seed_envelope, totp_seed_version,
         totp_last_step, totp_pending_envelope, totp_pending_version,
         failed_login_count, locked_until, created_at, updated_at, last_login_at, removed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const importedUserIds = new Set<string>();
    let matchedImportedAdmin: ExportedUserRow | null = null;
    for (const u of payload.users) {
      const isSameUsername = Boolean(currentAdminRow && u.username === currentAdminRow.username);
      if (isSameUsername) matchedImportedAdmin = u;

      // Ensure matching operator user remains active platform admin after replace
      const status = isSameUsername
        ? 'active'
        : u.removed_at !== null
          ? 'frozen'
          : u.status;
      const removedAt = isSameUsername ? null : u.removed_at;
      const isAdmin = isSameUsername ? 1 : u.is_platform_admin;
      const lockedUntil = isSameUsername ? null : u.locked_until;

      const seedEnvelope = wrapTotpSeed(
        keyRing,
        u.id,
        'totp_seed',
        u.totp_seed_version,
        u.totp_seed_plaintext,
      );
      const pendingEnvelope = wrapTotpSeed(
        keyRing,
        u.id,
        'totp_pending',
        u.totp_pending_version,
        u.totp_pending_plaintext,
      );

      insertUser.run(
        u.id,
        u.username,
        u.display_name,
        u.job_title,
        u.avatar_color,
        u.password_hash,
        isAdmin,
        status,
        seedEnvelope ? u.totp_enabled : 0,
        seedEnvelope,
        u.totp_seed_version,
        u.totp_last_step,
        pendingEnvelope,
        u.totp_pending_version,
        isSameUsername ? 0 : u.failed_login_count,
        lockedUntil,
        u.created_at,
        u.updated_at,
        u.last_login_at,
        removedAt,
      );
      importedUserIds.add(u.id);
    }

    // Restore operator session so admin isn't locked out right after migration
    let effectiveActorUserId: string | null = null;
    let effectiveActorDisplayName = actor.displayName;
    if (matchedImportedAdmin) {
      currentAdminStrategy = 'linked_same_username';
      effectiveActorUserId = matchedImportedAdmin.id;
      effectiveActorDisplayName = matchedImportedAdmin.display_name;
    } else if (currentAdminRow) {
      currentAdminStrategy = 'preserved_local_admin';
      const oldId = String(currentAdminRow.id);
      const preservedId = importedUserIds.has(oldId) ? generateId('usr') : oldId;
      let preservedSeedEnv = (currentAdminRow.totp_seed_envelope as string | null) ?? null;
      let preservedPendingEnv = (currentAdminRow.totp_pending_envelope as string | null) ?? null;

      // If ID had to change because of collision, re-wrap local admin's TOTP envelopes for the new scopeId
      if (preservedId !== oldId) {
        if (preservedSeedEnv) {
          const plain = decryptEnvelope(
            keyRing,
            {
              formatVersion: 1,
              purpose: 'totp_seed',
              scopeId: oldId,
              objectId: 'totp_seed',
              recordVersion: Number(currentAdminRow.totp_seed_version ?? 0),
            },
            JSON.parse(preservedSeedEnv) as EncryptedEnvelope,
          );
          preservedSeedEnv = wrapTotpSeed(
            keyRing,
            preservedId,
            'totp_seed',
            Number(currentAdminRow.totp_seed_version ?? 0),
            plain,
          );
        }
        if (preservedPendingEnv) {
          const plain = decryptEnvelope(
            keyRing,
            {
              formatVersion: 1,
              purpose: 'totp_seed',
              scopeId: oldId,
              objectId: 'totp_pending',
              recordVersion: Number(currentAdminRow.totp_pending_version ?? 0),
            },
            JSON.parse(preservedPendingEnv) as EncryptedEnvelope,
          );
          preservedPendingEnv = wrapTotpSeed(
            keyRing,
            preservedId,
            'totp_pending',
            Number(currentAdminRow.totp_pending_version ?? 0),
            plain,
          );
        }
      }

      insertUser.run(
        preservedId,
        String(currentAdminRow.username),
        String(currentAdminRow.display_name),
        String(currentAdminRow.job_title ?? ''),
        String(currentAdminRow.avatar_color ?? '#187d70'),
        (currentAdminRow.password_hash as string | null) ?? null,
        1,
        'active',
        Number(currentAdminRow.totp_enabled ?? 0),
        preservedSeedEnv,
        Number(currentAdminRow.totp_seed_version ?? 0),
        (currentAdminRow.totp_last_step as number | null) ?? null,
        preservedPendingEnv,
        Number(currentAdminRow.totp_pending_version ?? 0),
        0,
        null,
        Number(currentAdminRow.created_at ?? Date.now()),
        Date.now(),
        (currentAdminRow.last_login_at as number | null) ?? Date.now(),
        null,
      );
      importedUserIds.add(preservedId);
      effectiveActorUserId = preservedId;
      effectiveActorDisplayName = String(currentAdminRow.display_name);
    }

    if (currentSessionRow && effectiveActorUserId) {
      appDb.db
        .prepare(
          `INSERT INTO sessions (
             id, user_id, csrf_token, created_at, last_seen_at,
             expires_at, verified_until, revoked_at, user_agent_hash
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          currentSessionRow.id,
          effectiveActorUserId,
          currentSessionRow.csrf_token,
          currentSessionRow.created_at,
          Date.now(),
          currentSessionRow.expires_at,
          currentSessionRow.verified_until,
          currentSessionRow.user_agent_hash,
        );
    }

    // 3. Recovery codes
    const insertRec = appDb.db.prepare(
      'INSERT INTO recovery_codes (id, user_id, code_hash, used_at, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const rc of payload.recoveryCodes) {
      if (!importedUserIds.has(rc.user_id)) continue;
      insertRec.run(rc.id, rc.user_id, rc.code_hash, rc.used_at, rc.created_at);
    }

    // 4. Teams, memberships, roles
    const insertTeam = appDb.db.prepare(
      `INSERT INTO teams (id, name, slug, mcp_enabled, require_totp_for_all, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of payload.teams) {
      insertTeam.run(t.id, t.name, t.slug, t.mcp_enabled, t.require_totp_for_all, t.created_at, t.updated_at);
    }

    const insertMem = appDb.db.prepare(
      `INSERT INTO team_memberships (id, team_id, user_id, status, service_access_mode, joined_at, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const m of payload.teamMemberships) {
      insertMem.run(
        m.id,
        m.team_id,
        m.user_id,
        m.status,
        m.service_access_mode ?? 'all',
        m.joined_at,
        m.removed_at,
      );
    }

    const insertRole = appDb.db.prepare(
      'INSERT INTO team_member_roles (membership_id, role) VALUES (?, ?)',
    );
    for (const r of payload.teamMemberRoles) {
      insertRole.run(r.membership_id, r.role);
    }

    // 5. Environments, services, service_environments, user_service_orders, entries, favorites, recent_entries
    const insertEnv = appDb.db.prepare(
      `INSERT INTO environments (id, team_id, name, is_production, is_general, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of payload.environments) {
      insertEnv.run(e.id, e.team_id, e.name, e.is_production, e.is_general, e.sort_order, e.created_at);
    }

    const insertGroup = appDb.db.prepare(
      `INSERT OR IGNORE INTO service_groups (id, team_id, name, color, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    if (Array.isArray(payload.serviceGroups) && payload.serviceGroups.length > 0) {
      for (const g of payload.serviceGroups) {
        insertGroup.run(g.id, g.team_id, g.name, g.color, g.sort_order, g.created_at);
      }
    }
    // 兼容旧版迁移包或缺少分组记录的团队：先补齐默认分组，再根据服务与待审建议补齐全部自定义分组。
    const teamGroupCountStmt = appDb.db.prepare(
      'SELECT COUNT(*) AS cnt FROM service_groups WHERE team_id = ?',
    );
    const maxGroupOrderStmt = appDb.db.prepare(
      'SELECT COALESCE(MAX(sort_order), 0) AS m FROM service_groups WHERE team_id = ?',
    );
    const groupExistsStmt = appDb.db.prepare(
      'SELECT 1 FROM service_groups WHERE team_id = ? AND name = ?',
    );
    for (const t of payload.teams) {
      if ((teamGroupCountStmt.get(t.id) as { cnt: number }).cnt === 0) {
        for (const g of DEFAULT_SERVICE_GROUPS) {
          insertGroup.run(generateId('grp'), t.id, g.name, g.color, g.sortOrder, t.created_at);
        }
      }
    }
    for (const s of payload.services) {
      if (s.archived_at !== null) continue;
      const grpName = s.group_name?.trim();
      if (!grpName || groupExistsStmt.get(s.team_id, grpName)) continue;
      const nextSort = (maxGroupOrderStmt.get(s.team_id) as { m: number }).m + 10;
      insertGroup.run(generateId('grp'), s.team_id, grpName, '#7b61ff', nextSort, s.created_at);
    }
    for (const mp of payload.mcpProposals) {
      if (mp.status !== 'pending' || (mp.proposal_kind ?? 'create_service') !== 'create_service') continue;
      const grpName = mp.group_name?.trim();
      if (!grpName || groupExistsStmt.get(mp.team_id, grpName)) continue;
      const nextSort = (maxGroupOrderStmt.get(mp.team_id) as { m: number }).m + 10;
      insertGroup.run(generateId('grp'), mp.team_id, grpName, '#7b61ff', nextSort, mp.created_at);
    }

    const insertService = appDb.db.prepare(
      `INSERT INTO services (
         id, team_id, name, aliases_json, tags_json, group_name, description, runbook_md,
         icon, color, owner_membership_id, created_at, updated_at, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of payload.services) {
      insertService.run(
        s.id,
        s.team_id,
        s.name,
        s.aliases_json,
        s.tags_json,
        s.group_name,
        s.description,
        s.runbook_md ?? '',
        s.icon,
        s.color,
        s.owner_membership_id,
        s.created_at,
        s.updated_at,
        s.archived_at,
      );
    }

    const insertSe = appDb.db.prepare(
      'INSERT INTO service_environments (id, team_id, service_id, env_id, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const se of payload.serviceEnvironments) {
      insertSe.run(se.id, se.team_id, se.service_id, se.env_id, se.created_at);
    }

    if (Array.isArray(payload.memberServiceAccess) && payload.memberServiceAccess.length > 0) {
      const insertMemberServiceAccess = appDb.db.prepare(
        `INSERT OR IGNORE INTO member_service_access (
           membership_id, team_id, service_id, granted_by_membership_id, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const a of payload.memberServiceAccess) {
        insertMemberServiceAccess.run(
          a.membership_id,
          a.team_id,
          a.service_id,
          a.granted_by_membership_id ?? null,
          a.created_at,
        );
      }
    }

    const insertOrder = appDb.db.prepare(
      `INSERT INTO user_service_orders (user_id, team_id, service_id, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const o of payload.userServiceOrders) {
      insertOrder.run(o.user_id, o.team_id, o.service_id, o.sort_order, o.updated_at);
    }

    const insertEntry = appDb.db.prepare(
      `INSERT INTO entries (
         id, team_id, service_env_id, label, url, host, port, protocol,
         is_legacy_http, icon, sort_order, created_at, updated_at, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const en of payload.entries) {
      insertEntry.run(
        en.id,
        en.team_id,
        en.service_env_id,
        en.label,
        en.url,
        en.host,
        en.port,
        en.protocol,
        en.is_legacy_http,
        en.icon,
        en.sort_order,
        en.created_at,
        en.updated_at,
        en.archived_at,
      );
    }

    const insertFav = appDb.db.prepare(
      'INSERT INTO favorites (user_id, entry_id, created_at) VALUES (?, ?, ?)',
    );
    for (const f of payload.favorites) {
      insertFav.run(f.user_id, f.entry_id, f.created_at);
    }

    const insertRecent = appDb.db.prepare(
      'INSERT INTO recent_entries (user_id, entry_id, opened_at) VALUES (?, ?, ?)',
    );
    for (const r of payload.recentEntries) {
      insertRecent.run(r.user_id, r.entry_id, r.opened_at);
    }

    if (Array.isArray(payload.workspaces) && payload.workspaces.length > 0) {
      const insertWs = appDb.db.prepare(
        `INSERT INTO workspaces (
           id, team_id, scope, owner_user_id, name, description, icon, color,
           env_id, runbook_md, checklist_json, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const w of payload.workspaces) {
        if (!importedUserIds.has(w.owner_user_id)) continue;
        insertWs.run(
          w.id,
          w.team_id,
          w.scope,
          w.owner_user_id,
          w.name,
          w.description,
          w.icon,
          w.color,
          w.env_id,
          w.runbook_md,
          w.checklist_json,
          w.sort_order,
          w.created_at,
          w.updated_at,
        );
      }
      if (Array.isArray(payload.workspaceEntries) && payload.workspaceEntries.length > 0) {
        const hasWsStmt = appDb.db.prepare('SELECT 1 FROM workspaces WHERE id = ? AND team_id = ?');
        const insertWsEntry = appDb.db.prepare(
          `INSERT OR IGNORE INTO workspace_entries (
             workspace_id, team_id, entry_id, sort_order, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const we of payload.workspaceEntries) {
          if (!hasWsStmt.get(we.workspace_id, we.team_id)) continue;
          insertWsEntry.run(
            we.workspace_id,
            we.team_id,
            we.entry_id,
            we.sort_order,
            we.note,
            we.created_at,
          );
        }
      }
    }

    if (Array.isArray(payload.serviceQuickLinks) && payload.serviceQuickLinks.length > 0) {
      const insertQl = appDb.db.prepare(
        `INSERT INTO service_quick_links (
           id, team_id, service_id, env_id, label, url_template, host,
           params_json, description, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ql of payload.serviceQuickLinks) {
        insertQl.run(
          ql.id,
          ql.team_id,
          ql.service_id,
          ql.env_id,
          ql.label,
          ql.url_template,
          ql.host,
          ql.params_json,
          ql.description,
          ql.sort_order,
          ql.created_at,
          ql.updated_at,
        );
      }
      if (Array.isArray(payload.workspaceQuickLinks) && payload.workspaceQuickLinks.length > 0) {
        const hasWsStmt = appDb.db.prepare('SELECT 1 FROM workspaces WHERE id = ? AND team_id = ?');
        const insertWql = appDb.db.prepare(
          `INSERT OR IGNORE INTO workspace_quick_links (
             workspace_id, team_id, quick_link_id, sort_order, created_at
           ) VALUES (?, ?, ?, ?, ?)`,
        );
        for (const wql of payload.workspaceQuickLinks) {
          if (!hasWsStmt.get(wql.workspace_id, wql.team_id)) continue;
          insertWql.run(
            wql.workspace_id,
            wql.team_id,
            wql.quick_link_id,
            wql.sort_order,
            wql.created_at,
          );
        }
      }
    }

    // 5.5. 健康趋势、故障记录、维护窗口与站内通知
    if (Array.isArray(payload.entryProbeHistory) && payload.entryProbeHistory.length > 0) {
      const hasEntryStmt = appDb.db.prepare('SELECT 1 FROM entries WHERE id = ?');
      const insertPrb = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_probe_history (
           id, team_id, service_id, service_env_id, entry_id, state, http_status,
           latency_ms, error_message, cert_expires_at, cert_days_remaining, in_maintenance, checked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const h of payload.entryProbeHistory) {
        if (!hasEntryStmt.get(h.entry_id)) continue;
        insertPrb.run(
          h.id, h.team_id, h.service_id, h.service_env_id, h.entry_id, h.state,
          h.http_status, h.latency_ms, h.error_message, h.cert_expires_at,
          h.cert_days_remaining, h.in_maintenance, h.checked_at,
        );
      }
    }
    if (Array.isArray(payload.entryProbeHourly) && payload.entryProbeHourly.length > 0) {
      const hasEntryStmt = appDb.db.prepare('SELECT 1 FROM entries WHERE id = ?');
      const insertHr = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_probe_hourly (
           entry_id, bucket_start, team_id, service_id, total_checks, up_checks,
           failed_checks, maint_checks, latency_sum, latency_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const hr of payload.entryProbeHourly) {
        if (!hasEntryStmt.get(hr.entry_id)) continue;
        insertHr.run(
          hr.entry_id, hr.bucket_start, hr.team_id, hr.service_id, hr.total_checks,
          hr.up_checks, hr.failed_checks, hr.maint_checks, hr.latency_sum, hr.latency_count,
        );
      }
    }
    if (Array.isArray(payload.entryProbeDaily) && payload.entryProbeDaily.length > 0) {
      const hasEntryStmt = appDb.db.prepare('SELECT 1 FROM entries WHERE id = ?');
      const insertDy = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_probe_daily (
           entry_id, day_start, team_id, service_id, total_checks, up_checks,
           failed_checks, maint_checks, latency_sum, latency_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const dy of payload.entryProbeDaily) {
        if (!hasEntryStmt.get(dy.entry_id)) continue;
        insertDy.run(
          dy.entry_id, dy.day_start, dy.team_id, dy.service_id, dy.total_checks,
          dy.up_checks, dy.failed_checks, dy.maint_checks, dy.latency_sum, dy.latency_count,
        );
      }
    }
    if (Array.isArray(payload.entryHealthStates) && payload.entryHealthStates.length > 0) {
      const hasEntryStmt = appDb.db.prepare('SELECT 1 FROM entries WHERE id = ?');
      const insertSt = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_health_states (
           entry_id, team_id, service_id, service_env_id, entry_url, health_phase,
           consecutive_failures, consecutive_successes, last_state, last_http_status,
           last_latency_ms, last_error, last_checked_at, last_abnormal_at, cert_expires_at,
           cert_days_remaining, cert_last_notified_at, active_incident_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const st of payload.entryHealthStates) {
        if (!hasEntryStmt.get(st.entry_id)) continue;
        insertSt.run(
          st.entry_id, st.team_id, st.service_id, st.service_env_id, st.entry_url,
          st.health_phase, st.consecutive_failures, st.consecutive_successes, st.last_state,
          st.last_http_status, st.last_latency_ms, st.last_error, st.last_checked_at,
          st.last_abnormal_at, st.cert_expires_at, st.cert_days_remaining,
          st.cert_last_notified_at, st.active_incident_id, st.updated_at,
        );
      }
    }
    if (Array.isArray(payload.healthIncidents) && payload.healthIncidents.length > 0) {
      const insertInc = appDb.db.prepare(
        `INSERT OR IGNORE INTO health_incidents (
           id, team_id, service_id, service_env_id, entry_id, service_name_snapshot,
           env_name_snapshot, is_production_snapshot, entry_label_snapshot, entry_url_snapshot,
           status, trigger_state, last_error, failure_count, started_at, last_failed_at,
           resolved_at, duration_ms, claimed_by_user_id, claimed_by_name, claimed_at,
           resolution_summary, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const inc of payload.healthIncidents) {
        const claimedBy =
          inc.claimed_by_user_id && importedUserIds.has(inc.claimed_by_user_id)
            ? inc.claimed_by_user_id
            : null;
        insertInc.run(
          inc.id, inc.team_id, inc.service_id, inc.service_env_id, inc.entry_id,
          inc.service_name_snapshot, inc.env_name_snapshot, inc.is_production_snapshot,
          inc.entry_label_snapshot, inc.entry_url_snapshot, inc.status, inc.trigger_state,
          inc.last_error, inc.failure_count, inc.started_at, inc.last_failed_at,
          inc.resolved_at, inc.duration_ms, claimedBy, inc.claimed_by_name, inc.claimed_at,
          inc.resolution_summary, inc.created_at, inc.updated_at,
        );
      }
    }
    if (Array.isArray(payload.incidentUpdates) && payload.incidentUpdates.length > 0) {
      const hasIncStmt = appDb.db.prepare('SELECT 1 FROM health_incidents WHERE id = ?');
      const insertUpd = appDb.db.prepare(
        `INSERT OR IGNORE INTO incident_updates (
           id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const u of payload.incidentUpdates) {
        if (!hasIncStmt.get(u.incident_id)) continue;
        const actorUid =
          u.actor_user_id && importedUserIds.has(u.actor_user_id) ? u.actor_user_id : null;
        insertUpd.run(
          u.id, u.incident_id, u.team_id, u.kind, u.message, actorUid,
          u.actor_display_name, u.created_at,
        );
      }
    }
    if (Array.isArray(payload.maintenanceWindows) && payload.maintenanceWindows.length > 0) {
      const hasEnvStmt = appDb.db.prepare('SELECT 1 FROM environments WHERE id = ?');
      const insertMw = appDb.db.prepare(
        `INSERT OR IGNORE INTO maintenance_windows (
           id, team_id, title, description, scope_type, service_ids_json, env_id,
           start_at, end_at, pause_notifications, status, created_by_user_id,
           created_by_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const mw of payload.maintenanceWindows) {
        const envId = mw.env_id && hasEnvStmt.get(mw.env_id) ? mw.env_id : null;
        const creator =
          mw.created_by_user_id && importedUserIds.has(mw.created_by_user_id)
            ? mw.created_by_user_id
            : null;
        insertMw.run(
          mw.id, mw.team_id, mw.title, mw.description, mw.scope_type, mw.service_ids_json,
          envId, mw.start_at, mw.end_at, mw.pause_notifications, mw.status, creator,
          mw.created_by_name, mw.created_at, mw.updated_at,
        );
      }
    }
    if (Array.isArray(payload.notifications) && payload.notifications.length > 0) {
      const insertNtf = appDb.db.prepare(
        `INSERT OR IGNORE INTO notifications (
           id, team_id, user_id, kind, severity, title, body, service_id,
           incident_id, entry_id, read_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const n of payload.notifications) {
        if (!importedUserIds.has(n.user_id)) continue;
        insertNtf.run(
          n.id, n.team_id, n.user_id, n.kind, n.severity, n.title, n.body,
          n.service_id, n.incident_id, n.entry_id, n.read_at, n.created_at,
        );
      }
    }

    // 6. 凭据（使用目标实例当前主密钥重新加密；已清除密文的历史凭据保持密文为空）
    const activeMasterKeyId = keyRing.activeKeyId;
    const insertCred = appDb.db.prepare(
      `INSERT INTO credentials (
         id, team_id, env_id, name, kind, purpose, owner_membership_id,
         expires_at, status, current_version, available_fields_json,
         payload_envelope_json, master_key_id, created_by_user_id, created_at, updated_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of payload.credentials) {
      const deletedAt = c.deleted_at ?? null;
      const isDeleted = deletedAt !== null || c.payload_plaintext === null;
      const rewrappedEnvelopeJson = isDeleted
        ? ''
        : wrapCredentialPayload(
            keyRing,
            c.team_id,
            c.id,
            c.current_version,
            c.payload_plaintext as string,
          );
      insertCred.run(
        c.id,
        c.team_id,
        c.env_id,
        c.name,
        c.kind,
        c.purpose,
        c.owner_membership_id,
        c.expires_at,
        isDeleted ? 'disabled' : c.status,
        c.current_version,
        isDeleted ? '[]' : c.available_fields_json,
        rewrappedEnvelopeJson,
        isDeleted ? '' : activeMasterKeyId,
        c.created_by_user_id,
        c.created_at,
        c.updated_at,
        deletedAt,
      );
    }

    const insertBinding = appDb.db.prepare(
      `INSERT INTO credential_bindings (id, team_id, env_id, credential_id, service_env_id, usage_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const b of payload.credentialBindings) {
      insertBinding.run(b.id, b.team_id, b.env_id, b.credential_id, b.service_env_id, b.usage_note, b.created_at);
    }

    const insertGrant = appDb.db.prepare(
      `INSERT INTO credential_grants (
         id, team_id, credential_id, membership_id, action, expires_at,
         granted_by_membership_id, created_at, revoked_at, revoked_by_user_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const g of payload.credentialGrants) {
      insertGrant.run(
        g.id,
        g.team_id,
        g.credential_id,
        g.membership_id,
        g.action,
        g.expires_at,
        g.granted_by_membership_id,
        g.created_at,
        g.revoked_at,
        g.revoked_by_user_id,
      );
    }

    const insertRotation = appDb.db.prepare(
      `INSERT INTO credential_rotations (
         id, team_id, credential_id, status, note, started_by_user_id,
         old_value_revoked_confirmed, snapshot_binding_ids_json, created_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rot of payload.credentialRotations) {
      insertRotation.run(
        rot.id,
        rot.team_id,
        rot.credential_id,
        rot.status,
        rot.note,
        rot.started_by_user_id,
        rot.old_value_revoked_confirmed,
        rot.snapshot_binding_ids_json,
        rot.created_at,
        rot.completed_at,
      );
    }

    const insertRotTarget = appDb.db.prepare(
      `INSERT INTO credential_rotation_targets (
         id, rotation_id, service_env_id, service_name_snapshot, env_name_snapshot,
         status, note, updated_by_user_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rt of payload.credentialRotationTargets) {
      insertRotTarget.run(
        rt.id,
        rt.rotation_id,
        rt.service_env_id,
        rt.service_name_snapshot,
        rt.env_name_snapshot,
        rt.status,
        rt.note,
        rt.updated_by_user_id && importedUserIds.has(rt.updated_by_user_id) ? rt.updated_by_user_id : null,
        rt.updated_at,
      );
    }

    const insertHandover = appDb.db.prepare(
      `INSERT INTO handover_checklists (
         id, team_id, target_user_id, target_display_name, reason, status,
         items_json, created_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const hc of payload.handoverChecklists) {
      insertHandover.run(
        hc.id,
        hc.team_id,
        hc.target_user_id,
        hc.target_display_name,
        hc.reason,
        hc.status,
        hc.items_json,
        hc.created_at,
        hc.completed_at,
      );
    }

    const insertMcpConn = appDb.db.prepare(
      `INSERT INTO mcp_connections (
         id, team_id, membership_id, user_id, client_name, token_hash,
         allowed_tools_json, expires_at, created_at, revoked_at, last_used_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const mc of payload.mcpConnections) {
      insertMcpConn.run(
        mc.id,
        mc.team_id,
        mc.membership_id,
        mc.user_id,
        mc.client_name,
        mc.token_hash,
        mc.allowed_tools_json,
        mc.expires_at,
        mc.created_at,
        mc.revoked_at,
        mc.last_used_at,
      );
    }

    const insertProposal = appDb.db.prepare(
      `INSERT INTO mcp_proposals (
         id, code, team_id, connection_id, submitted_by_user_id, submitted_by_membership_id,
         service_name, env_id, entry_url, group_name, description, proposal_kind, payload_json,
         status, reviewed_by_user_id, created_service_id, created_at, reviewed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const mp of payload.mcpProposals) {
      insertProposal.run(
        mp.id,
        mp.code,
        mp.team_id,
        mp.connection_id,
        mp.submitted_by_user_id,
        mp.submitted_by_membership_id,
        mp.service_name,
        mp.env_id,
        mp.entry_url,
        mp.group_name,
        mp.description,
        mp.proposal_kind ?? 'create_service',
        mp.payload_json ?? '{}',
        mp.status,
        mp.reviewed_by_user_id && importedUserIds.has(mp.reviewed_by_user_id) ? mp.reviewed_by_user_id : null,
        mp.created_service_id,
        mp.created_at,
        mp.reviewed_at,
      );
    }

    // 7. Platform settings & audit events
    const insertSetting = appDb.db.prepare(
      `INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const ps of payload.platformSettings) {
      const updatedBy =
        ps.updated_by_user_id && importedUserIds.has(ps.updated_by_user_id)
          ? ps.updated_by_user_id
          : null;
      const valJson = ps.key.startsWith('entry_monitor:')
        ? importMonitorSettingForMigration(
            ps.key.slice('entry_monitor:'.length),
            ps.value_json,
            keyRing,
          )
        : ps.value_json;
      insertSetting.run(ps.key, valJson, updatedBy, ps.updated_at);
    }

    const insertAudit = appDb.db.prepare(
      `INSERT INTO audit_events (
         id, request_id, team_id, actor_user_id, actor_display_name, action,
         object_type, object_id, object_label, result, reason_code, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const ev of payload.auditEvents) {
      insertAudit.run(
        ev.id,
        ev.request_id,
        ev.team_id,
        ev.actor_user_id,
        ev.actor_display_name,
        ev.action,
        ev.object_type,
        ev.object_id,
        ev.object_label,
        ev.result,
        ev.reason_code,
        ev.created_at,
      );
    }

    // 若导入的旧版备份仅含原始探测历史或缺少部分聚合桶，自动按 (entry_id, bucket) 幂等补齐小时与每日聚合
    backfillProbeRollups(appDb);

    const fkIssues = appDb.db.prepare('PRAGMA foreign_key_check').all();
    if (fkIssues.length > 0) {
      throw badRequestError('备份包数据关联完整性校验失败，已自动回滚', 'MIGRATION_FK_VIOLATION');
    }

    audit.record({
      requestId,
      actorUserId: effectiveActorUserId,
      actorDisplayName: effectiveActorDisplayName,
      action: '全量导入系统迁移备份包',
      objectType: 'backup',
      objectId: payload.sourceInstallId,
      objectLabel: `来源 ${payload.sourceInstallId} · 团队 ${payload.teams.length} / 服务 ${payload.services.filter((s) => s.archived_at === null).length} / 凭据 ${payload.credentials.length}`,
      result: 'success',
    });
  });

  const faviconsWritten = writeRestoredFavicons(config.faviconDir, payload.favicons, true);
  const counts = summarizePayloadCounts(payload);

  return {
    ok: true,
    mode: 'replace',
    imported: {
      users: counts.users,
      teams: counts.teams,
      environments: counts.environments,
      services: counts.services,
      entries: counts.entries,
      credentials: counts.credentials,
      bindings: counts.bindings,
      grants: counts.grants,
      favicons: faviconsWritten,
      auditEvents: counts.auditEvents,
    },
    skipped: {
      users: 0,
      teams: 0,
      services: 0,
      entries: 0,
      credentials: 0,
    },
    currentAdminStrategy,
    settingsRestored: true,
  };
}

function executeMergeImport(
  payload: MigrationPayloadV1,
  appDb: AppDatabase,
  keyRing: MasterKeyRing,
  config: ServerConfig,
  audit: AuditService,
  actor: MigrationActor,
  requestId: string,
): ImportMigrationBackupResult {
  const imported = {
    users: 0,
    teams: 0,
    environments: 0,
    services: 0,
    entries: 0,
    credentials: 0,
    bindings: 0,
    grants: 0,
    favicons: 0,
    auditEvents: 0,
  };
  const skipped = {
    users: 0,
    teams: 0,
    services: 0,
    entries: 0,
    credentials: 0,
  };

  appDb.transaction(() => {
    const idExists = (table: string, id: string): boolean =>
      Boolean(appDb.db.prepare(`SELECT 1 FROM ${table} WHERE id = ? LIMIT 1`).get(id));
    const allocId = (table: string, preferredId: string, prefix: string): string =>
      idExists(table, preferredId) ? generateId(prefix) : preferredId;

    const userIdMap = new Map<string, string>();
    const teamIdMap = new Map<string, string>();
    const newTeamIds = new Set<string>();
    const membershipIdMap = new Map<string, string>();
    const envIdMap = new Map<string, string>();
    const serviceIdMap = new Map<string, string>();
    const serviceEnvIdMap = new Map<string, string>();
    const entryIdMap = new Map<string, string>();
    const credIdMap = new Map<string, string>();

    // 1. Merge users by username
    const findUserByUsername = appDb.db.prepare('SELECT id FROM users WHERE username = ?');
    const insertUser = appDb.db.prepare(
      `INSERT INTO users (
         id, username, display_name, job_title, avatar_color, password_hash,
         is_platform_admin, status, totp_enabled, totp_seed_envelope, totp_seed_version,
         totp_last_step, totp_pending_envelope, totp_pending_version,
         failed_login_count, locked_until, created_at, updated_at, last_login_at, removed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const newlyInsertedUsers = new Set<string>();
    for (const u of payload.users) {
      const existing = findUserByUsername.get(u.username) as { id: string } | undefined;
      if (existing) {
        userIdMap.set(u.id, existing.id);
        if (u.removed_at === null) skipped.users++;
        continue;
      }
      const targetId = allocId('users', u.id, 'usr');
      const status = u.removed_at !== null ? 'frozen' : u.status;
      const seedEnvelope = wrapTotpSeed(
        keyRing,
        targetId,
        'totp_seed',
        u.totp_seed_version,
        u.totp_seed_plaintext,
      );
      const pendingEnvelope = wrapTotpSeed(
        keyRing,
        targetId,
        'totp_pending',
        u.totp_pending_version,
        u.totp_pending_plaintext,
      );
      insertUser.run(
        targetId,
        u.username,
        u.display_name,
        u.job_title,
        u.avatar_color,
        u.password_hash,
        u.is_platform_admin,
        status,
        seedEnvelope ? u.totp_enabled : 0,
        seedEnvelope,
        u.totp_seed_version,
        u.totp_last_step,
        pendingEnvelope,
        u.totp_pending_version,
        u.failed_login_count,
        u.locked_until,
        u.created_at,
        u.updated_at,
        u.last_login_at,
        u.removed_at,
      );
      userIdMap.set(u.id, targetId);
      newlyInsertedUsers.add(u.id);
      if (u.removed_at === null) imported.users++;
    }

    const insertRec = appDb.db.prepare(
      'INSERT INTO recovery_codes (id, user_id, code_hash, used_at, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const rc of payload.recoveryCodes) {
      if (!newlyInsertedUsers.has(rc.user_id)) continue;
      const targetUserId = userIdMap.get(rc.user_id);
      if (!targetUserId) continue;
      insertRec.run(allocId('recovery_codes', rc.id, 'rc'), targetUserId, rc.code_hash, rc.used_at, rc.created_at);
    }

    // 2. Merge teams by slug
    const findTeamBySlug = appDb.db.prepare('SELECT id FROM teams WHERE slug = ?');
    const insertTeam = appDb.db.prepare(
      `INSERT INTO teams (id, name, slug, mcp_enabled, require_totp_for_all, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of payload.teams) {
      const existing = findTeamBySlug.get(t.slug) as { id: string } | undefined;
      if (existing) {
        teamIdMap.set(t.id, existing.id);
        skipped.teams++;
        continue;
      }
      const targetId = allocId('teams', t.id, 'team');
      insertTeam.run(
        targetId,
        t.name,
        t.slug,
        t.mcp_enabled,
        t.require_totp_for_all,
        t.created_at,
        t.updated_at,
      );
      teamIdMap.set(t.id, targetId);
      newTeamIds.add(targetId);
      imported.teams++;
    }

    // 3. Merge memberships & roles
    const findActiveMem = appDb.db.prepare(
      "SELECT id FROM team_memberships WHERE team_id = ? AND user_id = ? AND status = 'active'",
    );
    const insertMem = appDb.db.prepare(
      `INSERT INTO team_memberships (id, team_id, user_id, status, service_access_mode, joined_at, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const m of payload.teamMemberships) {
      const targetTeamId = teamIdMap.get(m.team_id);
      const targetUserId = userIdMap.get(m.user_id);
      if (!targetTeamId || !targetUserId) continue;

      if (m.status === 'active') {
        const existing = findActiveMem.get(targetTeamId, targetUserId) as { id: string } | undefined;
        if (existing) {
          membershipIdMap.set(m.id, existing.id);
          continue;
        }
      }
      const targetId = allocId('team_memberships', m.id, 'mem');
      insertMem.run(
        targetId,
        targetTeamId,
        targetUserId,
        m.status,
        m.service_access_mode ?? 'all',
        m.joined_at,
        m.removed_at,
      );
      membershipIdMap.set(m.id, targetId);
    }

    const insertRole = appDb.db.prepare(
      'INSERT OR IGNORE INTO team_member_roles (membership_id, role) VALUES (?, ?)',
    );
    for (const r of payload.teamMemberRoles) {
      const targetMemId = membershipIdMap.get(r.membership_id);
      if (!targetMemId) continue;
      insertRole.run(targetMemId, r.role);
    }

    // 4. Merge environments by (team_id, name)
    const findEnv = appDb.db.prepare('SELECT id, is_production FROM environments WHERE team_id = ? AND name = ?');
    const insertEnv = appDb.db.prepare(
      `INSERT INTO environments (id, team_id, name, is_production, is_general, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const targetEnvIsProd = new Map<string, boolean>();
    for (const e of payload.environments) {
      const targetTeamId = teamIdMap.get(e.team_id);
      if (!targetTeamId) continue;
      const existing = findEnv.get(targetTeamId, e.name) as { id: string; is_production: number } | undefined;
      if (existing) {
        envIdMap.set(e.id, existing.id);
        targetEnvIsProd.set(existing.id, existing.is_production === 1);
        continue;
      }
      const targetId = allocId('environments', e.id, 'env');
      insertEnv.run(targetId, targetTeamId, e.name, e.is_production, e.is_general, e.sort_order, e.created_at);
      envIdMap.set(e.id, targetId);
      targetEnvIsProd.set(targetId, e.is_production === 1);
      imported.environments++;
    }

    const insertGroup = appDb.db.prepare(
      `INSERT OR IGNORE INTO service_groups (id, team_id, name, color, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    if (Array.isArray(payload.serviceGroups)) {
      for (const g of payload.serviceGroups) {
        const targetTeamId = teamIdMap.get(g.team_id);
        if (!targetTeamId) continue;
        insertGroup.run(allocId('service_groups', g.id, 'grp'), targetTeamId, g.name, g.color, g.sort_order, g.created_at);
      }
    }
    const mergeTeamGroupCnt = appDb.db.prepare(
      'SELECT COUNT(*) AS cnt FROM service_groups WHERE team_id = ?',
    );
    const mergeGroupExists = appDb.db.prepare(
      'SELECT 1 FROM service_groups WHERE team_id = ? AND name = ?',
    );
    const mergeMaxGroupOrder = appDb.db.prepare(
      'SELECT COALESCE(MAX(sort_order), 0) AS m FROM service_groups WHERE team_id = ?',
    );
    const mergeNow = Date.now();
    for (const newTeamId of newTeamIds) {
      if ((mergeTeamGroupCnt.get(newTeamId) as { cnt: number }).cnt === 0) {
        for (const g of DEFAULT_SERVICE_GROUPS) {
          insertGroup.run(generateId('grp'), newTeamId, g.name, g.color, g.sortOrder, mergeNow);
        }
      }
    }

    // 5. 按 (team_id, name) 合并服务，并自动补齐旧迁移包中缺失的自定义分组
    const findService = appDb.db.prepare(
      'SELECT id FROM services WHERE team_id = ? AND name = ? AND archived_at IS NULL LIMIT 1',
    );
    const insertService = appDb.db.prepare(
      `INSERT INTO services (
         id, team_id, name, aliases_json, tags_json, group_name, description, runbook_md,
         icon, color, owner_membership_id, created_at, updated_at, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of payload.services) {
      const targetTeamId = teamIdMap.get(s.team_id);
      if (!targetTeamId) continue;
      if (s.archived_at === null) {
        const existing = findService.get(targetTeamId, s.name) as { id: string } | undefined;
        if (existing) {
          serviceIdMap.set(s.id, existing.id);
          skipped.services++;
          continue;
        }
      }
      const targetId = allocId('services', s.id, 'svc');
      const ownerMemId = s.owner_membership_id ? (membershipIdMap.get(s.owner_membership_id) ?? null) : null;
      if (s.archived_at === null) {
        const grpName = s.group_name?.trim();
        if (grpName && !mergeGroupExists.get(targetTeamId, grpName)) {
          const nextSort = (mergeMaxGroupOrder.get(targetTeamId) as { m: number }).m + 10;
          insertGroup.run(generateId('grp'), targetTeamId, grpName, '#7b61ff', nextSort, s.created_at);
        }
      }
      insertService.run(
        targetId,
        targetTeamId,
        s.name,
        s.aliases_json,
        s.tags_json,
        s.group_name,
        s.description,
        s.runbook_md ?? '',
        s.icon,
        s.color,
        ownerMemId,
        s.created_at,
        s.updated_at,
        s.archived_at,
      );
      serviceIdMap.set(s.id, targetId);
      if (s.archived_at === null) imported.services++;
    }

    if (Array.isArray(payload.memberServiceAccess) && payload.memberServiceAccess.length > 0) {
      const checkMemSelected = appDb.db.prepare(
        "SELECT 1 FROM team_memberships WHERE id = ? AND team_id = ? AND status = 'active' AND service_access_mode = 'selected'",
      );
      const insertMemberServiceAccess = appDb.db.prepare(
        `INSERT OR IGNORE INTO member_service_access (
           membership_id, team_id, service_id, granted_by_membership_id, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const a of payload.memberServiceAccess) {
        const targetMemId = membershipIdMap.get(a.membership_id);
        const targetTeamId = teamIdMap.get(a.team_id);
        const targetServiceId = serviceIdMap.get(a.service_id);
        if (!targetMemId || !targetTeamId || !targetServiceId) continue;
        if (!checkMemSelected.get(targetMemId, targetTeamId)) continue;
        const targetGrantedBy = a.granted_by_membership_id
          ? (membershipIdMap.get(a.granted_by_membership_id) ?? null)
          : null;
        insertMemberServiceAccess.run(
          targetMemId,
          targetTeamId,
          targetServiceId,
          targetGrantedBy,
          a.created_at,
        );
      }
    }

    // 6. Merge service_environments by (service_id, env_id)
    const findSe = appDb.db.prepare(
      'SELECT id FROM service_environments WHERE service_id = ? AND env_id = ?',
    );
    const insertSe = appDb.db.prepare(
      'INSERT INTO service_environments (id, team_id, service_id, env_id, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    const targetSeEnvId = new Map<string, string>();
    for (const se of payload.serviceEnvironments) {
      const targetTeamId = teamIdMap.get(se.team_id);
      const targetServiceId = serviceIdMap.get(se.service_id);
      const targetEnvId = envIdMap.get(se.env_id);
      if (!targetTeamId || !targetServiceId || !targetEnvId) continue;
      const existing = findSe.get(targetServiceId, targetEnvId) as { id: string } | undefined;
      if (existing) {
        serviceEnvIdMap.set(se.id, existing.id);
        targetSeEnvId.set(existing.id, targetEnvId);
        continue;
      }
      const targetId = allocId('service_environments', se.id, 'se');
      insertSe.run(targetId, targetTeamId, targetServiceId, targetEnvId, se.created_at);
      serviceEnvIdMap.set(se.id, targetId);
      targetSeEnvId.set(targetId, targetEnvId);
    }

    const insertOrder = appDb.db.prepare(
      `INSERT OR IGNORE INTO user_service_orders (user_id, team_id, service_id, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const o of payload.userServiceOrders) {
      const targetUserId = userIdMap.get(o.user_id);
      const targetTeamId = teamIdMap.get(o.team_id);
      const targetServiceId = serviceIdMap.get(o.service_id);
      if (!targetUserId || !targetTeamId || !targetServiceId) continue;
      insertOrder.run(targetUserId, targetTeamId, targetServiceId, o.sort_order, o.updated_at);
    }

    // 7. Merge entries by (service_env_id, url)
    const findEntry = appDb.db.prepare(
      'SELECT id FROM entries WHERE service_env_id = ? AND url = ? AND archived_at IS NULL LIMIT 1',
    );
    const insertEntry = appDb.db.prepare(
      `INSERT INTO entries (
         id, team_id, service_env_id, label, url, host, port, protocol,
         is_legacy_http, icon, sort_order, created_at, updated_at, archived_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const en of payload.entries) {
      const targetTeamId = teamIdMap.get(en.team_id);
      const targetSeId = serviceEnvIdMap.get(en.service_env_id);
      if (!targetTeamId || !targetSeId) continue;
      if (en.archived_at === null) {
        const existing = findEntry.get(targetSeId, en.url) as { id: string } | undefined;
        if (existing) {
          entryIdMap.set(en.id, existing.id);
          skipped.entries++;
          continue;
        }
      }
      const targetId = allocId('entries', en.id, 'ent');
      insertEntry.run(
        targetId,
        targetTeamId,
        targetSeId,
        en.label,
        en.url,
        en.host,
        en.port,
        en.protocol,
        en.is_legacy_http,
        en.icon,
        en.sort_order,
        en.created_at,
        en.updated_at,
        en.archived_at,
      );
      entryIdMap.set(en.id, targetId);
      if (en.archived_at === null) imported.entries++;
    }

    const insertFav = appDb.db.prepare(
      'INSERT OR IGNORE INTO favorites (user_id, entry_id, created_at) VALUES (?, ?, ?)',
    );
    for (const f of payload.favorites) {
      const targetUserId = userIdMap.get(f.user_id);
      const targetEntryId = entryIdMap.get(f.entry_id);
      if (!targetUserId || !targetEntryId) continue;
      insertFav.run(targetUserId, targetEntryId, f.created_at);
    }

    const insertRecent = appDb.db.prepare(
      'INSERT OR IGNORE INTO recent_entries (user_id, entry_id, opened_at) VALUES (?, ?, ?)',
    );
    for (const r of payload.recentEntries) {
      const targetUserId = userIdMap.get(r.user_id);
      const targetEntryId = entryIdMap.get(r.entry_id);
      if (!targetUserId || !targetEntryId) continue;
      insertRecent.run(targetUserId, targetEntryId, r.opened_at);
    }

    if (Array.isArray(payload.workspaces) && payload.workspaces.length > 0) {
      const wsIdMap = new Map<string, string>();
      const findWs = appDb.db.prepare(
        'SELECT id FROM workspaces WHERE team_id = ? AND scope = ? AND owner_user_id = ? AND name = ? LIMIT 1',
      );
      const insertWs = appDb.db.prepare(
        `INSERT INTO workspaces (
           id, team_id, scope, owner_user_id, name, description, icon, color,
           env_id, runbook_md, checklist_json, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const w of payload.workspaces) {
        const targetTeamId = teamIdMap.get(w.team_id);
        const targetOwnerId = userIdMap.get(w.owner_user_id);
        if (!targetTeamId || !targetOwnerId) continue;
        const existing = findWs.get(targetTeamId, w.scope, targetOwnerId, w.name) as
          | { id: string }
          | undefined;
        if (existing) {
          wsIdMap.set(w.id, existing.id);
          continue;
        }
        const targetId = allocId('workspaces', w.id, 'ws');
        const targetEnvId = w.env_id ? (envIdMap.get(w.env_id) ?? null) : null;
        insertWs.run(
          targetId,
          targetTeamId,
          w.scope,
          targetOwnerId,
          w.name,
          w.description,
          w.icon,
          w.color,
          targetEnvId,
          w.runbook_md,
          w.checklist_json,
          w.sort_order,
          w.created_at,
          w.updated_at,
        );
        wsIdMap.set(w.id, targetId);
      }

      if (Array.isArray(payload.workspaceEntries) && payload.workspaceEntries.length > 0) {
        const insertWsEntry = appDb.db.prepare(
          `INSERT OR IGNORE INTO workspace_entries (
             workspace_id, team_id, entry_id, sort_order, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const we of payload.workspaceEntries) {
          const targetWsId = wsIdMap.get(we.workspace_id);
          const targetTeamId = teamIdMap.get(we.team_id);
          const targetEntryId = entryIdMap.get(we.entry_id);
          if (!targetWsId || !targetTeamId || !targetEntryId) continue;
          insertWsEntry.run(
            targetWsId,
            targetTeamId,
            targetEntryId,
            we.sort_order,
            we.note,
            we.created_at,
          );
        }
      }

      if (Array.isArray(payload.serviceQuickLinks) && payload.serviceQuickLinks.length > 0) {
        const qlIdMap = new Map<string, string>();
        const findQl = appDb.db.prepare(
          'SELECT id FROM service_quick_links WHERE team_id = ? AND service_id = ? AND label = ? AND url_template = ? LIMIT 1',
        );
        const insertQl = appDb.db.prepare(
          `INSERT INTO service_quick_links (
             id, team_id, service_id, env_id, label, url_template, host,
             params_json, description, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const ql of payload.serviceQuickLinks) {
          const targetTeamId = teamIdMap.get(ql.team_id);
          const targetServiceId = serviceIdMap.get(ql.service_id);
          if (!targetTeamId || !targetServiceId) continue;
          const existing = findQl.get(targetTeamId, targetServiceId, ql.label, ql.url_template) as
            | { id: string }
            | undefined;
          if (existing) {
            qlIdMap.set(ql.id, existing.id);
            continue;
          }
          const targetId = allocId('service_quick_links', ql.id, 'qlk');
          const targetEnvId = ql.env_id ? (envIdMap.get(ql.env_id) ?? null) : null;
          insertQl.run(
            targetId,
            targetTeamId,
            targetServiceId,
            targetEnvId,
            ql.label,
            ql.url_template,
            ql.host,
            ql.params_json,
            ql.description,
            ql.sort_order,
            ql.created_at,
            ql.updated_at,
          );
          qlIdMap.set(ql.id, targetId);
        }

        if (Array.isArray(payload.workspaceQuickLinks) && payload.workspaceQuickLinks.length > 0) {
          const insertWql = appDb.db.prepare(
            `INSERT OR IGNORE INTO workspace_quick_links (
               workspace_id, team_id, quick_link_id, sort_order, created_at
             ) VALUES (?, ?, ?, ?, ?)`,
          );
          for (const wql of payload.workspaceQuickLinks) {
            const targetWsId = wsIdMap.get(wql.workspace_id);
            const targetTeamId = teamIdMap.get(wql.team_id);
            const targetQlId = qlIdMap.get(wql.quick_link_id);
            if (!targetWsId || !targetTeamId || !targetQlId) continue;
            insertWql.run(
              targetWsId,
              targetTeamId,
              targetQlId,
              wql.sort_order,
              wql.created_at,
            );
          }
        }
      }
    } else if (Array.isArray(payload.serviceQuickLinks) && payload.serviceQuickLinks.length > 0) {
      const findQl = appDb.db.prepare(
        'SELECT id FROM service_quick_links WHERE team_id = ? AND service_id = ? AND label = ? AND url_template = ? LIMIT 1',
      );
      const insertQl = appDb.db.prepare(
        `INSERT INTO service_quick_links (
           id, team_id, service_id, env_id, label, url_template, host,
           params_json, description, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ql of payload.serviceQuickLinks) {
        const targetTeamId = teamIdMap.get(ql.team_id);
        const targetServiceId = serviceIdMap.get(ql.service_id);
        if (!targetTeamId || !targetServiceId) continue;
        if (findQl.get(targetTeamId, targetServiceId, ql.label, ql.url_template)) continue;
        const targetId = allocId('service_quick_links', ql.id, 'qlk');
        const targetEnvId = ql.env_id ? (envIdMap.get(ql.env_id) ?? null) : null;
        insertQl.run(
          targetId,
          targetTeamId,
          targetServiceId,
          targetEnvId,
          ql.label,
          ql.url_template,
          ql.host,
          ql.params_json,
          ql.description,
          ql.sort_order,
          ql.created_at,
          ql.updated_at,
        );
      }
    }

    // 8. 按 (team_id, env_id, name) 合并未删除凭据，使用目标主密钥重加密
    const activeMasterKeyId = keyRing.activeKeyId;
    const findCred = appDb.db.prepare(
      'SELECT id FROM credentials WHERE team_id = ? AND env_id = ? AND name = ? AND deleted_at IS NULL LIMIT 1',
    );
    const insertCred = appDb.db.prepare(
      `INSERT INTO credentials (
         id, team_id, env_id, name, kind, purpose, owner_membership_id,
         expires_at, status, current_version, available_fields_json,
         payload_envelope_json, master_key_id, created_by_user_id, created_at, updated_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const targetCredEnvId = new Map<string, string>();
    for (const c of payload.credentials) {
      const deletedAt = c.deleted_at ?? null;
      if (deletedAt !== null || c.payload_plaintext === null) continue;
      const targetTeamId = teamIdMap.get(c.team_id);
      const targetEnvId = envIdMap.get(c.env_id);
      const targetCreatorId = userIdMap.get(c.created_by_user_id) ?? actor.userId;
      if (!targetTeamId || !targetEnvId) continue;
      const existing = findCred.get(targetTeamId, targetEnvId, c.name) as { id: string } | undefined;
      if (existing) {
        credIdMap.set(c.id, existing.id);
        targetCredEnvId.set(existing.id, targetEnvId);
        skipped.credentials++;
        continue;
      }
      const targetId = allocId('credentials', c.id, 'crd');
      const ownerMemId = c.owner_membership_id ? (membershipIdMap.get(c.owner_membership_id) ?? null) : null;
      const envelopeJson = wrapCredentialPayload(
        keyRing,
        targetTeamId,
        targetId,
        c.current_version,
        c.payload_plaintext,
      );
      insertCred.run(
        targetId,
        targetTeamId,
        targetEnvId,
        c.name,
        c.kind,
        c.purpose,
        ownerMemId,
        c.expires_at,
        c.status,
        c.current_version,
        c.available_fields_json,
        envelopeJson,
        activeMasterKeyId,
        targetCreatorId,
        c.created_at,
        c.updated_at,
        null,
      );
      credIdMap.set(c.id, targetId);
      targetCredEnvId.set(targetId, targetEnvId);
      imported.credentials++;
    }

    // 9. Merge bindings (preserving prod/non-prod isolation)
    const insertBinding = appDb.db.prepare(
      `INSERT OR IGNORE INTO credential_bindings (
         id, team_id, env_id, credential_id, service_env_id, usage_note, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const b of payload.credentialBindings) {
      const targetTeamId = teamIdMap.get(b.team_id);
      const targetCredId = credIdMap.get(b.credential_id);
      const targetSeId = serviceEnvIdMap.get(b.service_env_id);
      const targetEnvId = envIdMap.get(b.env_id);
      if (!targetTeamId || !targetCredId || !targetSeId || !targetEnvId) continue;

      const credEnv = targetCredEnvId.get(targetCredId);
      const seEnv = targetSeEnvId.get(targetSeId);
      if (credEnv && seEnv && Boolean(targetEnvIsProd.get(credEnv)) !== Boolean(targetEnvIsProd.get(seEnv))) {
        continue;
      }

      const res = insertBinding.run(
        allocId('credential_bindings', b.id, 'bnd'),
        targetTeamId,
        targetEnvId,
        targetCredId,
        targetSeId,
        b.usage_note,
        b.created_at,
      );
      if (Number(res.changes) > 0) imported.bindings++;
    }

    // 10. Merge active credential grants
    const hasGrant = appDb.db.prepare(
      `SELECT 1 FROM credential_grants
       WHERE credential_id = ? AND membership_id = ? AND action = ? AND revoked_at IS NULL LIMIT 1`,
    );
    const insertGrant = appDb.db.prepare(
      `INSERT INTO credential_grants (
         id, team_id, credential_id, membership_id, action, expires_at,
         granted_by_membership_id, created_at, revoked_at, revoked_by_user_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    );
    for (const g of payload.credentialGrants) {
      if (g.revoked_at !== null) continue;
      const targetTeamId = teamIdMap.get(g.team_id);
      const targetCredId = credIdMap.get(g.credential_id);
      const targetMemId = membershipIdMap.get(g.membership_id);
      const targetGrantedBy = membershipIdMap.get(g.granted_by_membership_id);
      if (!targetTeamId || !targetCredId || !targetMemId || !targetGrantedBy) continue;
      if (hasGrant.get(targetCredId, targetMemId, g.action)) continue;
      insertGrant.run(
        allocId('credential_grants', g.id, 'grt'),
        targetTeamId,
        targetCredId,
        targetMemId,
        g.action,
        g.expires_at,
        targetGrantedBy,
        g.created_at,
      );
      imported.grants++;
    }

    // 11. Merge MCP connections (skip existing token hashes)
    const hasTokenHash = appDb.db.prepare('SELECT 1 FROM mcp_connections WHERE token_hash = ? LIMIT 1');
    const insertMcpConn = appDb.db.prepare(
      `INSERT INTO mcp_connections (
         id, team_id, membership_id, user_id, client_name, token_hash,
         allowed_tools_json, expires_at, created_at, revoked_at, last_used_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const mc of payload.mcpConnections) {
      if (hasTokenHash.get(mc.token_hash)) continue;
      const targetTeamId = teamIdMap.get(mc.team_id);
      const targetMemId = membershipIdMap.get(mc.membership_id);
      const targetUserId = userIdMap.get(mc.user_id);
      if (!targetTeamId || !targetMemId || !targetUserId) continue;
      insertMcpConn.run(
        allocId('mcp_connections', mc.id, 'mcp'),
        targetTeamId,
        targetMemId,
        targetUserId,
        mc.client_name,
        mc.token_hash,
        mc.allowed_tools_json,
        mc.expires_at,
        mc.created_at,
        mc.revoked_at,
        mc.last_used_at,
      );
    }

    // 12. Copy entry monitor settings & health records for merged/imported teams
    const insertSetting = appDb.db.prepare(
      `INSERT OR IGNORE INTO platform_settings (key, value_json, updated_by_user_id, updated_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const ps of payload.platformSettings) {
      if (!ps.key.startsWith('entry_monitor:')) continue;
      const srcTeamId = ps.key.slice('entry_monitor:'.length);
      const targetTeamId = teamIdMap.get(srcTeamId);
      if (!targetTeamId || !newTeamIds.has(targetTeamId)) continue;
      const updatedBy = ps.updated_by_user_id ? (userIdMap.get(ps.updated_by_user_id) ?? null) : null;
      const valJson = importMonitorSettingForMigration(targetTeamId, ps.value_json, keyRing);
      insertSetting.run(`entry_monitor:${targetTeamId}`, valJson, updatedBy, ps.updated_at);
    }

    // 合并健康历史、故障与维护窗口（避免破坏目标环境已有状态）
    if (Array.isArray(payload.entryProbeHistory) && payload.entryProbeHistory.length > 0) {
      const insertPrb = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_probe_history (
           id, team_id, service_id, service_env_id, entry_id, state, http_status,
           latency_ms, error_message, cert_expires_at, cert_days_remaining, in_maintenance, checked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const h of payload.entryProbeHistory) {
        const targetTeamId = teamIdMap.get(h.team_id);
        const targetSvcId = serviceIdMap.get(h.service_id);
        const targetSeId = serviceEnvIdMap.get(h.service_env_id);
        const targetEntryId = entryIdMap.get(h.entry_id);
        if (!targetTeamId || !targetSvcId || !targetSeId || !targetEntryId) continue;
        const targetId = allocId('entry_probe_history', h.id, 'prb');
        insertPrb.run(
          targetId, targetTeamId, targetSvcId, targetSeId, targetEntryId, h.state,
          h.http_status, h.latency_ms, h.error_message, h.cert_expires_at,
          h.cert_days_remaining, h.in_maintenance, h.checked_at,
        );
      }
    }
    if (Array.isArray(payload.entryProbeHourly) && payload.entryProbeHourly.length > 0) {
      const insertHr = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_probe_hourly (
           entry_id, bucket_start, team_id, service_id, total_checks, up_checks,
           failed_checks, maint_checks, latency_sum, latency_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const hr of payload.entryProbeHourly) {
        const targetTeamId = teamIdMap.get(hr.team_id);
        const targetSvcId = serviceIdMap.get(hr.service_id);
        const targetEntryId = entryIdMap.get(hr.entry_id);
        if (!targetTeamId || !targetSvcId || !targetEntryId) continue;
        insertHr.run(
          targetEntryId, hr.bucket_start, targetTeamId, targetSvcId, hr.total_checks,
          hr.up_checks, hr.failed_checks, hr.maint_checks, hr.latency_sum, hr.latency_count,
        );
      }
    }
    if (Array.isArray(payload.entryProbeDaily) && payload.entryProbeDaily.length > 0) {
      const insertDy = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_probe_daily (
           entry_id, day_start, team_id, service_id, total_checks, up_checks,
           failed_checks, maint_checks, latency_sum, latency_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const dy of payload.entryProbeDaily) {
        const targetTeamId = teamIdMap.get(dy.team_id);
        const targetSvcId = serviceIdMap.get(dy.service_id);
        const targetEntryId = entryIdMap.get(dy.entry_id);
        if (!targetTeamId || !targetSvcId || !targetEntryId) continue;
        insertDy.run(
          targetEntryId, dy.day_start, targetTeamId, targetSvcId, dy.total_checks,
          dy.up_checks, dy.failed_checks, dy.maint_checks, dy.latency_sum, dy.latency_count,
        );
      }
    }
    const incIdMap = new Map<string, string>();
    if (Array.isArray(payload.healthIncidents) && payload.healthIncidents.length > 0) {
      const insertInc = appDb.db.prepare(
        `INSERT OR IGNORE INTO health_incidents (
           id, team_id, service_id, service_env_id, entry_id, service_name_snapshot,
           env_name_snapshot, is_production_snapshot, entry_label_snapshot, entry_url_snapshot,
           status, trigger_state, last_error, failure_count, started_at, last_failed_at,
           resolved_at, duration_ms, claimed_by_user_id, claimed_by_name, claimed_at,
           resolution_summary, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const inc of payload.healthIncidents) {
        const targetTeamId = teamIdMap.get(inc.team_id);
        const targetSvcId = serviceIdMap.get(inc.service_id);
        const targetSeId = serviceEnvIdMap.get(inc.service_env_id);
        const targetEntryId = entryIdMap.get(inc.entry_id);
        if (!targetTeamId || !targetSvcId || !targetSeId || !targetEntryId) continue;
        const targetId = allocId('health_incidents', inc.id, 'inc');
        incIdMap.set(inc.id, targetId);
        const claimedBy = inc.claimed_by_user_id ? (userIdMap.get(inc.claimed_by_user_id) ?? null) : null;
        insertInc.run(
          targetId, targetTeamId, targetSvcId, targetSeId, targetEntryId,
          inc.service_name_snapshot, inc.env_name_snapshot, inc.is_production_snapshot,
          inc.entry_label_snapshot, inc.entry_url_snapshot, inc.status, inc.trigger_state,
          inc.last_error, inc.failure_count, inc.started_at, inc.last_failed_at,
          inc.resolved_at, inc.duration_ms, claimedBy, inc.claimed_by_name, inc.claimed_at,
          inc.resolution_summary, inc.created_at, inc.updated_at,
        );
      }
    }
    if (Array.isArray(payload.incidentUpdates) && payload.incidentUpdates.length > 0) {
      const insertUpd = appDb.db.prepare(
        `INSERT OR IGNORE INTO incident_updates (
           id, incident_id, team_id, kind, message, actor_user_id, actor_display_name, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const u of payload.incidentUpdates) {
        const targetIncId = incIdMap.get(u.incident_id);
        const targetTeamId = teamIdMap.get(u.team_id);
        if (!targetIncId || !targetTeamId) continue;
        const targetId = allocId('incident_updates', u.id, 'iup');
        const actorUid = u.actor_user_id ? (userIdMap.get(u.actor_user_id) ?? null) : null;
        insertUpd.run(
          targetId, targetIncId, targetTeamId, u.kind, u.message, actorUid,
          u.actor_display_name, u.created_at,
        );
      }
    }
    if (Array.isArray(payload.entryHealthStates) && payload.entryHealthStates.length > 0) {
      const insertSt = appDb.db.prepare(
        `INSERT OR IGNORE INTO entry_health_states (
           entry_id, team_id, service_id, service_env_id, entry_url, health_phase,
           consecutive_failures, consecutive_successes, last_state, last_http_status,
           last_latency_ms, last_error, last_checked_at, last_abnormal_at, cert_expires_at,
           cert_days_remaining, cert_last_notified_at, active_incident_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const st of payload.entryHealthStates) {
        const targetTeamId = teamIdMap.get(st.team_id);
        const targetSvcId = serviceIdMap.get(st.service_id);
        const targetSeId = serviceEnvIdMap.get(st.service_env_id);
        const targetEntryId = entryIdMap.get(st.entry_id);
        if (!targetTeamId || !targetSvcId || !targetSeId || !targetEntryId) continue;
        const targetActiveInc = st.active_incident_id ? (incIdMap.get(st.active_incident_id) ?? null) : null;
        insertSt.run(
          targetEntryId, targetTeamId, targetSvcId, targetSeId, st.entry_url,
          st.health_phase, st.consecutive_failures, st.consecutive_successes, st.last_state,
          st.last_http_status, st.last_latency_ms, st.last_error, st.last_checked_at,
          st.last_abnormal_at, st.cert_expires_at, st.cert_days_remaining,
          st.cert_last_notified_at, targetActiveInc, st.updated_at,
        );
      }
    }
    if (Array.isArray(payload.maintenanceWindows) && payload.maintenanceWindows.length > 0) {
      const findMw = appDb.db.prepare(
        'SELECT 1 FROM maintenance_windows WHERE team_id = ? AND title = ? AND start_at = ? LIMIT 1',
      );
      const insertMw = appDb.db.prepare(
        `INSERT OR IGNORE INTO maintenance_windows (
           id, team_id, title, description, scope_type, service_ids_json, env_id,
           start_at, end_at, pause_notifications, status, created_by_user_id,
           created_by_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const mw of payload.maintenanceWindows) {
        const targetTeamId = teamIdMap.get(mw.team_id);
        if (!targetTeamId) continue;
        if (findMw.get(targetTeamId, mw.title, mw.start_at)) continue;
        const targetId = allocId('maintenance_windows', mw.id, 'mnt');
        const targetEnvId = mw.env_id ? (envIdMap.get(mw.env_id) ?? null) : null;
        const creator = mw.created_by_user_id ? (userIdMap.get(mw.created_by_user_id) ?? null) : null;
        let mappedServiceIds: string[] = [];
        try {
          const parsed = JSON.parse(mw.service_ids_json);
          if (Array.isArray(parsed)) {
            mappedServiceIds = parsed
              .map((sid) => (typeof sid === 'string' ? serviceIdMap.get(sid) : undefined))
              .filter((x): x is string => Boolean(x));
          }
        } catch {
          mappedServiceIds = [];
        }
        insertMw.run(
          targetId, targetTeamId, mw.title, mw.description, mw.scope_type,
          JSON.stringify(mappedServiceIds), targetEnvId, mw.start_at, mw.end_at,
          mw.pause_notifications, mw.status, creator, mw.created_by_name,
          mw.created_at, mw.updated_at,
        );
      }
    }

    // 合并导入后同样按 (entry_id, bucket) 幂等补齐缺失的监控小时与每日聚合记录
    backfillProbeRollups(appDb);

    const fkIssues = appDb.db.prepare('PRAGMA foreign_key_check').all();
    if (fkIssues.length > 0) {
      throw badRequestError('合并导入后外键完整性校验失败，已自动回滚', 'MIGRATION_FK_VIOLATION');
    }

    audit.record({
      requestId,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      action: '增量合并导入系统迁移备份包',
      objectType: 'backup',
      objectId: payload.sourceInstallId,
      objectLabel: `新增 团队 ${imported.teams} / 服务 ${imported.services} / 入口 ${imported.entries} / 凭据 ${imported.credentials} / 账号 ${imported.users}`,
      result: 'success',
    });
  });

  imported.favicons = writeRestoredFavicons(config.faviconDir, payload.favicons, false);

  return {
    ok: true,
    mode: 'merge',
    imported,
    skipped,
    currentAdminStrategy: 'unchanged',
    settingsRestored: false,
  };
}
