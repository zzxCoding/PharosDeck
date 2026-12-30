import {
  DEFAULT_SERVICE_GROUPS,
  MIN_PASSWORD_LENGTH,
  newPasswordSchema,
  PasswordPolicySchema,
  type HandoverChecklistDto,
  type PasswordPolicy,
  type PlatformUserDto,
  type ServiceAccessMode,
  type SessionInfo,
  type TeamMemberDto,
  type TeamRole,
  type TeamSummary,
  type UpdateMemberServiceAccessRequest,
} from '@service-router/contracts';
import type { ServerConfig } from '../../config/index.js';
import {
  buildOtpAuthUrl,
  decryptEnvelope,
  encryptEnvelope,
  generateId,
  generateRecoveryCodes,
  generateToken,
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
  type EncryptedEnvelope,
  type MasterKeyRing,
} from '../../crypto/index.js';
import type { AppDatabase } from '../../db/database.js';
import {
  badRequestError,
  conflictError,
  forbiddenError,
  notFoundError,
  stepUpRequiredError,
  unauthorizedError,
} from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';

const AVATAR_COLORS = [
  '#187d70',
  '#7652c7',
  '#356db4',
  '#b4673a',
  '#416475',
  '#a05073',
  '#327864',
];

export interface UserRecord {
  id: string;
  username: string;
  display_name: string;
  job_title: string;
  avatar_color: string;
  password_hash: string | null;
  is_platform_admin: number;
  status: 'pending_activation' | 'active' | 'frozen' | 'recovery_locked';
  totp_enabled: number;
  totp_seed_envelope: string | null;
  totp_seed_version: number;
  totp_last_step: number | null;
  totp_pending_envelope: string | null;
  totp_pending_version: number;
  failed_login_count: number;
  locked_until: number | null;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

export interface SessionRecord {
  id: string;
  user_id: string;
  csrf_token: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  verified_until: number | null;
  revoked_at: number | null;
}

export interface AuthContext {
  user: UserRecord;
  session: SessionRecord;
  teams: TeamSummary[];
  totpRequired: boolean;
}

export class IdentityService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly keyRing: MasterKeyRing,
    private readonly config: ServerConfig,
    private readonly audit: AuditService,
  ) {}

  private pickColor(seed: string): string {
    let hash = 0;
    for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
  }

  private getUserById(userId: string): UserRecord | undefined {
    return this.appDb.db
      .prepare('SELECT * FROM users WHERE id = ? AND removed_at IS NULL')
      .get(userId) as UserRecord | undefined;
  }

  private getUserByUsername(username: string): UserRecord | undefined {
    return this.appDb.db
      .prepare('SELECT * FROM users WHERE username = ? AND removed_at IS NULL')
      .get(username.trim()) as UserRecord | undefined;
  }

  getUserTeams(userId: string): TeamSummary[] {
    const memberships = this.appDb.db
      .prepare(
        `SELECT m.id AS membership_id, t.id AS team_id, t.name, t.slug,
                t.mcp_enabled, t.require_totp_for_all
         FROM team_memberships m
         JOIN teams t ON t.id = m.team_id
         WHERE m.user_id = ? AND m.status = 'active'
         ORDER BY t.name ASC`,
      )
      .all(userId) as Array<{
      membership_id: string;
      team_id: string;
      name: string;
      slug: string;
      mcp_enabled: number;
      require_totp_for_all: number;
    }>;

    const roleStmt = this.appDb.db.prepare(
      'SELECT role FROM team_member_roles WHERE membership_id = ?',
    );

    return memberships.map((m) => {
      const roles = (roleStmt.all(m.membership_id) as { role: TeamRole }[]).map((r) => r.role);
      return {
        id: m.team_id,
        name: m.name,
        slug: m.slug,
        membershipId: m.membership_id,
        roles,
        mcpEnabled: m.mcp_enabled === 1,
        requireTotpForAll: m.require_totp_for_all === 1,
      };
    });
  }

  computeTotpRequired(user: UserRecord, teams: TeamSummary[]): boolean {
    if (!this.config.requireTotpForSensitiveActions) return false;
    if (user.is_platform_admin === 1) return true;
    for (const t of teams) {
      if (t.requireTotpForAll) return true;
      if (
        t.roles.includes('grant_manager') ||
        t.roles.includes('directory_maintainer') ||
        t.roles.includes('auditor')
      ) {
        return true;
      }
    }
    const now = Date.now();
    const hasGrant = this.appDb.db
      .prepare(
        `SELECT 1 FROM credential_grants g
         JOIN team_memberships m ON m.id = g.membership_id
         WHERE m.user_id = ? AND m.status = 'active'
           AND g.revoked_at IS NULL
           AND (g.expires_at IS NULL OR g.expires_at > ?)
         LIMIT 1`,
      )
      .get(user.id, now);
    return Boolean(hasGrant);
  }

  ensureTotpActivatedForSensitiveAction(ctx: AuthContext): void {
    if (ctx.totpRequired && ctx.user.totp_enabled !== 1) {
      throw forbiddenError(
        '管理角色与凭据操作权限要求先绑定离线动态口令（TOTP）后才能激活',
        'TOTP_ENROLLMENT_REQUIRED',
      );
    }
  }

  ensureRecentStepUp(ctx: AuthContext): void {
    this.ensureTotpActivatedForSensitiveAction(ctx);
    const now = Date.now();
    if (!ctx.session.verified_until || ctx.session.verified_until <= now) {
      throw stepUpRequiredError();
    }
  }

  getTeamMembership(ctx: AuthContext, teamId: string): TeamSummary {
    const team = ctx.teams.find((t) => t.id === teamId);
    if (!team) {
      throw notFoundError('团队不存在或无权访问');
    }
    return team;
  }

  requireTeamRole(ctx: AuthContext, teamId: string, allowedRoles: TeamRole[]): TeamSummary {
    const team = this.getTeamMembership(ctx, teamId);
    const hasRole = allowedRoles.some((r) => team.roles.includes(r));
    if (!hasRole) {
      throw forbiddenError('当前角色无权执行此操作');
    }
    if (
      allowedRoles.some((r) => r === 'grant_manager' || r === 'directory_maintainer' || r === 'auditor')
    ) {
      this.ensureTotpActivatedForSensitiveAction(ctx);
    }
    return team;
  }

  createPlatformUser(
    input: {
      username: string;
      displayName: string;
      jobTitle?: string;
      isPlatformAdmin?: boolean;
    },
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): { user: PlatformUserDto; activationCode: string; expiresAt: number } {
    const username = input.username.trim();
    if (this.getUserByUsername(username)) {
      throw conflictError('用户名已存在', 'USERNAME_EXISTS');
    }
    const now = Date.now();
    const userId = generateId('usr');
    const avatarColor = this.pickColor(username);
    const activationCode = generateToken(18);
    const codeHash = sha256Hex(activationCode);
    const expiresAt = now + 24 * 60 * 60 * 1000;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO users (
             id, username, display_name, job_title, avatar_color, password_hash,
             is_platform_admin, status, totp_enabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'pending_activation', 0, ?, ?)`,
        )
        .run(
          userId,
          username,
          input.displayName.trim(),
          (input.jobTitle ?? '研发成员').trim(),
          avatarColor,
          input.isPlatformAdmin ? 1 : 0,
          now,
          now,
        );

      this.appDb.db
        .prepare(
          `INSERT INTO activation_codes (id, user_id, code_hash, purpose, expires_at, created_at)
           VALUES (?, ?, ?, 'activate', ?, ?)`,
        )
        .run(generateId('act'), userId, codeHash, expiresAt, now);

      this.audit.record({
        requestId,
        teamId: null,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        action: '创建平台账号',
        objectType: 'user',
        objectId: userId,
        objectLabel: `${input.displayName.trim()} (${username})`,
        result: 'success',
      });
    });

    return {
      user: {
        id: userId,
        username,
        displayName: input.displayName.trim(),
        jobTitle: (input.jobTitle ?? '研发成员').trim(),
        avatarColor,
        isPlatformAdmin: Boolean(input.isPlatformAdmin),
        totpEnabled: false,
        status: 'pending_activation',
        teamCount: 0,
        createdAt: now,
        lastLoginAt: null,
      },
      activationCode,
      expiresAt,
    };
  }

  getPasswordPolicy(): PasswordPolicy {
    const saved = this.appDb.getPlatformSetting<PasswordPolicy>('password_policy');
    return saved ? PasswordPolicySchema.parse(saved) : { minLength: MIN_PASSWORD_LENGTH };
  }

  updatePasswordPolicy(ctx: AuthContext, policy: PasswordPolicy, requestId: string): PasswordPolicy {
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可修改密码策略');
    this.ensureRecentStepUp(ctx);
    const value = PasswordPolicySchema.parse(policy);
    this.appDb.transaction(() => {
      this.appDb.setPlatformSetting('password_policy', value, ctx.user.id);
      this.audit.record({
        requestId, actorUserId: ctx.user.id, actorDisplayName: ctx.user.display_name,
        action: '更新登录密码策略', objectType: 'system',
        objectLabel: `最短密码长度 ${value.minLength} 位`, result: 'success',
      });
    });
    return value;
  }

  private validateNewPassword(password: string): void {
    const parsed = newPasswordSchema(this.getPasswordPolicy().minLength).safeParse(password);
    if (!parsed.success) throw badRequestError(parsed.error.issues[0]!.message, 'PASSWORD_POLICY');
  }

  async activateAccount(
    input: { username: string; activationCode: string; password: string },
    requestId: string,
  ): Promise<{ userId: string }> {
    this.validateNewPassword(input.password);
    const user = this.getUserByUsername(input.username);
    if (!user || user.status !== 'pending_activation') {
      this.audit.recordBestEffort({
        requestId,
        actorDisplayName: input.username,
        action: '激活账号',
        objectType: 'user',
        objectLabel: input.username,
        result: 'denied',
        reasonCode: 'INVALID_ACTIVATION',
      });
      throw badRequestError('激活信息无效或已过期', 'INVALID_ACTIVATION');
    }

    const codeHash = sha256Hex(input.activationCode.trim());
    const now = Date.now();
    const act = this.appDb.db
      .prepare(
        `SELECT id FROM activation_codes
         WHERE user_id = ? AND code_hash = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .get(user.id, codeHash, now) as { id: string } | undefined;

    if (!act) {
      this.audit.recordBestEffort({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '激活账号',
        objectType: 'user',
        objectId: user.id,
        objectLabel: user.username,
        result: 'denied',
        reasonCode: 'INVALID_OR_EXPIRED_CODE',
      });
      throw badRequestError('激活码无效或已过期，请使用管理员最近一次发放的完整激活码，注意大小写。', 'INVALID_ACTIVATION');
    }

    const passwordHash = await hashPassword(input.password, this.config.fastKdfForTests);
    this.appDb.transaction(() => {
      // 密码哈希期间可能发生重发、冻结、移除或策略变更，提交前重新核验。
      this.validateNewPassword(input.password);
      const completedAt = Date.now();
      const updated = this.appDb.db
        .prepare('UPDATE activation_codes SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
        .run(completedAt, act.id, completedAt);
      if (updated.changes !== 1) {
        throw badRequestError('激活码已被使用', 'INVALID_ACTIVATION');
      }
      const activated = this.appDb.db
        .prepare(
          `UPDATE users SET password_hash = ?, status = 'active', failed_login_count = 0, locked_until = NULL, updated_at = ?
           WHERE id = ? AND status = 'pending_activation' AND removed_at IS NULL`,
        )
        .run(passwordHash, completedAt, user.id);
      if (activated.changes !== 1) throw badRequestError('账号已变更，请联系管理员', 'INVALID_ACTIVATION');

      this.audit.record({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '激活账号',
        objectType: 'user',
        objectId: user.id,
        objectLabel: user.username,
        result: 'success',
      });
    });

    return { userId: user.id };
  }

  private createSessionInTx(userId: string, verifiedUntil: number | null, userAgentHash: string): {
    rawToken: string;
    session: SessionRecord;
  } {
    const now = Date.now();
    const rawToken = generateToken(32);
    const sessionId = sha256Hex(rawToken);
    const csrfToken = generateToken(24);
    const expiresAt = now + this.config.sessionMaxMs;
    this.appDb.db
      .prepare(
        `INSERT INTO sessions (id, user_id, csrf_token, created_at, last_seen_at, expires_at, verified_until, user_agent_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, userId, csrfToken, now, now, expiresAt, verifiedUntil, userAgentHash);

    return {
      rawToken,
      session: {
        id: sessionId,
        user_id: userId,
        csrf_token: csrfToken,
        created_at: now,
        last_seen_at: now,
        expires_at: expiresAt,
        verified_until: verifiedUntil,
        revoked_at: null,
      },
    };
  }

  private decryptTotpSeed(user: UserRecord, pending = false): string {
    const raw = pending ? user.totp_pending_envelope : user.totp_seed_envelope;
    const version = pending ? user.totp_pending_version : user.totp_seed_version;
    if (!raw) {
      throw badRequestError('尚未配置动态口令', 'TOTP_NOT_CONFIGURED');
    }
    const envelope = JSON.parse(raw) as EncryptedEnvelope;
    return decryptEnvelope(
      this.keyRing,
      {
        formatVersion: 1,
        purpose: 'totp_seed',
        scopeId: user.id,
        objectId: pending ? 'totp_pending' : 'totp_seed',
        recordVersion: version,
      },
      envelope,
    );
  }

  async login(
    input: { username: string; password: string; totpCode?: string },
    userAgent: string,
    requestId: string,
  ): Promise<{ rawToken: string; sessionInfo: SessionInfo }> {
    const user = this.getUserByUsername(input.username);
    const now = Date.now();

    if (!user || !user.password_hash) {
      this.audit.recordBestEffort({
        requestId,
        actorDisplayName: input.username,
        action: '登录',
        objectType: 'session',
        objectLabel: input.username,
        result: 'denied',
        reasonCode: 'INVALID_CREDENTIALS',
      });
      throw unauthorizedError('用户名或密码错误', 'INVALID_CREDENTIALS');
    }

    if (this.appDb.isRecoveryMode() && user.is_platform_admin !== 1) {
      this.audit.recordBestEffort({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '登录',
        objectType: 'session',
        objectId: user.id,
        objectLabel: user.username,
        result: 'denied',
        reasonCode: 'RECOVERY_MODE_ACTIVE',
      });
      throw forbiddenError('系统处于恢复模式，仅限已核验的平台管理员登录执行恢复检查', 'RECOVERY_MODE_ACTIVE');
    }

    if (user.status !== 'active') {
      this.audit.recordBestEffort({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '登录',
        objectType: 'session',
        objectId: user.id,
        objectLabel: user.username,
        result: 'denied',
        reasonCode: `USER_STATUS_${user.status.toUpperCase()}`,
      });
      throw unauthorizedError('账号当前不可登录，请联系管理员', 'ACCOUNT_INACTIVE');
    }

    if (user.locked_until && user.locked_until > now) {
      throw unauthorizedError('登录失败次数过多，请稍后再试', 'ACCOUNT_TEMPORARILY_LOCKED');
    }

    const passwordValid = await verifyPassword(input.password, user.password_hash);
    if (!passwordValid) {
      const nextFails = user.failed_login_count + 1;
      const lockedUntil = nextFails >= 5 ? now + 5 * 60 * 1000 : null;
      this.appDb.transaction(() => {
        this.appDb.db
          .prepare('UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?')
          .run(nextFails, lockedUntil, now, user.id);
        this.audit.record({
          requestId,
          actorUserId: user.id,
          actorDisplayName: user.display_name,
          action: '登录',
          objectType: 'session',
          objectId: user.id,
          objectLabel: user.username,
          result: 'denied',
          reasonCode: 'INVALID_PASSWORD',
        });
      });
      throw unauthorizedError('用户名或密码错误', 'INVALID_CREDENTIALS');
    }

    let matchedTotpStep: number | undefined;
    if (user.totp_enabled === 1) {
      if (!input.totpCode) {
        throw unauthorizedError('请输入 6 位动态口令', 'TOTP_REQUIRED');
      }
      const seed = this.decryptTotpSeed(user, false);
      const totpRes = verifyTotpCode(seed, input.totpCode, user.totp_last_step, now, 1);
      if (!totpRes.valid) {
        const nextFails = user.failed_login_count + 1;
        const lockedUntil = nextFails >= 5 ? now + 5 * 60 * 1000 : null;
        this.appDb.transaction(() => {
          this.appDb.db
            .prepare('UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?')
            .run(nextFails, lockedUntil, now, user.id);
          this.audit.record({
            requestId,
            actorUserId: user.id,
            actorDisplayName: user.display_name,
            action: '登录',
            objectType: 'session',
            objectId: user.id,
            objectLabel: user.username,
            result: 'denied',
            reasonCode: totpRes.replayed ? 'TOTP_REPLAYED' : 'INVALID_TOTP',
          });
        });
        throw unauthorizedError(
          totpRes.replayed ? '该动态口令已使用，请等待下一个时间窗口' : '动态口令无效',
          totpRes.replayed ? 'TOTP_REPLAYED' : 'INVALID_TOTP',
        );
      }
      matchedTotpStep = totpRes.matchedStep;
    }

    const uaHash = sha256Hex(userAgent || '');
    const verifiedUntil =
      user.totp_enabled === 1 ? now + this.config.stepUpWindowMs : null;

    const { rawToken, session } = this.appDb.transaction(() => {
      const current = this.getUserById(user.id);
      if (current?.status !== 'active' || current.password_hash !== user.password_hash ||
          current.totp_seed_version !== user.totp_seed_version || current.totp_last_step !== user.totp_last_step) {
        throw unauthorizedError('账号状态已变更，请重新登录', 'INVALID_CREDENTIALS');
      }
      this.appDb.db
        .prepare(
          `UPDATE users
           SET failed_login_count = 0, locked_until = NULL, last_login_at = ?,
               totp_last_step = COALESCE(?, totp_last_step), updated_at = ?
           WHERE id = ?`,
        )
        .run(now, matchedTotpStep ?? null, now, user.id);

      const created = this.createSessionInTx(user.id, verifiedUntil, uaHash);

      this.audit.record({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '登录',
        objectType: 'session',
        objectId: created.session.id.slice(0, 12),
        objectLabel: user.username,
        result: 'success',
      });
      return created;
    });

    const refreshedUser = this.getUserById(user.id)!;
    const teams = this.getUserTeams(user.id);
    return {
      rawToken,
      sessionInfo: this.buildSessionInfo(refreshedUser, session, teams),
    };
  }

  authenticateSession(rawToken: string | undefined, trackActivity = true): AuthContext | null {
    if (!rawToken) return null;
    return this.loadSessionById(sha256Hex(rawToken), trackActivity);
  }

  private loadSessionById(sessionId: string, trackActivity: boolean): AuthContext | null {
    const now = Date.now();
    const session = this.appDb.db
      .prepare(
        `SELECT id, user_id, csrf_token, created_at, last_seen_at, expires_at, verified_until, revoked_at
         FROM sessions WHERE id = ?`,
      )
      .get(sessionId) as SessionRecord | undefined;

    if (!session || session.revoked_at !== null) return null;
    const idleExpired =
      this.config.sessionIdleMs > 0 &&
      session.last_seen_at + this.config.sessionIdleMs <= now;
    if (session.expires_at <= now || idleExpired) {
      try {
        this.appDb.db
          .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
          .run(now, session.id);
      } catch {
        // ignore if db temporarily read-only
      }
      return null;
    }

    const user = this.getUserById(session.user_id);
    if (!user || user.status !== 'active') return null;
    if (this.appDb.isRecoveryMode() && user.is_platform_admin !== 1) return null;

    // Update last_seen_at best-effort (do not break read-only fail-closed checks)
    if (trackActivity && now - session.last_seen_at > 15_000) {
      try {
        this.appDb.db
          .prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
          .run(now, session.id);
        session.last_seen_at = now;
      } catch {
        // ignore
      }
    }

    const teams = this.getUserTeams(user.id);
    const totpRequired = this.computeTotpRequired(user, teams);
    return { user, session, teams, totpRequired };
  }

  // 管理员调整最长会话时长后立即同步所有活跃会话的绝对到期时间，无需强迫重新登录
  applySessionPolicyToActiveSessions(newSessionMaxMs: number): void {
    this.appDb.db
      .prepare('UPDATE sessions SET expires_at = created_at + ? WHERE revoked_at IS NULL')
      .run(newSessionMaxMs);
  }

  // 等待密码散列期间账号可能已经被重置或移除，写入前必须在同一事务内重新检查会话。
  private recheckSessionInTx(ctx: AuthContext): AuthContext {
    const current = this.loadSessionById(ctx.session.id, false);
    if (!current || current.user.id !== ctx.user.id || current.user.password_hash !== ctx.user.password_hash) {
      throw unauthorizedError('会话已失效，请重新登录');
    }
    return current;
  }

  buildSessionInfo(user: UserRecord, session: SessionRecord, teams: TeamSummary[]): SessionInfo {
    const totpRequired = this.computeTotpRequired(user, teams);
    return {
      authenticated: true,
      recoveryMode: this.appDb.isRecoveryMode(),
      csrfToken: session.csrf_token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        jobTitle: user.job_title,
        avatarColor: user.avatar_color,
        isPlatformAdmin: user.is_platform_admin === 1,
        totpEnabled: user.totp_enabled === 1,
        totpRequired,
        status: user.status,
      },
      session: {
        verifiedUntil: session.verified_until,
        expiresAt: session.expires_at,
      },
      securityPolicy: {
        requireStepUpForReveal: this.config.requireStepUpForReveal,
        requireTotpForSensitiveActions: this.config.requireTotpForSensitiveActions,
      },
      teams,
    };
  }

  logout(ctx: AuthContext, requestId: string): void {
    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
        .run(now, ctx.session.id);
      this.audit.record({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '退出登录',
        objectType: 'session',
        objectId: ctx.session.id.slice(0, 12),
        objectLabel: ctx.user.username,
        result: 'success',
      });
    });
  }

  async stepUpVerify(
    ctx: AuthContext,
    input: { password: string; totpCode?: string },
    userAgent: string,
    requestId: string,
  ): Promise<{ rawToken: string; sessionInfo: SessionInfo }> {
    const now = Date.now();
    if (!ctx.user.password_hash) {
      throw unauthorizedError('账号状态异常');
    }
    const ok = await verifyPassword(input.password, ctx.user.password_hash);
    if (!ok) {
      this.audit.recordBestEffort({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '二次验证',
        objectType: 'session',
        objectId: ctx.session.id.slice(0, 12),
        objectLabel: ctx.user.username,
        result: 'denied',
        reasonCode: 'INVALID_PASSWORD',
      });
      throw unauthorizedError('当前密码不正确', 'INVALID_PASSWORD');
    }

    let matchedStep: number | undefined;
    if (this.config.requireTotpForSensitiveActions && ctx.user.totp_enabled === 1) {
      if (!input.totpCode) {
        throw badRequestError('请输入 6 位动态口令', 'TOTP_REQUIRED');
      }
      const seed = this.decryptTotpSeed(ctx.user, false);
      const res = verifyTotpCode(seed, input.totpCode, ctx.user.totp_last_step, now, 1);
      if (!res.valid) {
        this.audit.recordBestEffort({
          requestId,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '二次验证',
          objectType: 'session',
          objectId: ctx.session.id.slice(0, 12),
          objectLabel: ctx.user.username,
          result: 'denied',
          reasonCode: res.replayed ? 'TOTP_REPLAYED' : 'INVALID_TOTP',
        });
        throw unauthorizedError(
          res.replayed ? '该动态口令已使用，请等待下一周期' : '动态口令不正确',
          res.replayed ? 'TOTP_REPLAYED' : 'INVALID_TOTP',
        );
      }
      matchedStep = res.matchedStep;
    }

    const verifiedUntil = now + this.config.stepUpWindowMs;
    const uaHash = sha256Hex(userAgent || '');

    // Rotate session ID on step-up verification per docs/security.md Section 3
    const { rawToken, session } = this.appDb.transaction(() => {
      const current = this.recheckSessionInTx(ctx);
      if (matchedStep !== undefined && (current.user.totp_last_step ?? -1) >= matchedStep) {
        throw unauthorizedError('该动态口令已使用，请等待下一周期', 'TOTP_REPLAYED');
      }
      this.appDb.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
        .run(now, ctx.session.id);

      if (matchedStep !== undefined) {
        this.appDb.db
          .prepare('UPDATE users SET totp_last_step = ?, updated_at = ? WHERE id = ?')
          .run(matchedStep, now, ctx.user.id);
      }

      const created = this.createSessionInTx(ctx.user.id, verifiedUntil, uaHash);

      this.audit.record({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '二次验证',
        objectType: 'session',
        objectId: created.session.id.slice(0, 12),
        objectLabel: ctx.user.username,
        result: 'success',
      });
      return created;
    });

    const refreshedUser = this.getUserById(ctx.user.id)!;
    const teams = this.getUserTeams(ctx.user.id);
    return {
      rawToken,
      sessionInfo: this.buildSessionInfo(refreshedUser, session, teams),
    };
  }

  async changeOwnPassword(
    ctx: AuthContext,
    input: { currentPassword: string; newPassword: string; totpCode?: string },
    userAgent: string,
    requestId: string,
  ): Promise<{ rawToken: string; sessionInfo: SessionInfo }> {
    this.validateNewPassword(input.newPassword);
    if (!ctx.user.password_hash) {
      throw unauthorizedError('账号状态异常');
    }
    const currentOk = await verifyPassword(input.currentPassword, ctx.user.password_hash);
    if (!currentOk) {
      this.audit.recordBestEffort({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '修改个人密码',
        objectType: 'user',
        objectId: ctx.user.id,
        objectLabel: ctx.user.username,
        result: 'denied',
        reasonCode: 'INVALID_PASSWORD',
      });
      throw unauthorizedError('当前密码不正确', 'INVALID_PASSWORD');
    }
    if (input.newPassword === input.currentPassword) {
      throw badRequestError('新密码不能与当前密码相同', 'PASSWORD_UNCHANGED');
    }

    const now = Date.now();
    let matchedStep: number | undefined;
    if (this.config.requireTotpForSensitiveActions && ctx.user.totp_enabled === 1) {
      if (!input.totpCode) {
        throw badRequestError('请输入 6 位动态口令', 'TOTP_REQUIRED');
      }
      const seed = this.decryptTotpSeed(ctx.user, false);
      const res = verifyTotpCode(seed, input.totpCode, ctx.user.totp_last_step, now, 1);
      if (!res.valid) {
        this.audit.recordBestEffort({
          requestId,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '修改个人密码',
          objectType: 'user',
          objectId: ctx.user.id,
          objectLabel: ctx.user.username,
          result: 'denied',
          reasonCode: res.replayed ? 'TOTP_REPLAYED' : 'INVALID_TOTP',
        });
        throw unauthorizedError(
          res.replayed ? '该动态口令已使用，请等待下一周期' : '动态口令不正确',
          res.replayed ? 'TOTP_REPLAYED' : 'INVALID_TOTP',
        );
      }
      matchedStep = res.matchedStep;
    }

    const newHash = await hashPassword(input.newPassword, this.config.fastKdfForTests);
    const uaHash = sha256Hex(userAgent || '');

    const { rawToken, session } = this.appDb.transaction(() => {
      // 密码哈希耗时期间策略或账号状态可能发生变化，提交前复核。
      this.validateNewPassword(input.newPassword);
      const current = this.recheckSessionInTx(ctx);
      if (current.user.password_hash !== ctx.user.password_hash) {
        throw unauthorizedError('密码已被其他操作变更，请重新登录', 'INVALID_CREDENTIALS');
      }
      if (matchedStep !== undefined && (current.user.totp_last_step ?? -1) >= matchedStep) {
        throw unauthorizedError('该动态口令已使用，请等待下一周期', 'TOTP_REPLAYED');
      }
      const committedAt = Date.now();
      this.appDb.db
        .prepare(
          `UPDATE users
           SET password_hash = ?, failed_login_count = 0, locked_until = NULL,
               totp_last_step = COALESCE(?, totp_last_step), updated_at = ?
           WHERE id = ?`,
        )
        .run(newHash, matchedStep ?? null, committedAt, ctx.user.id);

      // 轮换会话：强制其他已登录设备下线，同时为当前浏览器签发新的有效会话。
      this.appDb.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(committedAt, ctx.user.id);

      const verifiedUntil =
        !this.config.requireTotpForSensitiveActions ||
        ctx.user.totp_enabled === 1
          ? committedAt + this.config.stepUpWindowMs
          : ctx.session.verified_until;
      const created = this.createSessionInTx(ctx.user.id, verifiedUntil, uaHash);

      this.audit.record({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '修改个人密码',
        objectType: 'user',
        objectId: ctx.user.id,
        objectLabel: ctx.user.username,
        result: 'success',
      });
      return created;
    });

    const updatedUser = this.getUserById(ctx.user.id)!;
    const teams = this.getUserTeams(ctx.user.id);
    return {
      rawToken,
      sessionInfo: this.buildSessionInfo(updatedUser, session, teams),
    };
  }

  async startTotpEnrollment(
    ctx: AuthContext,
    password: string,
    requestId: string,
  ): Promise<{ secretBase32: string; otpauthUrl: string; issuer: string; accountName: string }> {
    if (!ctx.user.password_hash || !(await verifyPassword(password, ctx.user.password_hash))) {
      throw unauthorizedError('密码校验失败', 'INVALID_PASSWORD');
    }
    const secretBase32 = generateTotpSecret();
    const nextVersion = ctx.user.totp_pending_version + 1;
    const envelope = encryptEnvelope(
      this.keyRing,
      {
        formatVersion: 1,
        purpose: 'totp_seed',
        scopeId: ctx.user.id,
        objectId: 'totp_pending',
        recordVersion: nextVersion,
      },
      secretBase32,
    );
    const now = Date.now();
    this.appDb.transaction(() => {
      this.recheckSessionInTx(ctx);
      this.appDb.db
        .prepare(
          'UPDATE users SET totp_pending_envelope = ?, totp_pending_version = ?, updated_at = ? WHERE id = ?',
        )
        .run(JSON.stringify(envelope), nextVersion, now, ctx.user.id);
      this.audit.record({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '发起 TOTP 绑定',
        objectType: 'user',
        objectId: ctx.user.id,
        objectLabel: ctx.user.username,
        result: 'success',
      });
    });

    const issuer = this.config.systemName;
    return {
      secretBase32,
      otpauthUrl: buildOtpAuthUrl(issuer, ctx.user.username, secretBase32),
      issuer,
      accountName: ctx.user.username,
    };
  }

  async confirmTotpEnrollment(
    ctx: AuthContext,
    input: { password: string; totpCode: string },
    userAgent: string,
    requestId: string,
  ): Promise<{ recoveryCodes: string[]; rawToken: string; sessionInfo: SessionInfo }> {
    const freshUser = this.getUserById(ctx.user.id);
    if (!freshUser?.password_hash || !(await verifyPassword(input.password, freshUser.password_hash))) {
      throw unauthorizedError('密码校验失败', 'INVALID_PASSWORD');
    }
    const pendingSeed = this.decryptTotpSeed(freshUser, true);
    const now = Date.now();
    const res = verifyTotpCode(pendingSeed, input.totpCode, null, now, 1);
    if (!res.valid) {
      throw badRequestError('动态口令验证失败，请检查设备时钟后重试', 'INVALID_TOTP');
    }

    const nextSeedVersion = freshUser.totp_seed_version + 1;
    const activeEnvelope = encryptEnvelope(
      this.keyRing,
      {
        formatVersion: 1,
        purpose: 'totp_seed',
        scopeId: freshUser.id,
        objectId: 'totp_seed',
        recordVersion: nextSeedVersion,
      },
      pendingSeed,
    );
    const recovery = generateRecoveryCodes(8);
    const uaHash = sha256Hex(userAgent || '');

    const { rawToken, session } = this.appDb.transaction(() => {
      const current = this.recheckSessionInTx(ctx);
      if (current.user.totp_pending_envelope !== freshUser.totp_pending_envelope) {
        throw conflictError('绑定信息已更新，请重新绑定动态口令', 'TOTP_ENROLLMENT_CHANGED');
      }
      this.appDb.db
        .prepare(
          `UPDATE users
           SET totp_enabled = 1, totp_seed_envelope = ?, totp_seed_version = ?, totp_last_step = ?,
               totp_pending_envelope = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(activeEnvelope), nextSeedVersion, res.matchedStep ?? null, now, freshUser.id);

      // Replace old recovery codes
      this.appDb.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(freshUser.id);
      const insertRec = this.appDb.db.prepare(
        'INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)',
      );
      for (const h of recovery.hashes) {
        insertRec.run(generateId('rec'), freshUser.id, h, now);
      }

      // Rotate all sessions for this user and create a fresh verified session
      this.appDb.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(now, freshUser.id);
      const created = this.createSessionInTx(
        freshUser.id,
        now + this.config.stepUpWindowMs,
        uaHash,
      );

      this.audit.record({
        requestId,
        actorUserId: freshUser.id,
        actorDisplayName: freshUser.display_name,
        action: '完成 TOTP 绑定',
        objectType: 'user',
        objectId: freshUser.id,
        objectLabel: freshUser.username,
        result: 'success',
      });
      return created;
    });

    const updatedUser = this.getUserById(freshUser.id)!;
    const teams = this.getUserTeams(freshUser.id);
    return {
      recoveryCodes: recovery.plaintext,
      rawToken,
      sessionInfo: this.buildSessionInfo(updatedUser, session, teams),
    };
  }

  async recoverWithRecoveryCode(
    input: { username: string; recoveryCode: string; newPassword: string },
    requestId: string,
  ): Promise<{ message: string }> {
    this.validateNewPassword(input.newPassword);
    const user = this.getUserByUsername(input.username);
    // 管理员重发的码区分大小写。误入恢复页时仍走原激活流程，不当作个人恢复码。
    if (user?.status === 'pending_activation' && this.appDb.db.prepare(
      "SELECT 1 FROM activation_codes WHERE user_id = ? AND code_hash = ? AND purpose = 'reset' AND used_at IS NULL AND expires_at > ?",
    ).get(user.id, sha256Hex(input.recoveryCode.trim()), Date.now())) {
      await this.activateAccount({
        username: user.username, activationCode: input.recoveryCode, password: input.newPassword,
      }, requestId);
      return { message: '账号已激活，请使用新密码登录。' };
    }
    if (!user || user.status !== 'active') {
      throw badRequestError('恢复信息无效', 'INVALID_RECOVERY');
    }
    const normalized = input.recoveryCode.trim().toUpperCase();
    const hash = sha256Hex(normalized);
    const recRow = this.appDb.db
      .prepare('SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
      .get(user.id, hash) as { id: string } | undefined;

    if (!recRow) {
      this.audit.recordBestEffort({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '使用恢复码',
        objectType: 'user',
        objectId: user.id,
        objectLabel: user.username,
        result: 'denied',
        reasonCode: 'INVALID_RECOVERY_CODE',
      });
      throw badRequestError('恢复码无效或已使用', 'INVALID_RECOVERY');
    }

    const newHash = await hashPassword(input.newPassword, this.config.fastKdfForTests);
    const now = Date.now();

    // Per docs/security.md Section 3: using recovery code enters restricted recovery:
    // revokes old sessions, old recovery codes, old TOTP, old credential grants & MCP tokens,
    // requiring re-binding TOTP & manager review before credential access is re-granted!
    this.appDb.transaction(() => {
      this.validateNewPassword(input.newPassword);
      const consumed = this.appDb.db
        .prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(now, recRow.id);
      if (consumed.changes !== 1 || this.getUserById(user.id)?.status !== 'active') {
        throw badRequestError('恢复信息无效', 'INVALID_RECOVERY');
      }
      this.appDb.db
        .prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL')
        .run(now, user.id);

      this.appDb.db
        .prepare(
          `UPDATE users
           SET password_hash = ?, totp_enabled = 0, totp_seed_envelope = NULL,
               totp_pending_envelope = NULL, failed_login_count = 0, locked_until = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(newHash, now, user.id);

      this.revokeAllUserAccessInTx(user.id, user.id, now, '账号通过恢复码重置，已撤销全部旧会话与凭据授权');

      this.audit.record({
        requestId,
        actorUserId: user.id,
        actorDisplayName: user.display_name,
        action: '使用恢复码重置',
        objectType: 'user',
        objectId: user.id,
        objectLabel: user.username,
        result: 'success',
      });
    });

    return {
      message:
        '密码已重置，旧会话、旧动态口令和历史凭据授权均已自动撤销。请登录后重新绑定离线动态口令，并联系团队授权负责人复核授权。',
    };
  }

  private generateHandoverForMembershipInTx(
    teamId: string,
    membershipId: string,
    targetUser: UserRecord,
    reason: string,
    now: number,
  ): void {
    // Collect all credentials related to this member:
    // current/historical grants, owner, creator, or audit reveal/update events
    const rows = this.appDb.db
      .prepare(
        `SELECT DISTINCT c.id AS credential_id, c.name AS credential_name,
                e.name AS env_name, e.is_production,
                CASE
                  WHEN c.owner_membership_id = ? THEN '负责人'
                  WHEN c.created_by_user_id = ? THEN '登记人'
                  WHEN EXISTS (SELECT 1 FROM credential_grants g WHERE g.credential_id = c.id AND g.membership_id = ?) THEN '历史/当前授权'
                  ELSE '历史操作涉及'
                END AS relation
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.team_id = ? AND (
           c.owner_membership_id = ?
           OR c.created_by_user_id = ?
           OR EXISTS (SELECT 1 FROM credential_grants g WHERE g.credential_id = c.id AND g.membership_id = ?)
           OR EXISTS (
             SELECT 1 FROM audit_events a
             WHERE a.team_id = ? AND a.actor_user_id = ? AND a.object_type = 'credential' AND a.object_id = c.id
           )
         )
         ORDER BY e.is_production DESC, c.name ASC`,
      )
      .all(
        membershipId,
        targetUser.id,
        membershipId,
        teamId,
        membershipId,
        targetUser.id,
        membershipId,
        teamId,
        targetUser.id,
      ) as Array<{
      credential_id: string;
      credential_name: string;
      env_name: string;
      is_production: number;
      relation: string;
    }>;

    const items = rows.map((r) => ({
      credentialId: r.credential_id,
      credentialName: r.credential_name,
      envName: r.env_name,
      isProduction: r.is_production === 1,
      relation: r.relation,
      checked: false,
    }));

    this.appDb.db
      .prepare(
        `INSERT INTO handover_checklists (id, team_id, target_user_id, target_display_name, reason, status, items_json, created_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        generateId('hnd'),
        teamId,
        targetUser.id,
        targetUser.display_name,
        reason,
        JSON.stringify(items),
        now,
      );
  }

  private revokeAllUserAccessInTx(
    targetUserId: string,
    actorUserId: string | null,
    now: number,
    handoverReason?: string,
  ): void {
    const targetUser = this.getUserById(targetUserId);
    // Revoke all sessions
    this.appDb.db
      .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(now, targetUserId);

    // 吊销所有有效凭据授权
    this.appDb.db
      .prepare(
        `UPDATE credential_grants
         SET revoked_at = ?, revoked_by_user_id = ?
         WHERE membership_id IN (SELECT id FROM team_memberships WHERE user_id = ?)
           AND revoked_at IS NULL`,
      )
      .run(now, actorUserId, targetUserId);

    // 清理该账号名下的成员服务访问授权
    this.appDb.db
      .prepare(
        `DELETE FROM member_service_access
         WHERE membership_id IN (SELECT id FROM team_memberships WHERE user_id = ?)`,
      )
      .run(targetUserId);

    // Revoke all MCP connections
    this.appDb.db
      .prepare('UPDATE mcp_connections SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(now, targetUserId);

    if (handoverReason && targetUser) {
      const memberships = this.appDb.db
        .prepare("SELECT id, team_id FROM team_memberships WHERE user_id = ? AND status = 'active'")
        .all(targetUserId) as { id: string; team_id: string }[];
      for (const m of memberships) {
        this.generateHandoverForMembershipInTx(m.team_id, m.id, targetUser, handoverReason, now);
      }
    }
  }

  freezePlatformUser(
    targetUserId: string,
    ctx: AuthContext,
    requestId: string,
  ): void {
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可执行此操作');
    this.ensureRecentStepUp(ctx);
    const target = this.getUserById(targetUserId);
    if (!target) throw notFoundError('账号不存在');
    if (target.id === ctx.user.id) {
      throw badRequestError('不能冻结自己的平台管理员账号', 'CANNOT_FREEZE_SELF');
    }

    const now = Date.now();
    // Emergency freeze takes priority even if target is the last team grant manager (per docs/security.md)
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare("UPDATE users SET status = 'frozen', updated_at = ? WHERE id = ?")
        .run(now, target.id);
      this.revokeAllUserAccessInTx(target.id, ctx.user.id, now, '平台账号已冻结停用');

      this.audit.record({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '冻结平台账号',
        objectType: 'user',
        objectId: target.id,
        objectLabel: `${target.display_name} (${target.username})`,
        result: 'success',
      });
    });
  }

  private managedUser(targetUserId: string, ctx: AuthContext): UserRecord {
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可执行此操作');
    this.ensureRecentStepUp(ctx);
    if (targetUserId === ctx.user.id) throw badRequestError('不能对自己的管理员账号执行此操作', 'SELF_MANAGEMENT');
    const user = this.getUserById(targetUserId);
    if (!user) throw notFoundError('账号不存在或已移除');
    return user;
  }

  private invalidateCodes(userId: string, now: number): void {
    this.appDb.db.prepare('UPDATE activation_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);
    this.appDb.db.prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);
  }

  async setPlatformUserPassword(
    targetUserId: string, newPassword: string, ctx: AuthContext, requestId: string,
  ): Promise<void> {
    const target = this.managedUser(targetUserId, ctx);
    if (target.status !== 'active' && target.status !== 'pending_activation') {
      throw badRequestError('不能直接为冻结或恢复锁定的账号设密，请先核验身份', 'ACCOUNT_INACTIVE');
    }
    this.validateNewPassword(newPassword);
    const hash = await hashPassword(newPassword, this.config.fastKdfForTests);
    const now = Date.now();
    this.appDb.transaction(() => {
      const current = this.recheckSessionInTx(ctx);
      if (current.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可执行此操作');
      this.ensureRecentStepUp(current);
      this.validateNewPassword(newPassword);
      // 直接设密保留已绑定的第二因素，不允许通过设密解除冻结或覆盖并发重置。
      const updated = this.appDb.db.prepare(
        `UPDATE users SET password_hash = ?, status = 'active', totp_pending_envelope = NULL,
           failed_login_count = 0, locked_until = NULL, updated_at = ?
         WHERE id = ? AND removed_at IS NULL AND status = ? AND updated_at = ? AND password_hash IS ?`,
      ).run(hash, now, target.id, target.status, target.updated_at, target.password_hash);
      if (updated.changes !== 1) throw conflictError('账号状态已变更，请刷新后重试', 'ACCOUNT_CHANGED');
      this.invalidateCodes(target.id, now);
      this.revokeAllUserAccessInTx(target.id, ctx.user.id, now,
        target.status === 'active' ? '管理员重置密码，已撤销所有旧授权' : undefined);
      this.audit.record({
        requestId, actorUserId: ctx.user.id, actorDisplayName: ctx.user.display_name,
        action: '管理员重置密码', objectType: 'user', objectId: target.id,
        objectLabel: `${target.display_name} (${target.username})`, result: 'success',
      });
    });
  }

  removePlatformUser(targetUserId: string, username: string, ctx: AuthContext, requestId: string): void {
    const target = this.managedUser(targetUserId, ctx);
    if (target.username !== username) throw badRequestError('确认的用户名不匹配', 'USERNAME_MISMATCH');
    const now = Date.now();
    this.appDb.transaction(() => {
      // 与团队移除规则一致，不能把任何团队的最后一位授权负责人移走。
      const blocked = this.appDb.db.prepare(
        `SELECT t.name FROM team_memberships m
         JOIN teams t ON t.id = m.team_id
         JOIN team_member_roles r ON r.membership_id = m.id AND r.role = 'grant_manager'
         WHERE m.user_id = ? AND m.status = 'active' AND NOT EXISTS (
           SELECT 1 FROM team_memberships other
           JOIN team_member_roles role ON role.membership_id = other.id AND role.role = 'grant_manager'
           JOIN users u ON u.id = other.user_id AND u.status = 'active'
           WHERE other.team_id = m.team_id AND other.status = 'active' AND other.user_id <> m.user_id
         ) LIMIT 1`,
      ).get(target.id) as { name: string } | undefined;
      if (blocked) throw badRequestError(`请先为「${blocked.name}」指定其他有效授权负责人`, 'LAST_GRANT_MANAGER');
      this.revokeAllUserAccessInTx(target.id, ctx.user.id, now, '平台账号已移除');
      this.appDb.db.prepare(
        "UPDATE team_memberships SET status = 'removed', removed_at = ? WHERE user_id = ? AND status = 'active'",
      ).run(now, target.id);
      // 审计、凭据和轮换任务引用原用户 ID，保留历史身份并彻底清理登录材料。
      for (const table of ['activation_codes', 'recovery_codes', 'sessions', 'favorites', 'recent_entries']) {
        this.appDb.db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(target.id);
      }
      this.appDb.db.prepare(
        `UPDATE users SET username = 'removed:' || id, status = 'frozen', removed_at = ?, updated_at = ?,
          password_hash = NULL, totp_enabled = 0, totp_seed_envelope = NULL, totp_pending_envelope = NULL,
          totp_last_step = NULL, locked_until = NULL, is_platform_admin = 0 WHERE id = ?`,
      ).run(now, now, target.id);
      this.audit.record({
        requestId, actorUserId: ctx.user.id, actorDisplayName: ctx.user.display_name,
        action: '移除平台账号', objectType: 'user', objectId: target.id,
        objectLabel: `${target.display_name} (${target.username})`, result: 'success',
      });
    });
  }

  resetPlatformUser(
    targetUserId: string,
    ctx: AuthContext,
    requestId: string,
  ): { activationCode: string; expiresAt: number } {
    const target = this.managedUser(targetUserId, ctx);

    const now = Date.now();
    const activationCode = generateToken(18);
    const expiresAt = now + 24 * 60 * 60 * 1000;

    // Per docs/security.md Section 3: Admin reset freezes sensitive permissions, invalidates old sessions,
    // old recovery codes, old TOTP, and revokes all grants so admin reset can NEVER inherit credential access!
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `UPDATE users
           SET status = 'pending_activation', password_hash = NULL,
               totp_enabled = 0, totp_seed_envelope = NULL, totp_pending_envelope = NULL,
               failed_login_count = 0, locked_until = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, target.id);

      this.invalidateCodes(target.id, now);
      if (target.status !== 'pending_activation') {
        this.revokeAllUserAccessInTx(target.id, ctx.user.id, now, '管理员重置账号，已撤销所有旧授权');
      }

      this.appDb.db
        .prepare(
          `INSERT INTO activation_codes (id, user_id, code_hash, purpose, expires_at, created_at)
           VALUES (?, ?, ?, 'reset', ?, ?)`,
        )
        .run(generateId('act'), target.id, sha256Hex(activationCode), expiresAt, now);

      this.audit.record({
        requestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '重置平台账号',
        objectType: 'user',
        objectId: target.id,
        objectLabel: `${target.display_name} (${target.username})`,
        result: 'success',
      });
    });

    return { activationCode, expiresAt };
  }

  listPlatformUsers(ctx: AuthContext): PlatformUserDto[] {
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看平台账号列表');
    const rows = this.appDb.db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.job_title, u.avatar_color,
                u.is_platform_admin, u.totp_enabled, u.status, u.created_at, u.last_login_at,
                (SELECT COUNT(*) FROM team_memberships m WHERE m.user_id = u.id AND m.status = 'active') AS team_count
         FROM users u WHERE u.removed_at IS NULL ORDER BY u.created_at ASC`,
      )
      .all() as Array<{
      id: string;
      username: string;
      display_name: string;
      job_title: string;
      avatar_color: string;
      is_platform_admin: number;
      totp_enabled: number;
      status: 'pending_activation' | 'active' | 'frozen' | 'recovery_locked';
      created_at: number;
      last_login_at: number | null;
      team_count: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      jobTitle: r.job_title,
      avatarColor: r.avatar_color,
      isPlatformAdmin: r.is_platform_admin === 1,
      totpEnabled: r.totp_enabled === 1,
      status: r.status,
      teamCount: r.team_count,
      createdAt: r.created_at,
      lastLoginAt: r.last_login_at,
    }));
  }

  listCandidateUsersForTeam(ctx: AuthContext, teamId: string): Array<{
    userId: string;
    username: string;
    displayName: string;
    jobTitle: string;
  }> {
    this.requireTeamRole(ctx, teamId, ['grant_manager']);
    const rows = this.appDb.db
      .prepare(
        `SELECT u.id AS user_id, u.username, u.display_name, u.job_title
         FROM users u
         WHERE u.status IN ('active', 'pending_activation')
           AND NOT EXISTS (
             SELECT 1 FROM team_memberships m
             WHERE m.team_id = ? AND m.user_id = u.id AND m.status = 'active'
           )
         ORDER BY u.display_name ASC`,
      )
      .all(teamId) as Array<{
      user_id: string;
      username: string;
      display_name: string;
      job_title: string;
    }>;
    return rows.map((r) => ({
      userId: r.user_id,
      username: r.username,
      displayName: r.display_name,
      jobTitle: r.job_title,
    }));
  }

  createTeam(
    input: {
      name: string;
      slug: string;
      initialManagerUserId: string;
      mcpEnabled?: boolean;
      requireTotpForAll?: boolean;
    },
    actor: { userId: string | null; displayName: string },
    requestId: string,
  ): { teamId: string; environments: Array<{ id: string; name: string }> } {
    const initialUser = this.getUserById(input.initialManagerUserId);
    if (!initialUser || initialUser.status === 'frozen') {
      throw badRequestError('初始授权负责人账号不存在或已冻结', 'INVALID_INITIAL_MANAGER');
    }
    const existingSlug = this.appDb.db
      .prepare('SELECT id FROM teams WHERE slug = ?')
      .get(input.slug.trim());
    if (existingSlug) {
      throw conflictError('团队标识已存在', 'TEAM_SLUG_EXISTS');
    }

    const now = Date.now();
    const teamId = generateId('team');
    const membershipId = generateId('mem');
    const defaultEnvs = [
      { id: generateId('env'), name: '生产', isProd: 1, isGen: 0, order: 1 },
      { id: generateId('env'), name: '测试', isProd: 0, isGen: 0, order: 2 },
      { id: generateId('env'), name: '开发', isProd: 0, isGen: 0, order: 3 },
      { id: generateId('env'), name: '通用', isProd: 0, isGen: 1, order: 4 },
    ];

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO teams (id, name, slug, mcp_enabled, require_totp_for_all, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          teamId,
          input.name.trim(),
          input.slug.trim(),
          input.mcpEnabled === false ? 0 : 1,
          input.requireTotpForAll ? 1 : 0,
          now,
          now,
        );

      const envStmt = this.appDb.db.prepare(
        `INSERT INTO environments (id, team_id, name, is_production, is_general, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const e of defaultEnvs) {
        envStmt.run(e.id, teamId, e.name, e.isProd, e.isGen, e.order, now);
      }

      const grpStmt = this.appDb.db.prepare(
        `INSERT INTO service_groups (id, team_id, name, color, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const g of DEFAULT_SERVICE_GROUPS) {
        grpStmt.run(generateId('grp'), teamId, g.name, g.color, g.sortOrder, now);
      }

      this.appDb.db
        .prepare(
          `INSERT INTO team_memberships (id, team_id, user_id, status, joined_at)
           VALUES (?, ?, ?, 'active', ?)`,
        )
        .run(membershipId, teamId, initialUser.id, now);

      const roleStmt = this.appDb.db.prepare(
        'INSERT INTO team_member_roles (membership_id, role) VALUES (?, ?)',
      );
      for (const r of ['member', 'grant_manager', 'directory_maintainer'] as TeamRole[]) {
        roleStmt.run(membershipId, r);
      }

      this.audit.record({
        requestId,
        teamId: null,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        action: '初始化团队',
        objectType: 'team',
        objectId: teamId,
        objectLabel: `${input.name.trim()} (初始负责人: ${initialUser.display_name})`,
        result: 'success',
      });
    });

    return {
      teamId,
      environments: defaultEnvs.map((e) => ({ id: e.id, name: e.name })),
    };
  }

  listAllTeamsForAdmin(ctx: AuthContext): Array<{
    id: string;
    name: string;
    slug: string;
    mcpEnabled: boolean;
    requireTotpForAll: boolean;
    memberCount: number;
    createdAt: number;
  }> {
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看团队概览');
    const rows = this.appDb.db
      .prepare(
        `SELECT t.id, t.name, t.slug, t.mcp_enabled, t.require_totp_for_all, t.created_at,
                (SELECT COUNT(*) FROM team_memberships m WHERE m.team_id = t.id AND m.status = 'active') AS member_count
         FROM teams t ORDER BY t.created_at ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      slug: string;
      mcp_enabled: number;
      require_totp_for_all: number;
      member_count: number;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      mcpEnabled: r.mcp_enabled === 1,
      requireTotpForAll: r.require_totp_for_all === 1,
      memberCount: r.member_count,
      createdAt: r.created_at,
    }));
  }

  updateTeamPolicy(
    teamId: string,
    input: { mcpEnabled?: boolean; requireTotpForAll?: boolean },
    ctx: AuthContext,
    requestId: string,
  ): void {
    const isAdmin = ctx.user.is_platform_admin === 1;
    const team = ctx.teams.find((t) => t.id === teamId);
    if (!isAdmin && !team?.roles.includes('grant_manager')) {
      throw forbiddenError('仅平台管理员或团队授权负责人可调整团队策略');
    }
    this.ensureRecentStepUp(ctx);

    const existing = this.appDb.db
      .prepare('SELECT id, name, mcp_enabled, require_totp_for_all FROM teams WHERE id = ?')
      .get(teamId) as
      | { id: string; name: string; mcp_enabled: number; require_totp_for_all: number }
      | undefined;
    if (!existing) throw notFoundError('团队不存在');

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          'UPDATE teams SET mcp_enabled = ?, require_totp_for_all = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          input.mcpEnabled !== undefined ? (input.mcpEnabled ? 1 : 0) : existing.mcp_enabled,
          input.requireTotpForAll !== undefined
            ? input.requireTotpForAll
              ? 1
              : 0
            : existing.require_totp_for_all,
          now,
          teamId,
        );
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新团队策略',
        objectType: 'team',
        objectId: teamId,
        objectLabel: existing.name,
        result: 'success',
      });
    });
  }

  listTeamMembers(ctx: AuthContext, teamId: string): TeamMemberDto[] {
    const callerTeam = this.getTeamMembership(ctx, teamId);
    const canViewAllAccess =
      callerTeam.roles.includes('grant_manager') ||
      callerTeam.roles.includes('directory_maintainer');
    const rows = this.appDb.db
      .prepare(
        `SELECT m.id AS membership_id, u.id AS user_id, u.username, u.display_name,
                u.job_title, u.avatar_color, u.status AS user_status, u.totp_enabled,
                m.service_access_mode, m.joined_at
         FROM team_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.team_id = ? AND m.status = 'active'
         ORDER BY m.joined_at ASC`,
      )
      .all(teamId) as Array<{
      membership_id: string;
      user_id: string;
      username: string;
      display_name: string;
      job_title: string;
      avatar_color: string;
      user_status: 'pending_activation' | 'active' | 'frozen' | 'recovery_locked';
      totp_enabled: number;
      service_access_mode: ServiceAccessMode;
      joined_at: number;
    }>;

    const roleStmt = this.appDb.db.prepare(
      'SELECT role FROM team_member_roles WHERE membership_id = ?',
    );
    const accessRows = this.appDb.db
      .prepare(
        `SELECT a.membership_id, a.service_id
         FROM member_service_access a
         JOIN services s ON s.id = a.service_id AND s.team_id = a.team_id
         WHERE a.team_id = ? AND s.archived_at IS NULL`,
      )
      .all(teamId) as Array<{ membership_id: string; service_id: string }>;
    const accessByMember = new Map<string, string[]>();
    for (const a of accessRows) {
      const list = accessByMember.get(a.membership_id) ?? [];
      list.push(a.service_id);
      accessByMember.set(a.membership_id, list);
    }

    return rows.map((r) => {
      const canSeeAccess = canViewAllAccess || r.membership_id === callerTeam.membershipId;
      return {
        membershipId: r.membership_id,
        userId: r.user_id,
        username: r.username,
        displayName: r.display_name,
        jobTitle: r.job_title,
        avatarColor: r.avatar_color,
        userStatus: r.user_status,
        totpEnabled: r.totp_enabled === 1,
        roles: (roleStmt.all(r.membership_id) as { role: TeamRole }[]).map((x) => x.role),
        serviceAccessMode: canSeeAccess ? (r.service_access_mode ?? 'all') : 'all',
        allowedServiceIds: canSeeAccess ? (accessByMember.get(r.membership_id) ?? []) : [],
        joinedAt: r.joined_at,
      };
    });
  }

  addTeamMember(
    ctx: AuthContext,
    teamId: string,
    input: {
      userId: string;
      roles: TeamRole[];
      serviceAccessMode?: ServiceAccessMode;
      serviceIds?: string[];
    },
    requestId: string,
  ): { membershipId: string } {
    const actorTeam = this.requireTeamRole(ctx, teamId, ['grant_manager']);
    this.ensureRecentStepUp(ctx);

    const target = this.getUserById(input.userId);
    if (!target || target.status === 'frozen') {
      throw badRequestError('目标账号不存在或已冻结', 'INVALID_USER');
    }

    const activeExisting = this.appDb.db
      .prepare("SELECT id FROM team_memberships WHERE team_id = ? AND user_id = ? AND status = 'active'")
      .get(teamId, target.id);
    if (activeExisting) {
      throw conflictError('该账号已是当前团队的有效成员', 'ALREADY_MEMBER');
    }

    const roles = Array.from(new Set<TeamRole>(['member', ...input.roles]));
    const isManagerRole =
      roles.includes('grant_manager') || roles.includes('directory_maintainer');
    const mode: ServiceAccessMode =
      !isManagerRole && input.serviceAccessMode === 'selected' ? 'selected' : 'all';
    const uniqueServiceIds =
      mode === 'selected' ? Array.from(new Set(input.serviceIds ?? [])) : [];

    if (uniqueServiceIds.length > 0) {
      const checkSvc = this.appDb.db.prepare(
        'SELECT 1 FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL',
      );
      for (const sid of uniqueServiceIds) {
        if (!checkSvc.get(sid, teamId)) {
          throw badRequestError('所选服务中存在不属于当前团队或已归档的记录', 'INVALID_SERVICE_ACCESS');
        }
      }
    }

    const membershipId = generateId('mem');
    const now = Date.now();

    // 始终生成全新 membershipId，确保离组再加入不会复活任何历史授权。
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO team_memberships (id, team_id, user_id, status, service_access_mode, joined_at)
           VALUES (?, ?, ?, 'active', ?, ?)`,
        )
        .run(membershipId, teamId, target.id, mode, now);

      const roleStmt = this.appDb.db.prepare(
        'INSERT INTO team_member_roles (membership_id, role) VALUES (?, ?)',
      );
      for (const r of roles) roleStmt.run(membershipId, r);

      if (mode === 'selected' && uniqueServiceIds.length > 0) {
        const insAccess = this.appDb.db.prepare(
          `INSERT OR IGNORE INTO member_service_access (
             membership_id, team_id, service_id, granted_by_membership_id, created_at
           ) VALUES (?, ?, ?, ?, ?)`,
        );
        for (const sid of uniqueServiceIds) {
          insAccess.run(membershipId, teamId, sid, actorTeam.membershipId, now);
        }
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '添加团队成员',
        objectType: 'membership',
        objectId: membershipId,
        objectLabel: `${target.display_name} (${roles.join(',')}${mode === 'selected' ? ` · 仅 ${uniqueServiceIds.length} 个服务` : ''})`,
        result: 'success',
      });
    });

    return { membershipId };
  }

  updateMemberServiceAccess(
    ctx: AuthContext,
    teamId: string,
    membershipId: string,
    input: UpdateMemberServiceAccessRequest,
    requestId: string,
  ): { membershipId: string; serviceAccessMode: ServiceAccessMode; allowedServiceIds: string[] } {
    const actorTeam = this.requireTeamRole(ctx, teamId, ['grant_manager', 'directory_maintainer']);
    this.ensureRecentStepUp(ctx);

    const target = this.appDb.db
      .prepare(
        `SELECT m.id, m.user_id, u.display_name
         FROM team_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.id = ? AND m.team_id = ? AND m.status = 'active'`,
      )
      .get(membershipId, teamId) as { id: string; user_id: string; display_name: string } | undefined;
    if (!target) throw notFoundError('成员不存在');

    const targetRoles = (
      this.appDb.db
        .prepare('SELECT role FROM team_member_roles WHERE membership_id = ?')
        .all(membershipId) as Array<{ role: TeamRole }>
    ).map((r) => r.role);
    const isTargetManager =
      targetRoles.includes('grant_manager') || targetRoles.includes('directory_maintainer');
    if (input.mode === 'selected' && isTargetManager) {
      throw badRequestError(
        '目录维护者与授权负责人默认可访问全部团队服务；如需限制可见范围，请先调整其团队角色',
        'MANAGER_SERVICE_ACCESS_UNRESTRICTED',
      );
    }

    const uniqueServiceIds =
      input.mode === 'selected' ? Array.from(new Set(input.serviceIds)) : [];
    if (uniqueServiceIds.length > 0) {
      const checkSvc = this.appDb.db.prepare(
        'SELECT 1 FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL',
      );
      for (const sid of uniqueServiceIds) {
        if (!checkSvc.get(sid, teamId)) {
          throw badRequestError('所选服务中存在不属于当前团队或已归档的记录', 'INVALID_SERVICE_ACCESS');
        }
      }
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE team_memberships SET service_access_mode = ? WHERE id = ? AND team_id = ?')
        .run(input.mode, membershipId, teamId);
      this.appDb.db
        .prepare('DELETE FROM member_service_access WHERE membership_id = ? AND team_id = ?')
        .run(membershipId, teamId);

      if (input.mode === 'selected' && uniqueServiceIds.length > 0) {
        const insAccess = this.appDb.db.prepare(
          `INSERT INTO member_service_access (
             membership_id, team_id, service_id, granted_by_membership_id, created_at
           ) VALUES (?, ?, ?, ?, ?)`,
        );
        for (const sid of uniqueServiceIds) {
          insAccess.run(membershipId, teamId, sid, actorTeam.membershipId, now);
        }
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '配置成员可访问服务',
        objectType: 'membership',
        objectId: membershipId,
        objectLabel:
          input.mode === 'all'
            ? `${target.display_name} -> 全部团队服务`
            : `${target.display_name} -> 仅指定 ${uniqueServiceIds.length} 个服务`,
        result: 'success',
      });
    });

    return {
      membershipId,
      serviceAccessMode: input.mode,
      allowedServiceIds: uniqueServiceIds,
    };
  }

  updateMemberRoles(
    ctx: AuthContext,
    teamId: string,
    membershipId: string,
    rolesInput: TeamRole[],
    requestId: string,
  ): void {
    this.requireTeamRole(ctx, teamId, ['grant_manager']);
    this.ensureRecentStepUp(ctx);

    const target = this.appDb.db
      .prepare(
        `SELECT m.id, m.user_id, u.display_name
         FROM team_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.id = ? AND m.team_id = ? AND m.status = 'active'`,
      )
      .get(membershipId, teamId) as { id: string; user_id: string; display_name: string } | undefined;
    if (!target) throw notFoundError('成员不存在');

    const roles = Array.from(new Set<TeamRole>(['member', ...rolesInput]));

    const currentlyManager = Boolean(
      this.appDb.db
        .prepare("SELECT 1 FROM team_member_roles WHERE membership_id = ? AND role = 'grant_manager'")
        .get(membershipId),
    );
    const willBeManager = roles.includes('grant_manager');

    if (currentlyManager && !willBeManager) {
      const otherManagers = this.appDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM team_memberships m
           JOIN team_member_roles r ON r.membership_id = m.id
           JOIN users u ON u.id = m.user_id
           WHERE m.team_id = ? AND m.status = 'active' AND u.status = 'active'
             AND r.role = 'grant_manager' AND m.id != ?`,
        )
        .get(teamId, membershipId) as { cnt: number };
      if (otherManagers.cnt === 0) {
        throw badRequestError('不能移除团队最后一位有效授权负责人', 'LAST_GRANT_MANAGER');
      }
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db.prepare('DELETE FROM team_member_roles WHERE membership_id = ?').run(membershipId);
      const roleStmt = this.appDb.db.prepare(
        'INSERT INTO team_member_roles (membership_id, role) VALUES (?, ?)',
      );
      for (const r of roles) roleStmt.run(membershipId, r);

      // 升级为目录维护者或授权负责人后自动恢复为全部服务访问权限，避免角色与受限白名单状态冲突
      if (roles.includes('grant_manager') || roles.includes('directory_maintainer')) {
        this.appDb.db
          .prepare("UPDATE team_memberships SET service_access_mode = 'all' WHERE id = ? AND team_id = ?")
          .run(membershipId, teamId);
        this.appDb.db
          .prepare('DELETE FROM member_service_access WHERE membership_id = ? AND team_id = ?')
          .run(membershipId, teamId);
      }

      // Role change invalidates affected user's sessions (except actor's own session if editing self, though self shouldn't lose current call)
      if (target.user_id !== ctx.user.id) {
        this.appDb.db
          .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
          .run(now, target.user_id);
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '调整成员角色',
        objectType: 'membership',
        objectId: membershipId,
        objectLabel: `${target.display_name} -> ${roles.join(',')}`,
        result: 'success',
      });
    });
  }

  removeTeamMember(
    ctx: AuthContext,
    teamId: string,
    membershipId: string,
    requestId: string,
  ): void {
    this.requireTeamRole(ctx, teamId, ['grant_manager']);
    this.ensureRecentStepUp(ctx);

    const target = this.appDb.db
      .prepare(
        `SELECT m.id, m.user_id
         FROM team_memberships m
         WHERE m.id = ? AND m.team_id = ? AND m.status = 'active'`,
      )
      .get(membershipId, teamId) as { id: string; user_id: string } | undefined;
    if (!target) throw notFoundError('成员不存在');

    const isManager = Boolean(
      this.appDb.db
        .prepare("SELECT 1 FROM team_member_roles WHERE membership_id = ? AND role = 'grant_manager'")
        .get(membershipId),
    );
    if (isManager) {
      const otherManagers = this.appDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM team_memberships m
           JOIN team_member_roles r ON r.membership_id = m.id
           JOIN users u ON u.id = m.user_id
           WHERE m.team_id = ? AND m.status = 'active' AND u.status = 'active'
             AND r.role = 'grant_manager' AND m.id != ?`,
        )
        .get(teamId, membershipId) as { cnt: number };
      if (otherManagers.cnt === 0) {
        throw badRequestError('不能移除团队最后一位有效授权负责人', 'LAST_GRANT_MANAGER');
      }
    }

    const targetUser = this.getUserById(target.user_id)!;
    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare("UPDATE team_memberships SET status = 'removed', removed_at = ? WHERE id = ?")
        .run(now, membershipId);

      // 撤销该成员资格名下的凭据授权与服务访问授权
      this.appDb.db
        .prepare(
          'UPDATE credential_grants SET revoked_at = ?, revoked_by_user_id = ? WHERE membership_id = ? AND revoked_at IS NULL',
        )
        .run(now, ctx.user.id, membershipId);
      this.appDb.db
        .prepare('DELETE FROM member_service_access WHERE membership_id = ? AND team_id = ?')
        .run(membershipId, teamId);
      // 离组后自动清理该成员在该团队下的个人工作空间，保留团队共享工作空间
      this.appDb.db
        .prepare("DELETE FROM workspaces WHERE team_id = ? AND owner_user_id = ? AND scope = 'personal'")
        .run(teamId, targetUser.id);

      // Revoke all MCP connections tied to this membership
      this.appDb.db
        .prepare('UPDATE mcp_connections SET revoked_at = ? WHERE membership_id = ? AND revoked_at IS NULL')
        .run(now, membershipId);

      // Revoke active sessions of the removed member
      this.appDb.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(now, targetUser.id);

      // Generate handover checklist
      this.generateHandoverForMembershipInTx(teamId, membershipId, targetUser, '成员移出团队', now);

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '移出团队成员',
        objectType: 'membership',
        objectId: membershipId,
        objectLabel: targetUser.display_name,
        result: 'success',
      });
    });
  }

  listHandoverChecklists(ctx: AuthContext, teamId: string): HandoverChecklistDto[] {
    this.requireTeamRole(ctx, teamId, ['grant_manager', 'auditor']);
    const rows = this.appDb.db
      .prepare(
        `SELECT id, team_id, target_user_id, target_display_name, reason, status, items_json, created_at, completed_at
         FROM handover_checklists WHERE team_id = ? ORDER BY created_at DESC LIMIT 50`,
      )
      .all(teamId) as Array<{
      id: string;
      team_id: string;
      target_user_id: string;
      target_display_name: string;
      reason: string;
      status: 'open' | 'completed';
      items_json: string;
      created_at: number;
      completed_at: number | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      targetUserId: r.target_user_id,
      targetDisplayName: r.target_display_name,
      reason: r.reason,
      status: r.status,
      items: JSON.parse(r.items_json),
      createdAt: r.created_at,
      completedAt: r.completed_at,
    }));
  }

  updateHandoverChecklist(
    ctx: AuthContext,
    teamId: string,
    handoverId: string,
    checkedCredentialIds: string[],
    markCompleted: boolean,
    requestId: string,
  ): HandoverChecklistDto {
    this.requireTeamRole(ctx, teamId, ['grant_manager']);
    const row = this.appDb.db
      .prepare(
        'SELECT * FROM handover_checklists WHERE id = ? AND team_id = ?',
      )
      .get(handoverId, teamId) as
      | {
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
      | undefined;
    if (!row) throw notFoundError('交接清单不存在');

    const checkedSet = new Set(checkedCredentialIds);
    const items = (JSON.parse(row.items_json) as HandoverChecklistDto['items']).map((item) => ({
      ...item,
      checked: checkedSet.has(item.credentialId),
    }));

    if (markCompleted && items.some((i) => !i.checked)) {
      throw badRequestError('尚有未复核项，全部确认后才能标记交接完成', 'HANDOVER_INCOMPLETE');
    }

    const now = Date.now();
    const status = markCompleted ? 'completed' : 'open';
    const completedAt = markCompleted ? now : null;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE handover_checklists SET items_json = ?, status = ?, completed_at = ? WHERE id = ?')
        .run(JSON.stringify(items), status, completedAt, handoverId);
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: markCompleted ? '完成离组交接' : '更新离组交接',
        objectType: 'handover',
        objectId: handoverId,
        objectLabel: row.target_display_name,
        result: 'success',
      });
    });

    return {
      id: row.id,
      teamId: row.team_id,
      targetUserId: row.target_user_id,
      targetDisplayName: row.target_display_name,
      reason: row.reason,
      status,
      items,
      createdAt: row.created_at,
      completedAt,
    };
  }
}
