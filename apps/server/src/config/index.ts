import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export interface TlsConfig {
  enabled: boolean;
  certPath: string;
  keyPath: string;
}

export interface ServerConfig {
  appVersion: string;
  systemName: string;
  systemSubtitle: string;
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  faviconDir: string;
  backupDir: string;
  secretsDir: string;
  masterKeyPath: string;
  transitionKeysPath: string;
  backupRecipientPath: string;
  webDistDir: string;
  tls: TlsConfig;
  allowedHostPatterns: string[];
  legacyHttpHosts: string[];
  allowHttpForAllowedHosts: boolean;
  blockSensitiveUrlParams: boolean;
  allowProbeExternalHosts: boolean;
  requireStepUpForReveal: boolean;
  requireTotpForSensitiveActions: boolean;
  sessionIdleMs: number;
  sessionMaxMs: number;
  stepUpWindowMs: number;
  revealAutoHideSeconds: number;
  cookieSecure: boolean;
  autoBackupIntervalHours: number;
  fastKdfForTests: boolean;
}

interface RawYamlConfig {
  systemName?: string;
  systemSubtitle?: string;
  host?: string;
  port?: number;
  dataDir?: string;
  backupDir?: string;
  secretsDir?: string;
  masterKeyPath?: string;
  transitionKeysPath?: string;
  backupRecipientPath?: string;
  webDistDir?: string;
  tls?: Partial<TlsConfig>;
  allowedHostPatterns?: string[];
  legacyHttpHosts?: string[];
  allowHttpForAllowedHosts?: boolean;
  blockSensitiveUrlParams?: boolean;
  allowProbeExternalHosts?: boolean;
  requireStepUpForReveal?: boolean;
  requireTotpForSensitiveActions?: boolean;
  sessionIdleMinutes?: number;
  sessionMaxHours?: number;
  stepUpWindowMinutes?: number;
  revealAutoHideSeconds?: number;
  cookieSecure?: boolean;
  autoBackupIntervalHours?: number;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const configPath = process.env.SR_CONFIG_PATH ?? '/app/config/config.yaml';
  let fileCfg: RawYamlConfig = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = YAML.parse(raw);
    if (parsed && typeof parsed === 'object') {
      fileCfg = parsed as RawYamlConfig;
    }
  }

  const dataDir = path.resolve(
    overrides.dataDir ?? process.env.SR_DATA_DIR ?? fileCfg.dataDir ?? './.data',
  );
  const backupDir = path.resolve(
    overrides.backupDir ?? process.env.SR_BACKUP_DIR ?? fileCfg.backupDir ?? './.backup',
  );
  const secretsDir = path.resolve(
    overrides.secretsDir ?? process.env.SR_SECRETS_DIR ?? fileCfg.secretsDir ?? './.secrets',
  );

  const tlsEnabled =
    overrides.tls?.enabled ??
    (process.env.SR_TLS_ENABLED !== undefined
      ? process.env.SR_TLS_ENABLED === 'true'
      : (fileCfg.tls?.enabled ?? false));

  const defaultPort = tlsEnabled ? 8443 : 18443;
  const port =
    overrides.port ??
    (process.env.SR_PORT ? Number(process.env.SR_PORT) : (fileCfg.port ?? defaultPort));

  const envAllowedHosts = process.env.SR_ALLOWED_HOSTS
    ? process.env.SR_ALLOWED_HOSTS.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const envLegacyHttpHosts = process.env.SR_LEGACY_HTTP_HOSTS
    ? process.env.SR_LEGACY_HTTP_HOSTS.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const allowHttpForAllowedHosts =
    overrides.allowHttpForAllowedHosts ??
    (process.env.SR_ALLOW_HTTP_FOR_ALLOWED_HOSTS !== undefined
      ? process.env.SR_ALLOW_HTTP_FOR_ALLOWED_HOSTS === 'true'
      : (fileCfg.allowHttpForAllowedHosts ?? false));

  const blockSensitiveUrlParams =
    overrides.blockSensitiveUrlParams ??
    (process.env.SR_BLOCK_SENSITIVE_URL_PARAMS !== undefined
      ? process.env.SR_BLOCK_SENSITIVE_URL_PARAMS === 'true'
      : (fileCfg.blockSensitiveUrlParams ?? false));

  const allowProbeExternalHosts =
    overrides.allowProbeExternalHosts ??
    (process.env.SR_ALLOW_PROBE_EXTERNAL_HOSTS !== undefined
      ? process.env.SR_ALLOW_PROBE_EXTERNAL_HOSTS === 'true'
      : (fileCfg.allowProbeExternalHosts ?? true));

  const requireStepUpForReveal =
    overrides.requireStepUpForReveal ??
    (process.env.SR_REQUIRE_STEP_UP_FOR_REVEAL !== undefined
      ? process.env.SR_REQUIRE_STEP_UP_FOR_REVEAL === 'true'
      : (fileCfg.requireStepUpForReveal ?? true));

  const requireTotpForSensitiveActions =
    overrides.requireTotpForSensitiveActions ??
    (process.env.SR_REQUIRE_TOTP_FOR_SENSITIVE_ACTIONS !== undefined
      ? process.env.SR_REQUIRE_TOTP_FOR_SENSITIVE_ACTIONS === 'true'
      : (fileCfg.requireTotpForSensitiveActions ?? true));

  const defaultPrivateHosts = [
    'localhost',
    '127.0.0.1',
    '::1',
    '*.localhost',
    '*.local',
    '*.internal',
    '*.lan',
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
  ];

  return {
    appVersion: overrides.appVersion ?? '0.1.7',
    systemName: (
      overrides.systemName ??
      process.env.SR_SYSTEM_NAME ??
      fileCfg.systemName ??
      'PharosDeck'
    ).trim() || 'PharosDeck',
    systemSubtitle: (
      overrides.systemSubtitle ??
      process.env.SR_SYSTEM_SUBTITLE ??
      fileCfg.systemSubtitle ??
      '灯塔 · 团队内网服务中心'
    ).trim(),
    host: overrides.host ?? process.env.SR_HOST ?? fileCfg.host ?? '127.0.0.1',
    port,
    dataDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, 'service-router.db'),
    faviconDir: overrides.faviconDir ?? path.join(dataDir, 'favicons'),
    backupDir,
    secretsDir,
    masterKeyPath: path.resolve(
      overrides.masterKeyPath ??
        process.env.SR_MASTER_KEY_PATH ??
        fileCfg.masterKeyPath ??
        path.join(secretsDir, 'master-key'),
    ),
    transitionKeysPath: path.resolve(
      overrides.transitionKeysPath ??
        process.env.SR_TRANSITION_KEYS_PATH ??
        fileCfg.transitionKeysPath ??
        path.join(secretsDir, 'transition-keys'),
    ),
    backupRecipientPath: path.resolve(
      overrides.backupRecipientPath ??
        process.env.SR_BACKUP_RECIPIENT_PATH ??
        fileCfg.backupRecipientPath ??
        path.join(secretsDir, 'backup-recipient.pub'),
    ),
    webDistDir: path.resolve(
      overrides.webDistDir ??
        process.env.SR_WEB_DIST_DIR ??
        fileCfg.webDistDir ??
        path.resolve(process.cwd(), 'apps/web/dist'),
    ),
    tls: {
      enabled: tlsEnabled,
      certPath: path.resolve(
        overrides.tls?.certPath ??
          process.env.SR_TLS_CERT_PATH ??
          fileCfg.tls?.certPath ??
          path.join(secretsDir, 'tls.crt'),
      ),
      keyPath: path.resolve(
        overrides.tls?.keyPath ??
          process.env.SR_TLS_KEY_PATH ??
          fileCfg.tls?.keyPath ??
          path.join(secretsDir, 'tls.key'),
      ),
    },
    allowedHostPatterns: overrides.allowedHostPatterns ??
      envAllowedHosts ??
      fileCfg.allowedHostPatterns ?? [
        '*.intra.example',
        '*.example',
        ...defaultPrivateHosts,
      ],
    legacyHttpHosts:
      overrides.legacyHttpHosts ??
      envLegacyHttpHosts ??
      fileCfg.legacyHttpHosts ??
      defaultPrivateHosts,
    allowHttpForAllowedHosts,
    blockSensitiveUrlParams,
    allowProbeExternalHosts,
    requireStepUpForReveal,
    requireTotpForSensitiveActions,
    sessionIdleMs:
      overrides.sessionIdleMs ??
      (process.env.SR_SESSION_IDLE_MINUTES !== undefined
        ? Math.max(0, Number(process.env.SR_SESSION_IDLE_MINUTES))
        : (fileCfg.sessionIdleMinutes ?? 480)) *
        60 *
        1000,
    sessionMaxMs:
      overrides.sessionMaxMs ??
      (process.env.SR_SESSION_MAX_HOURS !== undefined
        ? Math.max(1, Number(process.env.SR_SESSION_MAX_HOURS))
        : (fileCfg.sessionMaxHours ?? 168)) *
        60 *
        60 *
        1000,
    stepUpWindowMs:
      overrides.stepUpWindowMs ??
      (process.env.SR_STEP_UP_WINDOW_MINUTES !== undefined
        ? Math.max(1, Number(process.env.SR_STEP_UP_WINDOW_MINUTES))
        : (fileCfg.stepUpWindowMinutes ?? 15)) *
        60 *
        1000,
    revealAutoHideSeconds:
      overrides.revealAutoHideSeconds ?? fileCfg.revealAutoHideSeconds ?? 15,
    cookieSecure:
      overrides.cookieSecure ??
      (process.env.SR_COOKIE_SECURE !== undefined
        ? process.env.SR_COOKIE_SECURE === 'true'
        : (fileCfg.cookieSecure ?? tlsEnabled)),
    autoBackupIntervalHours:
      overrides.autoBackupIntervalHours ?? fileCfg.autoBackupIntervalHours ?? 0,
    fastKdfForTests:
      overrides.fastKdfForTests ?? process.env.SR_TEST_FAST_KDF === '1',
  };
}
