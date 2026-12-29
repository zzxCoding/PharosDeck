import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';
import type {
  ExportMigrationBackupResponse,
  GenerateBackupKeyResponse,
  ImportMigrationBackupResult,
  ImportMigrationMode,
  MigrationPreviewDto,
  MigrationProbeHistoryMode,
  SystemStatusDto,
} from '@service-router/contracts';
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from 'age-encryption';
import type { ServerConfig } from '../../config/index.js';
import {
  encryptEnvelope,
  generateId,
  rewrapEnvelope,
  type EncryptedEnvelope,
  type MasterKeyRing,
} from '../../crypto/index.js';
import { AppDatabase } from '../../db/database.js';
import { CURRENT_SCHEMA_VERSION } from '../../db/schema.js';
import { badRequestError, notFoundError } from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import {
  exportMigrationBundle as exportMigrationBundleImpl,
  importMigrationBundle as importMigrationBundleImpl,
  previewMigrationBundle as previewMigrationBundleImpl,
  type MigrationActor,
} from './migration-bundle.js';

export interface BackupManifest {
  backupId: string;
  installId: string;
  appVersion: string;
  schemaVersion: number;
  sqliteVersion: string;
  requiredMasterKeyIds: string[];
  createdAt: number;
  fileName: string;
  plaintextSha256: string;
  encryptedSha256: string;
  sizeBytes: number;
}

export async function generateBackupKeyPair(): Promise<{
  identity: string;
  recipient: string;
}> {
  const identity = await generateIdentity();
  const recipient = await identityToRecipient(identity);
  return { identity, recipient };
}

export class OpsService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly keyRing: MasterKeyRing,
    private readonly config: ServerConfig,
    private readonly audit: AuditService,
  ) {}

  getSystemStatus(): SystemStatusDto {
    const meta = this.appDb.getInstallMeta()!;
    const sizes = this.appDb.getSizeStats();
    let diskFreeBytes: number | null = null;
    try {
      const st = fs.statfsSync(this.config.dataDir);
      diskFreeBytes = Number(st.bavail) * Number(st.bsize);
    } catch {
      diskFreeBytes = null;
    }

    const lastBackupRow = this.appDb.db
      .prepare(
        `SELECT id, file_name, created_at, size_bytes, status, transferred_at
         FROM backup_records ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as
      | {
          id: string;
          file_name: string;
          created_at: number;
          size_bytes: number;
          status: string;
          transferred_at: number | null;
        }
      | undefined;

    return {
      appVersion: this.config.appVersion,
      nodeVersion: process.version,
      sqliteVersion: this.appDb.sqliteVersion,
      installId: meta.installId,
      masterKeyId: meta.masterKeyId,
      recoveryMode: meta.recoveryMode,
      dbSizeBytes: sizes.dbSizeBytes,
      walSizeBytes: sizes.walSizeBytes,
      diskFreeBytes,
      lastBackup: lastBackupRow
        ? {
            id: lastBackupRow.id,
            fileName: lastBackupRow.file_name,
            createdAt: lastBackupRow.created_at,
            sizeBytes: lastBackupRow.size_bytes,
            status: lastBackupRow.status,
            transferredAt: lastBackupRow.transferred_at,
          }
        : null,
      allowedHostPatterns: this.config.allowedHostPatterns,
      legacyHttpHosts: this.config.legacyHttpHosts,
      allowHttpForAllowedHosts: this.config.allowHttpForAllowedHosts,
      blockSensitiveUrlParams: this.config.blockSensitiveUrlParams,
      allowProbeExternalHosts: this.config.allowProbeExternalHosts,
    };
  }

  listBackups(): Array<{
    id: string;
    fileName: string;
    sizeBytes: number;
    status: string;
    createdAt: number;
    transferredAt: number | null;
    manifest: BackupManifest;
  }> {
    const rows = this.appDb.db
      .prepare(
        `SELECT id, file_name, manifest_json, size_bytes, status, created_at, transferred_at
         FROM backup_records ORDER BY created_at DESC LIMIT 30`,
      )
      .all() as Array<{
      id: string;
      file_name: string;
      manifest_json: string;
      size_bytes: number;
      status: string;
      created_at: number;
      transferred_at: number | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      fileName: r.file_name,
      sizeBytes: r.size_bytes,
      status: r.status,
      createdAt: r.created_at,
      transferredAt: r.transferred_at,
      manifest: JSON.parse(r.manifest_json),
    }));
  }

  getBackupDownloadFile(
    backupId: string,
    kind: 'backup' | 'manifest',
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): { fileName: string; contentType: string; content: Buffer } {
    const row = this.appDb.db
      .prepare('SELECT id, file_name FROM backup_records WHERE id = ?')
      .get(backupId) as { id: string; file_name: string } | undefined;
    if (!row) {
      throw notFoundError('未找到指定的备份记录');
    }

    const baseName = path.basename(row.file_name);
    const targetName = kind === 'manifest' ? `${baseName}.manifest.json` : baseName;
    const backupRoot = path.resolve(this.config.backupDir);
    const fullPath = path.resolve(backupRoot, targetName);
    if (!fullPath.startsWith(`${backupRoot}${path.sep}`)) {
      throw badRequestError('备份文件路径无效', 'INVALID_BACKUP_PATH');
    }
    if (!fs.existsSync(fullPath)) {
      throw notFoundError('宿主机磁盘上未找到该备份文件，可能已被移走或清理');
    }

    const content = fs.readFileSync(fullPath);
    this.appDb.transaction(() => {
      this.audit.record({
        requestId,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        action: kind === 'manifest' ? '下载备份清单' : '下载加密备份',
        objectType: 'backup',
        objectId: backupId,
        objectLabel: targetName,
        result: 'success',
      });
    });

    return {
      fileName: targetName,
      contentType: kind === 'manifest' ? 'application/json; charset=utf-8' : 'application/octet-stream',
      content,
    };
  }

  async generateAndStoreBackupKeyPair(
    savePublicKey: boolean,
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): Promise<GenerateBackupKeyResponse> {
    const { identity, recipient } = await generateBackupKeyPair();
    if (savePublicKey) {
      fs.mkdirSync(path.dirname(this.config.backupRecipientPath), { recursive: true });
      fs.writeFileSync(this.config.backupRecipientPath, `${recipient}\n`, { mode: 0o600 });
    }
    this.appDb.transaction(() => {
      this.audit.record({
        requestId,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        action: '生成 age 备份密钥对',
        objectType: 'backup',
        objectLabel: savePublicKey
          ? `公钥已写入 ${path.basename(this.config.backupRecipientPath)}`
          : '仅临时生成未写入配置',
        result: 'success',
      });
    });
    return {
      recipient,
      identity,
      savedToConfig: savePublicKey,
      recipientPath: this.config.backupRecipientPath,
    };
  }

  exportMigrationBundle(
    passphrase: string,
    options: {
      includeAudit?: boolean;
      includeFavicons?: boolean;
      probeHistoryMode?: MigrationProbeHistoryMode;
      maxRawRowsOverride?: number;
    },
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): ExportMigrationBackupResponse {
    return exportMigrationBundleImpl({
      appDb: this.appDb,
      keyRing: this.keyRing,
      config: this.config,
      audit: this.audit,
      passphrase,
      includeAudit: options.includeAudit ?? true,
      includeFavicons: options.includeFavicons ?? true,
      probeHistoryMode: options.probeHistoryMode ?? '24h',
      maxRawRowsOverride: options.maxRawRowsOverride,
      actor,
      requestId,
    });
  }

  previewMigrationBundle(bundleText: string, passphrase: string): MigrationPreviewDto {
    return previewMigrationBundleImpl(bundleText, passphrase);
  }

  importMigrationBundle(
    bundleText: string,
    passphrase: string,
    mode: ImportMigrationMode,
    actor: MigrationActor,
    requestId: string,
  ): ImportMigrationBackupResult {
    return importMigrationBundleImpl({
      appDb: this.appDb,
      keyRing: this.keyRing,
      config: this.config,
      audit: this.audit,
      bundleText,
      passphrase,
      mode,
      actor,
      requestId,
    });
  }

  markBackupTransferred(
    backupId: string,
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): void {
    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE backup_records SET transferred_at = ? WHERE id = ?')
        .run(now, backupId);
      this.audit.record({
        requestId,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        action: '确认备份异机转存',
        objectType: 'backup',
        objectId: backupId,
        objectLabel: backupId,
        result: 'success',
      });
    });
  }

  /**
   * Online consistent SQLite snapshot using node:sqlite backup() API,
   * encrypted immediately using age-encryption public recipient key.
   * Never leaves unencrypted backup files in /tmp or backupDir!
   */
  async createEncryptedBackup(
    recipientPublicKey: string,
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): Promise<{ manifest: BackupManifest; backupFilePath: string; manifestFilePath: string }> {
    const recipient = recipientPublicKey.trim();
    if (!recipient.startsWith('age1')) {
      throw badRequestError('备份接收公钥格式无效（需要 age1... 公钥）', 'INVALID_BACKUP_RECIPIENT');
    }

    fs.mkdirSync(this.config.backupDir, { recursive: true });
    const backupId = generateId('bkp');
    const now = Date.now();
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const fileName = `service-router-${stamp}-${backupId}.db.age`;
    const manifestName = `${fileName}.manifest.json`;
    const backupFilePath = path.join(this.config.backupDir, fileName);
    const manifestFilePath = path.join(this.config.backupDir, manifestName);

    // Take consistent online SQLite snapshot into a private 0700 temp dir inside dataDir (never /tmp plain export)
    const stagingDir = fs.mkdtempSync(path.join(this.config.dataDir, '.bkp-staging-'));
    const snapshotPath = path.join(stagingDir, 'snapshot.db');

    try {
      await sqliteBackup(this.appDb.db, snapshotPath, { rate: 100 });
      const rawBytes = fs.readFileSync(snapshotPath);
      const plaintextSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');

      const encrypter = new Encrypter();
      encrypter.addRecipient(recipient);
      const encryptedBytes = await encrypter.encrypt(new Uint8Array(rawBytes));
      const encryptedBuf = Buffer.from(encryptedBytes);
      const encryptedSha256 = crypto.createHash('sha256').update(encryptedBuf).digest('hex');

      fs.writeFileSync(backupFilePath, encryptedBuf, { mode: 0o600 });

      const meta = this.appDb.getInstallMeta()!;
      const usedKeyIds = new Set<string>([meta.masterKeyId]);
      const credKeys = this.appDb.db
        .prepare("SELECT DISTINCT master_key_id FROM credentials WHERE deleted_at IS NULL AND master_key_id != ''")
        .all() as Array<{ master_key_id: string }>;
      for (const k of credKeys) usedKeyIds.add(k.master_key_id);

      const manifest: BackupManifest = {
        backupId,
        installId: meta.installId,
        appVersion: this.config.appVersion,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        sqliteVersion: this.appDb.sqliteVersion,
        requiredMasterKeyIds: Array.from(usedKeyIds),
        createdAt: now,
        fileName,
        plaintextSha256,
        encryptedSha256,
        sizeBytes: encryptedBuf.length,
      };

      fs.writeFileSync(manifestFilePath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

      this.appDb.transaction(() => {
        this.appDb.db
          .prepare(
            `INSERT INTO backup_records (id, file_name, manifest_json, size_bytes, status, created_at)
             VALUES (?, ?, ?, ?, 'completed', ?)`,
          )
          .run(backupId, fileName, JSON.stringify(manifest), encryptedBuf.length, now);

        this.audit.record({
          requestId,
          actorUserId: actor.userId,
          actorDisplayName: actor.displayName,
          action: '创建加密备份',
          objectType: 'backup',
          objectId: backupId,
          objectLabel: fileName,
          result: 'success',
        });
      });

      return { manifest, backupFilePath, manifestFilePath };
    } finally {
      // Securely clean up staging snapshot
      try {
        if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath);
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  /**
   * Restores an age-encrypted backup into a NEW target directory, verifies checksums,
   * integrity_check, foreign_key_check, and master key canary, and FORCES RECOVERY MODE
   * (clears all sessions, activation/recovery codes, freezes non-admin logins & suspends grants).
   */
  static async restoreEncryptedBackup(options: {
    backupFilePath: string;
    manifestFilePath: string;
    agePrivateIdentity: string;
    targetDataDir: string;
    keyRing: MasterKeyRing;
  }): Promise<{
    restoredDbPath: string;
    installId: string;
    revokedSessions: number;
    suspendedGrants: number;
  }> {
    if (!fs.existsSync(options.backupFilePath) || !fs.existsSync(options.manifestFilePath)) {
      throw new Error('备份文件或清单文件不存在');
    }

    const manifest = JSON.parse(fs.readFileSync(options.manifestFilePath, 'utf8')) as BackupManifest;
    const encryptedBuf = fs.readFileSync(options.backupFilePath);
    const actualEncHash = crypto.createHash('sha256').update(encryptedBuf).digest('hex');
    if (actualEncHash !== manifest.encryptedSha256) {
      throw new Error('备份密文校验和（SHA-256）不匹配，已拒绝恢复');
    }

    for (const reqKeyId of manifest.requiredMasterKeyIds) {
      if (!options.keyRing.hasKey(reqKeyId)) {
        throw new Error(`缺少恢复所需的主密钥编号：${reqKeyId}`);
      }
    }

    const targetDbPath = path.join(options.targetDataDir, 'service-router.db');
    if (fs.existsSync(targetDbPath)) {
      throw new Error(`目标恢复目录已存在数据库文件，必须恢复到全新空目录：${targetDbPath}`);
    }
    fs.mkdirSync(options.targetDataDir, { recursive: true });

    const decrypter = new Decrypter();
    decrypter.addIdentity(options.agePrivateIdentity.trim());
    const decryptedBytes = await decrypter.decrypt(new Uint8Array(encryptedBuf), 'uint8array');
    const decryptedBuf = Buffer.from(decryptedBytes);

    const actualPlainHash = crypto.createHash('sha256').update(decryptedBuf).digest('hex');
    if (actualPlainHash !== manifest.plaintextSha256) {
      throw new Error('解密后数据库校验和不匹配，恢复中止');
    }

    fs.writeFileSync(targetDbPath, decryptedBuf, { mode: 0o600 });

    const restoredDb = AppDatabase.openAndVerify(targetDbPath, options.keyRing, false);
    try {
      const checks = restoredDb.runIntegrityChecks();
      if (!checks.integrityOk || !checks.foreignKeysOk) {
        throw new Error(`数据库完整性检查失败：${checks.details.join('; ')}`);
      }
      const meta = restoredDb.getInstallMeta()!;
      if (meta.installId !== manifest.installId) {
        throw new Error('恢复的数据库安装标识与清单不一致');
      }

      // 抽样校验所有未删除凭据的密文可解性（不输出明文）
      const creds = restoredDb.db
        .prepare(
          "SELECT id, team_id, current_version, payload_envelope_json FROM credentials WHERE deleted_at IS NULL AND payload_envelope_json != ''",
        )
        .all() as Array<{
        id: string;
        team_id: string;
        current_version: number;
        payload_envelope_json: string;
      }>;
      const { decryptEnvelope } = await import('../../crypto/envelope.js');
      for (const c of creds) {
        decryptEnvelope(
          options.keyRing,
          {
            formatVersion: 1,
            purpose: 'credential_payload',
            scopeId: c.team_id,
            objectId: c.id,
            recordVersion: c.current_version,
          },
          JSON.parse(c.payload_envelope_json) as EncryptedEnvelope,
        );
      }

      // FORCE RECOVERY MODE per docs/offline.md Section 3:
      // Clear old sessions, activation codes, recovery codes, suspend regular logins & all grants!
      const now = Date.now();
      let revokedSessions = 0;
      let suspendedGrants = 0;

      restoredDb.transaction(() => {
        restoredDb.setRecoveryMode(true);
        revokedSessions = Number(
          restoredDb.db.prepare('DELETE FROM sessions').run().changes,
        );
        restoredDb.db.prepare('DELETE FROM activation_codes').run();
        restoredDb.db.prepare('DELETE FROM recovery_codes').run();
        restoredDb.db
          .prepare('UPDATE mcp_connections SET revoked_at = ? WHERE revoked_at IS NULL')
          .run(now);
        suspendedGrants = Number(
          restoredDb.db
            .prepare(
              'UPDATE credential_grants SET revoked_at = ?, revoked_by_user_id = NULL WHERE revoked_at IS NULL',
            )
            .run(now).changes,
        );
        restoredDb.db
          .prepare("UPDATE users SET status = 'recovery_locked', updated_at = ? WHERE status = 'active'")
          .run(now);

        restoredDb.db
          .prepare(
            `INSERT INTO audit_events (
               id, request_id, team_id, actor_user_id, actor_display_name,
               action, object_type, object_id, object_label, result, reason_code, created_at
             ) VALUES (?, ?, NULL, NULL, '宿主机恢复工具', '进入恢复模式', 'system', ?, ?, 'success', 'RESTORE_FORCED_RECOVERY', ?)`,
          )
          .run(
            generateId('aud'),
            generateId('req'),
            manifest.backupId,
            `从备份 ${manifest.fileName} 恢复并锁定所有旧会话与旧授权`,
            now,
          );
      });

      return {
        restoredDbPath: targetDbPath,
        installId: meta.installId,
        revokedSessions,
        suspendedGrants,
      };
    } catch (err) {
      restoredDb.close();
      fs.rmSync(targetDbPath, { force: true });
      throw err;
    } finally {
      restoredDb.close();
    }
  }

  /**
   * Resumable master key rotation (docs/offline.md Section 4):
   * Re-wraps every credential payload DEK and every user TOTP seed DEK atomically per record.
   * Safe to interrupt and re-run; updates install_meta canary once all records are migrated.
   */
  static rotateMasterKey(
    appDb: AppDatabase,
    keyRing: MasterKeyRing,
    options: { failAfterCount?: number } = {},
  ): {
    targetMasterKeyId: string;
    credentialsRewrapped: number;
    totpSeedsRewrapped: number;
    webhookSecretsRewrapped: number;
    completed: boolean;
  } {
    const targetKeyId = keyRing.activeKeyId;
    const meta = appDb.getInstallMeta();
    if (!meta) throw new Error('缺少安装元数据');

    let credentialsRewrapped = 0;
    let totpSeedsRewrapped = 0;
    let webhookSecretsRewrapped = 0;
    let processed = 0;

    // 1. 仅对未删除且包含密文的凭据执行 DEK 换代
    const creds = appDb.db
      .prepare(
        "SELECT id, team_id, current_version, payload_envelope_json FROM credentials WHERE deleted_at IS NULL AND payload_envelope_json != '' AND master_key_id != ? ORDER BY id ASC",
      )
      .all(targetKeyId) as Array<{
      id: string;
      team_id: string;
      current_version: number;
      payload_envelope_json: string;
    }>;

    for (const c of creds) {
      if (options.failAfterCount !== undefined && processed >= options.failAfterCount) {
        throw new Error(`SIMULATED_INTERRUPTION_AFTER_${processed}`);
      }
      const env = JSON.parse(c.payload_envelope_json) as EncryptedEnvelope;
      const rewrapped = rewrapEnvelope(
        keyRing,
        {
          formatVersion: 1,
          purpose: 'credential_payload',
          scopeId: c.team_id,
          objectId: c.id,
          recordVersion: c.current_version,
        },
        env,
      );
      appDb.transaction(() => {
        appDb.db
          .prepare('UPDATE credentials SET payload_envelope_json = ?, master_key_id = ? WHERE id = ?')
          .run(JSON.stringify(rewrapped), targetKeyId, c.id);
      });
      credentialsRewrapped++;
      processed++;
    }

    // 2. Re-wrap TOTP seeds
    const users = appDb.db
      .prepare(
        'SELECT id, totp_seed_envelope, totp_seed_version, totp_pending_envelope, totp_pending_version FROM users WHERE totp_seed_envelope IS NOT NULL OR totp_pending_envelope IS NOT NULL ORDER BY id ASC',
      )
      .all() as Array<{
      id: string;
      totp_seed_envelope: string | null;
      totp_seed_version: number;
      totp_pending_envelope: string | null;
      totp_pending_version: number;
    }>;

    for (const u of users) {
      let changed = false;
      let nextSeedJson = u.totp_seed_envelope;
      let nextPendingJson = u.totp_pending_envelope;

      if (u.totp_seed_envelope) {
        const env = JSON.parse(u.totp_seed_envelope) as EncryptedEnvelope;
        if (env.mk !== targetKeyId) {
          if (options.failAfterCount !== undefined && processed >= options.failAfterCount) {
            throw new Error(`SIMULATED_INTERRUPTION_AFTER_${processed}`);
          }
          const rewrapped = rewrapEnvelope(
            keyRing,
            {
              formatVersion: 1,
              purpose: 'totp_seed',
              scopeId: u.id,
              objectId: 'totp_seed',
              recordVersion: u.totp_seed_version,
            },
            env,
          );
          nextSeedJson = JSON.stringify(rewrapped);
          changed = true;
          totpSeedsRewrapped++;
          processed++;
        }
      }

      if (u.totp_pending_envelope) {
        const env = JSON.parse(u.totp_pending_envelope) as EncryptedEnvelope;
        if (env.mk !== targetKeyId) {
          const rewrapped = rewrapEnvelope(
            keyRing,
            {
              formatVersion: 1,
              purpose: 'totp_seed',
              scopeId: u.id,
              objectId: 'totp_pending',
              recordVersion: u.totp_pending_version,
            },
            env,
          );
          nextPendingJson = JSON.stringify(rewrapped);
          changed = true;
        }
      }

      if (changed) {
        appDb.transaction(() => {
          appDb.db
            .prepare('UPDATE users SET totp_seed_envelope = ?, totp_pending_envelope = ? WHERE id = ?')
            .run(nextSeedJson, nextPendingJson, u.id);
        });
      }
    }

    // 2.5. Re-wrap encrypted team Webhook secrets stored in platform_settings (fail-closed!)
    const monitorSettings = appDb.db
      .prepare("SELECT key, value_json FROM platform_settings WHERE key LIKE 'entry_monitor:%' ORDER BY key ASC")
      .all() as Array<{ key: string; value_json: string }>;
    const remainingWebhookCount = monitorSettings.reduce((cnt, row) => {
      let parsed: { webhookSecretEnvelope?: EncryptedEnvelope | null };
      try {
        parsed = JSON.parse(row.value_json) as { webhookSecretEnvelope?: EncryptedEnvelope | null };
      } catch {
        throw new Error(`MONITOR_SETTING_CORRUPT:${row.key}`);
      }
      return parsed?.webhookSecretEnvelope && parsed.webhookSecretEnvelope.mk !== targetKeyId
        ? cnt + 1
        : cnt;
    }, 0);

    for (const ms of monitorSettings) {
      const teamId = ms.key.slice('entry_monitor:'.length);
      const parsed = JSON.parse(ms.value_json) as { webhookSecretEnvelope?: EncryptedEnvelope | null };
      if (parsed?.webhookSecretEnvelope && parsed.webhookSecretEnvelope.mk !== targetKeyId) {
        if (options.failAfterCount !== undefined && processed >= options.failAfterCount) {
          throw new Error(`SIMULATED_INTERRUPTION_AFTER_${processed}`);
        }
        try {
          const rewrapped = rewrapEnvelope(
            keyRing,
            {
              formatVersion: 1,
              purpose: 'webhook_secret',
              scopeId: teamId,
              objectId: 'monitor_webhook',
              recordVersion: 1,
            },
            parsed.webhookSecretEnvelope,
          );
          parsed.webhookSecretEnvelope = rewrapped;
        } catch (err) {
          const pending = remainingWebhookCount - webhookSecretsRewrapped;
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Webhook 密钥换代失败（${ms.key}，尚有 ${pending} 条未完成，可保留旧主密钥后重试）：${detail}`,
          );
        }
        appDb.transaction(() => {
          appDb.db
            .prepare('UPDATE platform_settings SET value_json = ? WHERE key = ?')
            .run(JSON.stringify(parsed), ms.key);
        });
        webhookSecretsRewrapped++;
        processed++;
      }
    }

    // 3. Update install canary record atomically after all records succeed
    const newCanary = encryptEnvelope(
      keyRing,
      {
        formatVersion: 1,
        purpose: 'key_canary',
        scopeId: meta.installId,
        objectId: 'install_canary',
        recordVersion: 1,
      },
      `service-router-canary:${meta.installId}`,
    );

    const now = Date.now();
    appDb.transaction(() => {
      appDb.db
        .prepare(
          'UPDATE install_meta SET master_key_id = ?, canary_json = ?, updated_at = ? WHERE singleton_id = 1',
        )
        .run(targetKeyId, JSON.stringify(newCanary), now);

      appDb.db
        .prepare(
          `INSERT INTO audit_events (
             id, request_id, team_id, actor_user_id, actor_display_name,
             action, object_type, object_id, object_label, result, created_at
           ) VALUES (?, ?, NULL, NULL, '宿主机维护工具', '主密钥换代', 'system', ?, ?, 'success', ?)`,
        )
        .run(
          generateId('aud'),
          generateId('req'),
          targetKeyId,
          `换代至 ${targetKeyId} (凭据 ${credentialsRewrapped} 条, TOTP ${totpSeedsRewrapped} 条, Webhook 密钥 ${webhookSecretsRewrapped} 条)`,
          now,
        );
    });

    return {
      targetMasterKeyId: targetKeyId,
      credentialsRewrapped,
      totpSeedsRewrapped,
      webhookSecretsRewrapped,
      completed: true,
    };
  }
}

export function getHostSummary(): { hostname: string; platform: string; arch: string } {
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
  };
}
