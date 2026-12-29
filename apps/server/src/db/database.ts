import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SERVICE_GROUPS } from '@service-router/contracts';
import {
  CryptoEnvelopeError,
  decryptEnvelope,
  encryptEnvelope,
  type EncryptedEnvelope,
  type MasterKeyRing,
} from '../crypto/envelope.js';
import { generateId } from '../crypto/random.js';
import { CURRENT_SCHEMA_VERSION, SCHEMA_V1_SQL } from './schema.js';

export const MIN_SQLITE_VERSION = [3, 51, 3] as const;

export interface InstallMeta {
  installId: string;
  schemaVersion: number;
  masterKeyId: string;
  canaryJson: string;
  recoveryMode: boolean;
  createdAt: number;
  updatedAt: number;
}

export class DatabaseInitError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DatabaseInitError';
    this.code = code;
  }
}

export function compareVersions(a: string, b: readonly [number, number, number]): number {
  const parts = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const av = parts[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function configureConnection(db: DatabaseSync, readonly = false): void {
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!readonly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
    db.exec('PRAGMA wal_autocheckpoint = 1000;');
  }
}

/**
 * 幂等按 (entry_id, 时间桶) 检查并补齐缺失的小时与每日聚合记录：
 * - 兼容小时表有数据但每日表为空、部分团队缺失、部分时段缺失以及旧版迁移包仅含原始历史等全部场景；
 * - 已有聚合桶通过 NOT EXISTS 跳过，不重复累加。
 */
export function backfillProbeRollups(appDb: AppDatabase): {
  hourlyInserted: number;
  dailyInserted: number;
} {
  const hasRaw = Boolean(appDb.db.prepare('SELECT 1 FROM entry_probe_history LIMIT 1').get());
  if (!hasRaw) return { hourlyInserted: 0, dailyInserted: 0 };

  let hourlyInserted = 0;
  let dailyInserted = 0;

  appDb.transaction(() => {
    const hRes = appDb.db
      .prepare(
        `INSERT OR IGNORE INTO entry_probe_hourly (
           entry_id, bucket_start, team_id, service_id,
           total_checks, up_checks, failed_checks, maint_checks, latency_sum, latency_count
         )
         SELECT
           h.entry_id,
           (h.checked_at / 3600000) * 3600000 AS bucket_start,
           h.team_id,
           h.service_id,
           COUNT(*) AS total_checks,
           SUM(CASE WHEN h.in_maintenance = 0 AND h.state IN ('reachable','redirect','auth') THEN 1 ELSE 0 END) AS up_checks,
           SUM(CASE WHEN h.in_maintenance = 0 AND h.state IN ('http_error','timeout','unreachable','tls_error') THEN 1 ELSE 0 END) AS failed_checks,
           SUM(CASE WHEN h.in_maintenance = 1 THEN 1 ELSE 0 END) AS maint_checks,
           SUM(CASE WHEN h.state IN ('reachable','redirect','auth') AND h.latency_ms IS NOT NULL AND h.latency_ms >= 0 THEN h.latency_ms ELSE 0 END) AS latency_sum,
           SUM(CASE WHEN h.state IN ('reachable','redirect','auth') AND h.latency_ms IS NOT NULL AND h.latency_ms >= 0 THEN 1 ELSE 0 END) AS latency_count
         FROM entry_probe_history h
         WHERE h.state IN ('reachable','redirect','auth','http_error','timeout','unreachable','tls_error')
           AND NOT EXISTS (
             SELECT 1 FROM entry_probe_hourly hr
             WHERE hr.entry_id = h.entry_id
               AND hr.bucket_start = (h.checked_at / 3600000) * 3600000
           )
         GROUP BY h.entry_id, bucket_start, h.team_id, h.service_id`,
      )
      .run();
    hourlyInserted = Number(hRes.changes ?? 0);

    const dRes = appDb.db
      .prepare(
        `INSERT OR IGNORE INTO entry_probe_daily (
           entry_id, day_start, team_id, service_id,
           total_checks, up_checks, failed_checks, maint_checks, latency_sum, latency_count
         )
         SELECT
           h.entry_id,
           (h.checked_at / 86400000) * 86400000 AS day_start,
           h.team_id,
           h.service_id,
           COUNT(*) AS total_checks,
           SUM(CASE WHEN h.in_maintenance = 0 AND h.state IN ('reachable','redirect','auth') THEN 1 ELSE 0 END) AS up_checks,
           SUM(CASE WHEN h.in_maintenance = 0 AND h.state IN ('http_error','timeout','unreachable','tls_error') THEN 1 ELSE 0 END) AS failed_checks,
           SUM(CASE WHEN h.in_maintenance = 1 THEN 1 ELSE 0 END) AS maint_checks,
           SUM(CASE WHEN h.state IN ('reachable','redirect','auth') AND h.latency_ms IS NOT NULL AND h.latency_ms >= 0 THEN h.latency_ms ELSE 0 END) AS latency_sum,
           SUM(CASE WHEN h.state IN ('reachable','redirect','auth') AND h.latency_ms IS NOT NULL AND h.latency_ms >= 0 THEN 1 ELSE 0 END) AS latency_count
         FROM entry_probe_history h
         WHERE h.state IN ('reachable','redirect','auth','http_error','timeout','unreachable','tls_error')
           AND NOT EXISTS (
             SELECT 1 FROM entry_probe_daily d
             WHERE d.entry_id = h.entry_id
               AND d.day_start = (h.checked_at / 86400000) * 86400000
           )
         GROUP BY h.entry_id, day_start, h.team_id, h.service_id`,
      )
      .run();
    dailyInserted = Number(dRes.changes ?? 0);
  });

  return { hourlyInserted, dailyInserted };
}

export class AppDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly sqliteVersion: string;
  private inTransaction = false;

  constructor(dbPath: string, readonly = false) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath, { readOnly: readonly });
    configureConnection(this.db, readonly);
    const row = this.db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    this.sqliteVersion = row.v;
    if (compareVersions(this.sqliteVersion, MIN_SQLITE_VERSION) < 0) {
      this.db.close();
      throw new DatabaseInitError(
        'UNSUPPORTED_SQLITE_VERSION',
        `SQLite 版本过低 (${this.sqliteVersion})，要求 >= ${MIN_SQLITE_VERSION.join('.')}`,
      );
    }
  }

  static initializeNew(dbPath: string, keyRing: MasterKeyRing): { appDb: AppDatabase; installId: string } {
    if (fs.existsSync(dbPath)) {
      throw new DatabaseInitError(
        'ALREADY_INITIALIZED',
        `数据库文件已存在，禁止重复初始化：${dbPath}`,
      );
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const appDb = new AppDatabase(dbPath, false);
    const installId = generateId('inst');
    const now = Date.now();
    const canaryEnvelope = encryptEnvelope(
      keyRing,
      {
        formatVersion: 1,
        purpose: 'key_canary',
        scopeId: installId,
        objectId: 'install_canary',
        recordVersion: 1,
      },
      `service-router-canary:${installId}`,
    );

    appDb.transaction(() => {
      appDb.db.exec(SCHEMA_V1_SQL);
      appDb.db
        .prepare(
          `INSERT INTO install_meta (singleton_id, install_id, schema_version, master_key_id, canary_json, recovery_mode, created_at, updated_at)
           VALUES (1, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          installId,
          CURRENT_SCHEMA_VERSION,
          keyRing.activeKeyId,
          JSON.stringify(canaryEnvelope),
          now,
          now,
        );
    });

    return { appDb, installId };
  }

  static openAndVerify(dbPath: string, keyRing: MasterKeyRing, readonly = false): AppDatabase {
    if (!fs.existsSync(dbPath)) {
      throw new DatabaseInitError(
        'DATABASE_NOT_INITIALIZED',
        `未找到已初始化的数据库：${dbPath}。请先显式执行初始化命令，常规启动禁止自动建库。`,
      );
    }
    const appDb = new AppDatabase(dbPath, readonly);
    try {
      const meta = appDb.getInstallMeta();
      if (!meta) {
        throw new DatabaseInitError('MISSING_INSTALL_META', '缺少安装标识记录，拒绝启动');
      }
      if (meta.schemaVersion !== CURRENT_SCHEMA_VERSION) {
        throw new DatabaseInitError(
          'UNKNOWN_SCHEMA_VERSION',
          `数据库架构版本 (${meta.schemaVersion}) 与当前应用 (${CURRENT_SCHEMA_VERSION}) 不匹配，拒绝启动`,
        );
      }
      if (!keyRing.hasKey(meta.masterKeyId)) {
        throw new DatabaseInitError(
          'MASTER_KEY_MISMATCH',
          `主密钥编号不匹配：数据库需要 ${meta.masterKeyId}，但当前仅加载了 [${keyRing.listKeyIds().join(', ')}]`,
        );
      }
      const canary = JSON.parse(meta.canaryJson) as EncryptedEnvelope;
      const expectedPlain = `service-router-canary:${meta.installId}`;
      const actualPlain = decryptEnvelope(
        keyRing,
        {
          formatVersion: 1,
          purpose: 'key_canary',
          scopeId: meta.installId,
          objectId: 'install_canary',
          recordVersion: 1,
        },
        canary,
      );
      if (actualPlain !== expectedPlain) {
        throw new DatabaseInitError('CANARY_MISMATCH', '主密钥校验记录内容不匹配');
      }
      if (!readonly) {
        // 旧版回退后不认识移除标记，数据库约束防止其重新激活已归档的身份。
        if (!appDb.db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'removed_at'").get()) {
          appDb.db.exec("ALTER TABLE users ADD COLUMN removed_at INTEGER CHECK (removed_at IS NULL OR status = 'frozen')");
        }
        if (!appDb.db.prepare("SELECT 1 FROM pragma_table_info('services') WHERE name = 'runbook_md'").get()) {
          appDb.db.exec("ALTER TABLE services ADD COLUMN runbook_md TEXT NOT NULL DEFAULT ''");
        }
        if (!appDb.db.prepare("SELECT 1 FROM pragma_table_info('credentials') WHERE name = 'deleted_at'").get()) {
          appDb.db.exec('ALTER TABLE credentials ADD COLUMN deleted_at INTEGER');
        }
        if (!appDb.db.prepare("SELECT 1 FROM pragma_table_info('mcp_proposals') WHERE name = 'proposal_kind'").get()) {
          appDb.db.exec("ALTER TABLE mcp_proposals ADD COLUMN proposal_kind TEXT NOT NULL DEFAULT 'create_service'");
        }
        if (!appDb.db.prepare("SELECT 1 FROM pragma_table_info('mcp_proposals') WHERE name = 'payload_json'").get()) {
          appDb.db.exec("ALTER TABLE mcp_proposals ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}'");
        }
        if (!appDb.db.prepare("SELECT 1 FROM pragma_table_info('team_memberships') WHERE name = 'service_access_mode'").get()) {
          appDb.db.exec(
            "ALTER TABLE team_memberships ADD COLUMN service_access_mode TEXT NOT NULL DEFAULT 'all' CHECK (service_access_mode IN ('all', 'selected'))",
          );
        }
        appDb.db.exec(`
          CREATE TABLE IF NOT EXISTS platform_settings (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_by_user_id TEXT REFERENCES users(id),
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS user_service_orders (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            sort_order INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, team_id, service_id),
            FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_user_service_orders_lookup
            ON user_service_orders(user_id, team_id, sort_order ASC);
          CREATE TABLE IF NOT EXISTS service_groups (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '#7b61ff',
            sort_order INTEGER NOT NULL DEFAULT 10,
            created_at INTEGER NOT NULL,
            UNIQUE(team_id, name)
          );
          CREATE INDEX IF NOT EXISTS idx_service_groups_team
            ON service_groups(team_id, sort_order ASC);
          CREATE TABLE IF NOT EXISTS member_service_access (
            membership_id TEXT NOT NULL,
            team_id TEXT NOT NULL,
            service_id TEXT NOT NULL,
            granted_by_membership_id TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (membership_id, service_id),
            FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE CASCADE,
            FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_member_service_access_team
            ON member_service_access(team_id, membership_id);
          CREATE TABLE IF NOT EXISTS workspaces (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            scope TEXT NOT NULL CHECK (scope IN ('personal', 'team')),
            owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            icon TEXT NOT NULL DEFAULT 'LayoutDashboard',
            color TEXT NOT NULL DEFAULT '#7b61ff',
            env_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
            runbook_md TEXT NOT NULL DEFAULT '',
            checklist_json TEXT NOT NULL DEFAULT '[]',
            sort_order INTEGER NOT NULL DEFAULT 10,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(id, team_id)
          );
          CREATE INDEX IF NOT EXISTS idx_workspaces_team_scope
            ON workspaces(team_id, scope, sort_order ASC);
          CREATE INDEX IF NOT EXISTS idx_workspaces_owner
            ON workspaces(owner_user_id, team_id);
          CREATE TABLE IF NOT EXISTS workspace_entries (
            workspace_id TEXT NOT NULL,
            team_id TEXT NOT NULL,
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            sort_order INTEGER NOT NULL DEFAULT 0,
            note TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            PRIMARY KEY (workspace_id, entry_id),
            FOREIGN KEY (workspace_id, team_id) REFERENCES workspaces(id, team_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_workspace_entries_order
            ON workspace_entries(workspace_id, sort_order ASC);
          CREATE TABLE IF NOT EXISTS service_quick_links (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            env_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
            label TEXT NOT NULL,
            url_template TEXT NOT NULL,
            host TEXT NOT NULL,
            params_json TEXT NOT NULL DEFAULT '[]',
            description TEXT NOT NULL DEFAULT '',
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(id, team_id),
            FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_quick_links_service
            ON service_quick_links(team_id, service_id, sort_order ASC);
          CREATE TABLE IF NOT EXISTS workspace_quick_links (
            workspace_id TEXT NOT NULL,
            team_id TEXT NOT NULL,
            quick_link_id TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (workspace_id, quick_link_id),
            FOREIGN KEY (workspace_id, team_id) REFERENCES workspaces(id, team_id) ON DELETE CASCADE,
            FOREIGN KEY (quick_link_id, team_id) REFERENCES service_quick_links(id, team_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_workspace_quick_links_order
            ON workspace_quick_links(workspace_id, sort_order ASC);
          CREATE TABLE IF NOT EXISTS entry_probe_history (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            service_env_id TEXT NOT NULL,
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            state TEXT NOT NULL,
            http_status INTEGER,
            latency_ms INTEGER,
            error_message TEXT NOT NULL DEFAULT '',
            cert_expires_at INTEGER,
            cert_days_remaining INTEGER,
            in_maintenance INTEGER NOT NULL DEFAULT 0,
            checked_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_probe_history_entry_time
            ON entry_probe_history(entry_id, checked_at DESC);
          CREATE INDEX IF NOT EXISTS idx_probe_history_team_time
            ON entry_probe_history(team_id, checked_at DESC);
          CREATE TABLE IF NOT EXISTS entry_probe_hourly (
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            bucket_start INTEGER NOT NULL,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            total_checks INTEGER NOT NULL DEFAULT 0,
            up_checks INTEGER NOT NULL DEFAULT 0,
            failed_checks INTEGER NOT NULL DEFAULT 0,
            maint_checks INTEGER NOT NULL DEFAULT 0,
            latency_sum INTEGER NOT NULL DEFAULT 0,
            latency_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (entry_id, bucket_start)
          );
          CREATE INDEX IF NOT EXISTS idx_probe_hourly_team_bucket
            ON entry_probe_hourly(team_id, bucket_start DESC);
          CREATE TABLE IF NOT EXISTS entry_probe_daily (
            entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
            day_start INTEGER NOT NULL,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            total_checks INTEGER NOT NULL DEFAULT 0,
            up_checks INTEGER NOT NULL DEFAULT 0,
            failed_checks INTEGER NOT NULL DEFAULT 0,
            maint_checks INTEGER NOT NULL DEFAULT 0,
            latency_sum INTEGER NOT NULL DEFAULT 0,
            latency_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (entry_id, day_start)
          );
          CREATE INDEX IF NOT EXISTS idx_probe_daily_team_day
            ON entry_probe_daily(team_id, day_start DESC);
          CREATE TABLE IF NOT EXISTS entry_health_states (
            entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            service_env_id TEXT NOT NULL,
            entry_url TEXT NOT NULL,
            health_phase TEXT NOT NULL DEFAULT 'unknown' CHECK (health_phase IN ('healthy', 'degraded', 'down', 'maintenance', 'unknown')),
            consecutive_failures INTEGER NOT NULL DEFAULT 0,
            consecutive_successes INTEGER NOT NULL DEFAULT 0,
            last_state TEXT NOT NULL DEFAULT 'reachable',
            last_http_status INTEGER,
            last_latency_ms INTEGER,
            last_error TEXT NOT NULL DEFAULT '',
            last_checked_at INTEGER NOT NULL,
            last_abnormal_at INTEGER,
            cert_expires_at INTEGER,
            cert_days_remaining INTEGER,
            cert_last_notified_at INTEGER,
            active_incident_id TEXT,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_health_states_team
            ON entry_health_states(team_id, service_id);
          CREATE TABLE IF NOT EXISTS health_incidents (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            service_id TEXT NOT NULL,
            service_env_id TEXT NOT NULL,
            entry_id TEXT NOT NULL,
            service_name_snapshot TEXT NOT NULL,
            env_name_snapshot TEXT NOT NULL,
            is_production_snapshot INTEGER NOT NULL DEFAULT 0,
            entry_label_snapshot TEXT NOT NULL,
            entry_url_snapshot TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
            trigger_state TEXT NOT NULL,
            last_error TEXT NOT NULL DEFAULT '',
            failure_count INTEGER NOT NULL DEFAULT 1,
            started_at INTEGER NOT NULL,
            last_failed_at INTEGER NOT NULL,
            resolved_at INTEGER,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            claimed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            claimed_by_name TEXT,
            claimed_at INTEGER,
            resolution_summary TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_incidents_team_status
            ON health_incidents(team_id, status, started_at DESC);
          CREATE INDEX IF NOT EXISTS idx_incidents_entry
            ON health_incidents(entry_id, started_at DESC);
          CREATE INDEX IF NOT EXISTS idx_incidents_service
            ON health_incidents(team_id, service_id, started_at DESC);
          CREATE TABLE IF NOT EXISTS incident_updates (
            id TEXT PRIMARY KEY,
            incident_id TEXT NOT NULL REFERENCES health_incidents(id) ON DELETE CASCADE,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('detected', 'claimed', 'note', 'resolved', 'recovered', 'reopened')),
            message TEXT NOT NULL,
            actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            actor_display_name TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_incident_updates_incident
            ON incident_updates(incident_id, created_at ASC);
          CREATE TABLE IF NOT EXISTS maintenance_windows (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            scope_type TEXT NOT NULL CHECK (scope_type IN ('all', 'services')),
            service_ids_json TEXT NOT NULL DEFAULT '[]',
            env_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
            start_at INTEGER NOT NULL,
            end_at INTEGER NOT NULL,
            pause_notifications INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL CHECK (status IN ('scheduled', 'active', 'completed', 'cancelled')),
            created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_by_name TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_maintenance_team_time
            ON maintenance_windows(team_id, start_at DESC);
          CREATE TABLE IF NOT EXISTS notifications (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('incident_opened', 'incident_recovered', 'incident_claimed', 'cert_expiring', 'maintenance_started')),
            severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'info', 'success')),
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            service_id TEXT,
            incident_id TEXT,
            entry_id TEXT,
            read_at INTEGER,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_notifications_user_team
            ON notifications(user_id, team_id, read_at, created_at DESC);
        `);
        // 按 (entry_id, 时间桶) 幂等补齐缺失的小时与每日聚合记录
        backfillProbeRollups(appDb);
        // 为尚未初始化分组表的存量团队自动补齐默认分组及已有服务用到的自定义分组名
        const teamsMissingGroups = appDb.db
          .prepare(
            `SELECT t.id FROM teams t
             WHERE NOT EXISTS (SELECT 1 FROM service_groups sg WHERE sg.team_id = t.id)`,
          )
          .all() as Array<{ id: string }>;
        if (teamsMissingGroups.length > 0) {
          const insGrp = appDb.db.prepare(
            `INSERT OR IGNORE INTO service_groups (id, team_id, name, color, sort_order, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          );
          const customNamesStmt = appDb.db.prepare(
            'SELECT DISTINCT group_name FROM services WHERE team_id = ? AND archived_at IS NULL',
          );
          const now = Date.now();
          appDb.transaction(() => {
            for (const { id: teamId } of teamsMissingGroups) {
              for (const g of DEFAULT_SERVICE_GROUPS) {
                insGrp.run(generateId('grp'), teamId, g.name, g.color, g.sortOrder, now);
              }
              const used = customNamesStmt.all(teamId) as Array<{ group_name: string }>;
              let nextOrder = 50;
              for (const row of used) {
                const name = row.group_name?.trim();
                if (!name) continue;
                insGrp.run(generateId('grp'), teamId, name, '#7b61ff', nextOrder, now);
                nextOrder += 10;
              }
            }
          });
        }
        const bindingTableSql = (
          appDb.db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'credential_bindings'")
            .get() as { sql?: string } | undefined
        )?.sql ?? '';
        if (bindingTableSql.includes('REFERENCES credentials(id, team_id, env_id)')) {
          appDb.db.exec('PRAGMA foreign_keys = OFF;');
          try {
            appDb.transaction(() => {
              appDb.db.exec(`
                CREATE TABLE service_environments_new (
                  id TEXT PRIMARY KEY,
                  team_id TEXT NOT NULL,
                  service_id TEXT NOT NULL,
                  env_id TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  UNIQUE(service_id, env_id),
                  UNIQUE(id, team_id),
                  UNIQUE(id, team_id, env_id),
                  FOREIGN KEY (service_id, team_id) REFERENCES services(id, team_id) ON DELETE CASCADE,
                  FOREIGN KEY (env_id, team_id) REFERENCES environments(id, team_id) ON DELETE RESTRICT
                );
                INSERT INTO service_environments_new (id, team_id, service_id, env_id, created_at)
                SELECT id, team_id, service_id, env_id, created_at FROM service_environments;
                DROP TABLE service_environments;
                ALTER TABLE service_environments_new RENAME TO service_environments;
                CREATE INDEX IF NOT EXISTS idx_service_env_team ON service_environments(team_id, env_id);

                CREATE TABLE credential_bindings_new (
                  id TEXT PRIMARY KEY,
                  team_id TEXT NOT NULL,
                  env_id TEXT NOT NULL,
                  credential_id TEXT NOT NULL,
                  service_env_id TEXT NOT NULL,
                  usage_note TEXT NOT NULL DEFAULT '',
                  created_at INTEGER NOT NULL,
                  UNIQUE(credential_id, service_env_id),
                  FOREIGN KEY (credential_id, team_id) REFERENCES credentials(id, team_id) ON DELETE CASCADE,
                  FOREIGN KEY (service_env_id, team_id) REFERENCES service_environments(id, team_id) ON DELETE CASCADE
                );
                INSERT INTO credential_bindings_new (id, team_id, env_id, credential_id, service_env_id, usage_note, created_at)
                SELECT id, team_id, env_id, credential_id, service_env_id, usage_note, created_at FROM credential_bindings;
                DROP TABLE credential_bindings;
                ALTER TABLE credential_bindings_new RENAME TO credential_bindings;
                CREATE INDEX IF NOT EXISTS idx_bindings_se ON credential_bindings(service_env_id);
                CREATE INDEX IF NOT EXISTS idx_bindings_cred ON credential_bindings(credential_id);
              `);
            });
            const fkViolations = appDb.db.prepare('PRAGMA foreign_key_check').all();
            if (fkViolations.length > 0) {
              throw new Error(`credential_bindings 迁移后外键校验失败：${JSON.stringify(fkViolations)}`);
            }
          } finally {
            appDb.db.exec('PRAGMA foreign_keys = ON;');
          }
        }
        const mcpCols = appDb.db
          .prepare('PRAGMA table_info(mcp_connections)')
          .all() as Array<{ name: string; notnull: number }>;
        const mcpExpiresCol = mcpCols.find((c) => c.name === 'expires_at');
        if (mcpExpiresCol && mcpExpiresCol.notnull === 1) {
          appDb.db.exec('PRAGMA foreign_keys = OFF;');
          try {
            appDb.transaction(() => {
              appDb.db.exec(`
                CREATE TABLE mcp_connections_new (
                  id TEXT PRIMARY KEY,
                  team_id TEXT NOT NULL,
                  membership_id TEXT NOT NULL,
                  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                  client_name TEXT NOT NULL,
                  token_hash TEXT NOT NULL UNIQUE,
                  allowed_tools_json TEXT NOT NULL,
                  expires_at INTEGER,
                  created_at INTEGER NOT NULL,
                  revoked_at INTEGER,
                  last_used_at INTEGER,
                  FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE CASCADE
                );
                INSERT INTO mcp_connections_new (
                  id, team_id, membership_id, user_id, client_name, token_hash,
                  allowed_tools_json, expires_at, created_at, revoked_at, last_used_at
                )
                SELECT id, team_id, membership_id, user_id, client_name, token_hash,
                       allowed_tools_json, expires_at, created_at, revoked_at, last_used_at
                FROM mcp_connections;
                DROP TABLE mcp_connections;
                ALTER TABLE mcp_connections_new RENAME TO mcp_connections;
                CREATE INDEX IF NOT EXISTS idx_mcp_conn_member ON mcp_connections(membership_id);
              `);
            });
            const fkViolations = appDb.db.prepare('PRAGMA foreign_key_check').all();
            if (fkViolations.length > 0) {
              throw new Error(`mcp_connections 迁移后外键校验失败：${JSON.stringify(fkViolations)}`);
            }
          } finally {
            appDb.db.exec('PRAGMA foreign_keys = ON;');
          }
        }
        // 一次性为历史凭据补齐登记人本人的初始取用与更新权（跳过已被显式撤销过的记录）。
        if (!appDb.getPlatformSetting('migration:creator_initial_grants_v1')) {
          appDb.transaction(() => {
            const now = Date.now();
            const rows = appDb.db
              .prepare(
                `SELECT c.id AS credential_id, c.team_id, m.id AS membership_id
                 FROM credentials c
                 JOIN team_memberships m
                   ON m.team_id = c.team_id AND m.user_id = c.created_by_user_id AND m.status = 'active'
                 WHERE c.status = 'active' AND c.deleted_at IS NULL`,
              )
              .all() as Array<{ credential_id: string; team_id: string; membership_id: string }>;
            const hasAnyGrantStmt = appDb.db.prepare(
              `SELECT 1 FROM credential_grants
               WHERE credential_id = ? AND membership_id = ? AND action = ? LIMIT 1`,
            );
            const insertGrantStmt = appDb.db.prepare(
              `INSERT INTO credential_grants (
                 id, team_id, credential_id, membership_id, action, expires_at,
                 granted_by_membership_id, created_at
               ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
            );
            for (const row of rows) {
              for (const action of ['reveal', 'update'] as const) {
                if (!hasAnyGrantStmt.get(row.credential_id, row.membership_id, action)) {
                  insertGrantStmt.run(
                    generateId('grt'),
                    row.team_id,
                    row.credential_id,
                    row.membership_id,
                    action,
                    row.membership_id,
                    now,
                  );
                }
              }
            }
            appDb.setPlatformSetting('migration:creator_initial_grants_v1', { completedAt: now }, null);
          });
        }
      }
      return appDb;
    } catch (err) {
      appDb.close();
      if (err instanceof DatabaseInitError || err instanceof CryptoEnvelopeError) {
        throw err;
      }
      throw new DatabaseInitError(
        'DB_VERIFY_FAILED',
        `数据库启动校验失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  getInstallMeta(): InstallMeta | null {
    try {
      const row = this.db
        .prepare(
          `SELECT install_id, schema_version, master_key_id, canary_json, recovery_mode, created_at, updated_at
           FROM install_meta WHERE singleton_id = 1`,
        )
        .get() as
        | {
            install_id: string;
            schema_version: number;
            master_key_id: string;
            canary_json: string;
            recovery_mode: number;
            created_at: number;
            updated_at: number;
          }
        | undefined;
      if (!row) return null;
      return {
        installId: row.install_id,
        schemaVersion: row.schema_version,
        masterKeyId: row.master_key_id,
        canaryJson: row.canary_json,
        recoveryMode: row.recovery_mode === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    } catch {
      return null;
    }
  }

  isRecoveryMode(): boolean {
    return this.getInstallMeta()?.recoveryMode ?? false;
  }

  setRecoveryMode(enabled: boolean): void {
    this.db
      .prepare('UPDATE install_meta SET recovery_mode = ?, updated_at = ? WHERE singleton_id = 1')
      .run(enabled ? 1 : 0, Date.now());
  }

  getPlatformSetting<T>(key: string): T | null {
    try {
      const row = this.db
        .prepare('SELECT value_json FROM platform_settings WHERE key = ?')
        .get(key) as { value_json: string } | undefined;
      if (!row) return null;
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setPlatformSetting(key: string, value: unknown, updatedByUserId: string | null): void {
    this.db
      .prepare(
        `INSERT INTO platform_settings (key, value_json, updated_by_user_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_by_user_id = excluded.updated_by_user_id,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), updatedByUserId, Date.now());
  }

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    this.inTransaction = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if connection closed
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  checkWritable(): boolean {
    try {
      this.transaction(() => {
        this.db
          .prepare('UPDATE install_meta SET updated_at = updated_at WHERE singleton_id = 1')
          .run();
      });
      return true;
    } catch {
      return false;
    }
  }

  runIntegrityChecks(): { integrityOk: boolean; foreignKeysOk: boolean; details: string[] } {
    const details: string[] = [];
    const integrityRows = this.db.prepare('PRAGMA integrity_check').all() as {
      integrity_check: string;
    }[];
    const integrityOk =
      integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    if (!integrityOk) {
      details.push(...integrityRows.map((r) => `integrity_check: ${r.integrity_check}`));
    }
    const fkRows = this.db.prepare('PRAGMA foreign_key_check').all() as Record<string, unknown>[];
    const foreignKeysOk = fkRows.length === 0;
    if (!foreignKeysOk) {
      details.push(`foreign_key_check violations: ${fkRows.length}`);
    }
    return { integrityOk, foreignKeysOk, details };
  }

  getSizeStats(): { dbSizeBytes: number; walSizeBytes: number } {
    const statSafe = (p: string): number => {
      try {
        return fs.statSync(p).size;
      } catch {
        return 0;
      }
    };
    return {
      dbSizeBytes: statSafe(this.dbPath),
      walSizeBytes: statSafe(`${this.dbPath}-wal`),
    };
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }
}
