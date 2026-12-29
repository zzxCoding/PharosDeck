import fs from 'node:fs';
import { createApp } from './app.js';
import { loadConfig } from './config/index.js';
import { generateId, loadMasterKeyRingFromFiles } from './crypto/index.js';
import { AppDatabase } from './db/database.js';

async function main(): Promise<void> {
  const config = loadConfig();

  // Regular startup MUST verify existing master key & initialized DB (docs/offline.md Section 2)
  const keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath, config.transitionKeysPath);
  const appDb = AppDatabase.openAndVerify(config.dbPath, keyRing, false);

  const { app, services } = await createApp({
    config,
    appDb,
    keyRing,
    enableLogger: true,
  });

  // Optional background scheduled backup (reads only SQLite snapshot + recipient public key, never decrypts secrets)
  let backupTimer: NodeJS.Timeout | null = null;
  if (config.autoBackupIntervalHours > 0 && fs.existsSync(config.backupRecipientPath)) {
    const recipient = fs.readFileSync(config.backupRecipientPath, 'utf8').trim();
    backupTimer = setInterval(async () => {
      try {
        await services.ops.createEncryptedBackup(
          recipient,
          { userId: null, displayName: '定时备份任务' },
          generateId('req'),
        );
      } catch (err) {
        process.stderr.write(
          `[BACKUP_ALERT] scheduled backup failed: ${err instanceof Error ? err.message : 'unknown'}\n`,
        );
      }
    }, config.autoBackupIntervalHours * 3600 * 1000);
    backupTimer.unref();
  }

  const shutdown = async () => {
    if (backupTimer) clearInterval(backupTimer);
    await app.close();
    appDb.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ host: config.host, port: config.port });
  const scheme = config.tls.enabled ? 'https' : 'http';
  process.stdout.write(
    `PharosDeck (灯塔) v${config.appVersion} listening on ${scheme}://${config.host}:${config.port} (SQLite ${appDb.sqliteVersion}, recoveryMode=${appDb.isRecoveryMode()})\n`,
  );
}

main().catch((err) => {
  process.stderr.write(
    `[STARTUP_FAILED] ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
