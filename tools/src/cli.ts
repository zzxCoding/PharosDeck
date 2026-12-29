import fs from 'node:fs';
import path from 'node:path';
import {
  AppDatabase,
  AuditService,
  generateBackupKeyPair,
  generateId,
  generateMasterKeyMaterial,
  generateToken,
  IdentityService,
  loadConfig,
  loadMasterKeyRingFromFiles,
  MasterKeyRing,
  OpsService,
  parseKeyLine,
  sha256Hex,
  writeMasterKeyFile,
} from '@service-router/server';

function parseArgs(argv: string[]): { cmd: string; flags: Map<string, string | boolean> } {
  const cmd = argv[0] ?? 'help';
  const flags = new Map<string, string | boolean>();
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, true);
      }
    }
  }
  return { cmd, flags };
}

function getFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

async function cmdInit(flags: Map<string, string | boolean>): Promise<void> {
  const config = loadConfig();
  const adminUsername = getFlag(flags, 'admin-username') ?? 'admin';
  const adminName = getFlag(flags, 'admin-name') ?? '平台管理员';
  const genBackupKey = Boolean(flags.get('generate-backup-key'));

  if (fs.existsSync(config.dbPath)) {
    throw new Error(`目标数据目录已初始化（存在 ${config.dbPath}），拒绝重复初始化。`);
  }

  if (genBackupKey && fs.existsSync(config.backupRecipientPath)) {
    throw new Error('备份接收公钥已存在，拒绝覆盖。使用已有公钥请去掉 --generate-backup-key。');
  }

  let keyRing: MasterKeyRing;
  if (fs.existsSync(config.masterKeyPath)) {
    keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath);
  } else {
    const mat = generateMasterKeyMaterial();
    writeMasterKeyFile(config.masterKeyPath, mat.rawText);
    keyRing = new MasterKeyRing({ id: mat.id, key: mat.key });
    process.stdout.write(`已生成主密钥文件：${config.masterKeyPath} (编号: ${mat.id})\n`);
    process.stdout.write(`重要：请立即将主密钥单独离线备份保管，不要放入数据库备份目录。\n`);
  }

  const { appDb, installId } = AppDatabase.initializeNew(config.dbPath, keyRing);
  try {
    const audit = new AuditService(appDb);
    const identity = new IdentityService(appDb, keyRing, config, audit);
    const created = identity.createPlatformUser(
      {
        username: adminUsername,
        displayName: adminName,
        jobTitle: '平台管理员',
        isPlatformAdmin: true,
      },
      { userId: null, displayName: '本机初始化工具' },
      generateId('req'),
    );

    process.stdout.write(`\n初始化成功！\n`);
    process.stdout.write(`  安装标识 (install_id): ${installId}\n`);
    process.stdout.write(`  SQLite 版本: ${appDb.sqliteVersion}\n`);
    process.stdout.write(`  初始管理员用户名: ${created.user.username}\n`);
    process.stdout.write(`  一次性激活码 (24小时有效，仅本次显示): ${created.activationCode}\n`);

    if (genBackupKey) {
      const pair = await generateBackupKeyPair();
      fs.mkdirSync(path.dirname(config.backupRecipientPath), { recursive: true });
      fs.writeFileSync(config.backupRecipientPath, `${pair.recipient}\n`, { mode: 0o644, flag: 'wx' });
      process.stdout.write(`\n已写入备份接收公钥：${config.backupRecipientPath}\n`);
      process.stdout.write(`备份解密私钥（请立即离线安全保存，切勿留在运行机）：\n${pair.identity}\n`);
    }
  } finally {
    appDb.close();
  }
}

async function cmdCheck(): Promise<void> {
  const config = loadConfig();
  const keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath, config.transitionKeysPath);
  const appDb = AppDatabase.openAndVerify(config.dbPath, keyRing, false);
  try {
    const checks = appDb.runIntegrityChecks();
    const writable = appDb.checkWritable();
    const meta = appDb.getInstallMeta()!;
    const sizes = appDb.getSizeStats();
    const ok = checks.integrityOk && checks.foreignKeysOk && writable;

    process.stdout.write(
      JSON.stringify(
        {
          ok,
          appVersion: config.appVersion,
          nodeVersion: process.version,
          sqliteVersion: appDb.sqliteVersion,
          installId: meta.installId,
          masterKeyId: meta.masterKeyId,
          recoveryMode: meta.recoveryMode,
          writable,
          integrityOk: checks.integrityOk,
          foreignKeysOk: checks.foreignKeysOk,
          dbSizeBytes: sizes.dbSizeBytes,
          walSizeBytes: sizes.walSizeBytes,
          details: checks.details,
        },
        null,
        2,
      ) + '\n',
    );
    if (!ok) process.exitCode = 1;
  } finally {
    appDb.close();
  }
}

async function cmdBackup(flags: Map<string, string | boolean>): Promise<void> {
  const config = loadConfig();
  const recipientArg = getFlag(flags, 'recipient');
  const recipientPath = getFlag(flags, 'recipient-file') ?? config.backupRecipientPath;
  const recipient =
    recipientArg ??
    (fs.existsSync(recipientPath) ? fs.readFileSync(recipientPath, 'utf8').trim() : '');
  if (!recipient) {
    throw new Error('缺少备份接收公钥，请通过 --recipient 或配置 backup-recipient.pub 提供。');
  }

  const keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath, config.transitionKeysPath);
  const appDb = AppDatabase.openAndVerify(config.dbPath, keyRing, false);
  try {
    const audit = new AuditService(appDb);
    const ops = new OpsService(appDb, keyRing, config, audit);
    const res = await ops.createEncryptedBackup(
      recipient,
      { userId: null, displayName: '本机备份命令' },
      generateId('req'),
    );
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          backupFilePath: res.backupFilePath,
          manifestFilePath: res.manifestFilePath,
          manifest: res.manifest,
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    appDb.close();
  }
}

async function cmdRestore(flags: Map<string, string | boolean>): Promise<void> {
  const config = loadConfig();
  const backupFilePath = getFlag(flags, 'backup-file');
  const manifestFilePath = getFlag(flags, 'manifest-file') ?? (backupFilePath ? `${backupFilePath}.manifest.json` : undefined);
  const identityFile = getFlag(flags, 'age-identity-file');
  const targetDataDir = getFlag(flags, 'target-data-dir');

  if (!backupFilePath || !manifestFilePath || !identityFile || !targetDataDir) {
    throw new Error(
      '用法: restore --backup-file <path> --age-identity-file <path> --target-data-dir <new-dir> [--manifest-file <path>]',
    );
  }

  const agePrivateIdentity = fs.readFileSync(identityFile, 'utf8').trim();
  const keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath, config.transitionKeysPath);
  const res = await OpsService.restoreEncryptedBackup({
    backupFilePath,
    manifestFilePath,
    agePrivateIdentity,
    targetDataDir: path.resolve(targetDataDir),
    keyRing,
  });

  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        ...res,
        recoveryMode: true,
        nextStep:
          '已强制进入恢复模式并清空全部旧会话与旧授权。请运行 recovery-unlock 解锁已核验的平台管理员后再启动维护核验。',
      },
      null,
      2,
    ) + '\n',
  );
}

async function cmdRecoveryUnlock(flags: Map<string, string | boolean>): Promise<void> {
  const config = loadConfig();
  const unlockAdmin = getFlag(flags, 'unlock-admin');
  const assignTeamSlug = getFlag(flags, 'assign-manager-team');
  const assignUsername = getFlag(flags, 'assign-manager-user');

  if (!unlockAdmin && !(assignTeamSlug && assignUsername)) {
    throw new Error(
      '用法:\n  recovery-unlock --unlock-admin <username>\n  recovery-unlock --assign-manager-team <team-slug> --assign-manager-user <username>',
    );
  }

  const keyRing = loadMasterKeyRingFromFiles(config.masterKeyPath, config.transitionKeysPath);
  const appDb = AppDatabase.openAndVerify(config.dbPath, keyRing, false);
  try {
    const now = Date.now();
    if (unlockAdmin) {
      const user = appDb.db
        .prepare('SELECT id, username, display_name, is_platform_admin FROM users WHERE username = ?')
        .get(unlockAdmin) as
        | { id: string; username: string; display_name: string; is_platform_admin: number }
        | undefined;
      if (!user || user.is_platform_admin !== 1) {
        throw new Error(`未找到平台管理员账号：${unlockAdmin}`);
      }
      const code = generateToken(18);
      const expiresAt = now + 2 * 3600 * 1000;
      appDb.transaction(() => {
        appDb.db
          .prepare(
            "UPDATE users SET status = 'pending_activation', password_hash = NULL, totp_enabled = 0, totp_seed_envelope = NULL, updated_at = ? WHERE id = ?",
          )
          .run(now, user.id);
        appDb.db
          .prepare(
            "INSERT INTO activation_codes (id, user_id, code_hash, purpose, expires_at, created_at) VALUES (?, ?, ?, 'reset', ?, ?)",
          )
          .run(generateId('act'), user.id, sha256Hex(code), expiresAt, now);
        appDb.db
          .prepare(
            `INSERT INTO audit_events (
               id, request_id, team_id, actor_user_id, actor_display_name,
               action, object_type, object_id, object_label, result, created_at
             ) VALUES (?, ?, NULL, NULL, '宿主机恢复工具', '恢复解锁平台管理员', 'user', ?, ?, 'success', ?)`,
          )
          .run(generateId('aud'), generateId('req'), user.id, user.username, now);
      });
      process.stdout.write(`已为平台管理员 ${user.username} 生成一次性恢复激活码（2小时有效）：\n${code}\n`);
    }

    if (assignTeamSlug && assignUsername) {
      const team = appDb.db
        .prepare('SELECT id, name FROM teams WHERE slug = ?')
        .get(assignTeamSlug) as { id: string; name: string } | undefined;
      if (!team) throw new Error(`团队不存在：${assignTeamSlug}`);
      const user = appDb.db
        .prepare("SELECT id, display_name FROM users WHERE username = ? AND status = 'active'")
        .get(assignUsername) as { id: string; display_name: string } | undefined;
      if (!user) throw new Error(`有效账号不存在：${assignUsername}`);

      appDb.transaction(() => {
        let mem = appDb.db
          .prepare("SELECT id FROM team_memberships WHERE team_id = ? AND user_id = ? AND status = 'active'")
          .get(team.id, user.id) as { id: string } | undefined;
        if (!mem) {
          const mid = generateId('mem');
          appDb.db
            .prepare("INSERT INTO team_memberships (id, team_id, user_id, status, joined_at) VALUES (?, ?, ?, 'active', ?)")
            .run(mid, team.id, user.id, now);
          mem = { id: mid };
        }
        appDb.db
          .prepare("INSERT OR IGNORE INTO team_member_roles (membership_id, role) VALUES (?, 'member')")
          .run(mem.id);
        appDb.db
          .prepare("INSERT OR IGNORE INTO team_member_roles (membership_id, role) VALUES (?, 'grant_manager')")
          .run(mem.id);

        appDb.db
          .prepare(
            `INSERT INTO audit_events (
               id, request_id, team_id, actor_user_id, actor_display_name,
               action, object_type, object_id, object_label, result, created_at
             ) VALUES (?, ?, ?, NULL, '宿主机恢复工具', '恢复指定授权负责人', 'membership', ?, ?, 'success', ?)`,
          )
          .run(generateId('aud'), generateId('req'), team.id, mem.id, `${team.name} -> ${user.display_name}`, now);
      });
      process.stdout.write(`已通过宿主机恢复流程指定 ${user.display_name} 为团队「${team.name}」的授权负责人。\n`);
    }
  } finally {
    appDb.close();
  }
}

async function cmdRotateMasterKey(flags: Map<string, string | boolean>): Promise<void> {
  const config = loadConfig();
  const newKeyPath = getFlag(flags, 'new-key-file');
  if (!newKeyPath) {
    throw new Error('用法: rotate-master-key --new-key-file <path-to-new-master-key>');
  }

  const oldRing = loadMasterKeyRingFromFiles(config.masterKeyPath, config.transitionKeysPath);
  const oldActive = oldRing.getActiveKey();

  let newKeyEntry;
  if (fs.existsSync(newKeyPath)) {
    const firstLine = fs
      .readFileSync(newKeyPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    if (!firstLine) throw new Error('新主密钥文件为空');
    newKeyEntry = parseKeyLine(firstLine);
  } else {
    const generated = generateMasterKeyMaterial();
    writeMasterKeyFile(newKeyPath, generated.rawText);
    newKeyEntry = { id: generated.id, key: generated.key };
    process.stdout.write(`已生成新主密钥文件：${newKeyPath} (编号: ${generated.id})\n`);
  }

  const transitionRing = new MasterKeyRing(newKeyEntry, [oldActive]);
  const appDb = AppDatabase.openAndVerify(config.dbPath, transitionRing, false);
  try {
    const res = OpsService.rotateMasterKey(appDb, transitionRing);
    process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
    process.stdout.write(
      `请将运行配置中的主密钥切换为 ${newKeyPath} 后重启服务，并单独封存旧主密钥以供旧备份恢复。\n`,
    );
  } finally {
    appDb.close();
  }
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  switch (cmd) {
    case 'init':
      await cmdInit(flags);
      break;
    case 'check':
      await cmdCheck();
      break;
    case 'backup':
      await cmdBackup(flags);
      break;
    case 'restore':
      await cmdRestore(flags);
      break;
    case 'recovery-unlock':
      await cmdRecoveryUnlock(flags);
      break;
    case 'rotate-master-key':
      await cmdRotateMasterKey(flags);
      break;
    case 'seed-demo':
      if (process.env.NODE_ENV === 'production') throw new Error('部署环境禁止写入演示数据。');
      await (await import('./seed-demo.js')).cmdSeedDemo(flags);
      break;
    default:
      process.stdout.write(
        `PharosDeck（灯塔）运维工具 CLI\n\n` +
          `命令:\n` +
          `  init [--admin-username admin] [--admin-name 平台管理员] [--generate-backup-key]\n` +
          `  check\n` +
          `  backup [--recipient age1... | --recipient-file path]\n` +
          `  restore --backup-file path --age-identity-file path --target-data-dir dir\n` +
          `  recovery-unlock --unlock-admin username | --assign-manager-team slug --assign-manager-user username\n` +
          `  rotate-master-key --new-key-file path\n` +
          (process.env.NODE_ENV === 'production' ? '' : `  seed-demo [--force] (仅用于非生产环境试用与验证)\n`),
      );
  }
}

main().catch((err) => {
  process.stderr.write(`[CLI_ERROR] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
