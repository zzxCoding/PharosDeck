import type {
  BatchCreateGrantsRequest,
  BatchCredentialBindingsInput,
  CreateCredentialRequest,
  CreateGrantRequest,
  CreateRotationRequest,
  CredentialBindingDto,
  CredentialBindingInput,
  CredentialKind,
  CredentialPayloadInput,
  CredentialStatus,
  CredentialSummaryDto,
  GrantAction,
  GrantDto,
  RevealCredentialBundleRequest,
  RevealCredentialBundleResponse,
  RevealCredentialRequest,
  RevealCredentialResponse,
  RevealField,
  RotationDto,
  RotationStatus,
  RotationTargetStatus,
  TeamRole,
  UpdateCredentialMetaRequest,
  UpdateCredentialValueRequest,
  UpdateRotationTargetRequest,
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
import {
  AppHttpError,
  badRequestError,
  conflictError,
  forbiddenError,
  notFoundError,
} from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import { resolveMemberServiceAccessScope } from '../catalog/service-access.js';
import type { AuthContext, IdentityService } from '../identity/identity.service.js';

const DAY_MS = 86_400_000;

interface RawCredentialRow {
  id: string;
  team_id: string;
  env_id: string;
  env_name: string;
  is_production: number;
  name: string;
  kind: CredentialKind;
  purpose: string;
  owner_membership_id: string | null;
  owner_display_name: string | null;
  owner_color: string | null;
  expires_at: number | null;
  status: CredentialStatus;
  current_version: number;
  available_fields_json: string;
  updated_at: number;
}

function validateAndCleanPayload(
  kind: CredentialKind,
  payload: CredentialPayloadInput,
): { clean: Record<string, string>; fields: RevealField[] } {
  const clean: Record<string, string> = {};
  const allowedByKind: Record<CredentialKind, RevealField[]> = {
    password: ['username', 'password'],
    api_key: ['secret'],
    token: ['secret'],
    ssh_key: ['privateKey', 'passphrase'],
  };

  for (const field of allowedByKind[kind]) {
    const val = payload[field];
    if (typeof val === 'string' && val.length > 0) {
      clean[field] = val;
    }
  }

  if (kind === 'password' && (!clean.username || !clean.password)) {
    throw badRequestError('账号密码类型必须填写用户名和密码', 'INVALID_PAYLOAD');
  }
  if ((kind === 'api_key' || kind === 'token') && !clean.secret) {
    throw badRequestError('API Key / Token 类型必须填写密钥值', 'INVALID_PAYLOAD');
  }
  if (kind === 'ssh_key' && !clean.privateKey) {
    throw badRequestError('SSH 私钥类型必须填写私钥内容', 'INVALID_PAYLOAD');
  }

  return { clean, fields: Object.keys(clean) as RevealField[] };
}

export class VaultService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly keyRing: MasterKeyRing,
    private readonly config: ServerConfig,
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
  ) {}

  private getActiveGrantsForMembership(
    membershipId: string,
    now: number,
  ): Map<string, Set<GrantAction>> {
    const rows = this.appDb.db
      .prepare(
        `SELECT credential_id, action FROM credential_grants
         WHERE membership_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .all(membershipId, now) as Array<{ credential_id: string; action: GrantAction }>;

    const map = new Map<string, Set<GrantAction>>();
    for (const r of rows) {
      const set = map.get(r.credential_id) ?? new Set<GrantAction>();
      set.add(r.action);
      map.set(r.credential_id, set);
    }
    return map;
  }

  private getMemberAllowedServiceIds(
    teamId: string,
    membershipId: string,
    roles: TeamRole[],
  ): Set<string> | null {
    const scope = resolveMemberServiceAccessScope(this.appDb, teamId, membershipId, roles);
    return scope.unrestricted ? null : scope.allowedServiceIds;
  }

  private loadBindingsByCredentials(
    teamId: string,
    allowedServiceIds?: Set<string> | null,
  ): Map<string, CredentialBindingDto[]> {
    const rows = this.appDb.db
      .prepare(
        `SELECT b.id, b.credential_id, b.service_env_id, b.usage_note,
                s.id AS service_id, s.name AS service_name, s.icon AS service_icon, s.color AS service_color,
                e.id AS env_id, e.name AS env_name
         FROM credential_bindings b
         JOIN service_environments se ON se.id = b.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE b.team_id = ? AND s.archived_at IS NULL
         ORDER BY s.name ASC`,
      )
      .all(teamId) as Array<{
      id: string;
      credential_id: string;
      service_env_id: string;
      usage_note: string;
      service_id: string;
      service_name: string;
      service_icon: string;
      service_color: string;
      env_id: string;
      env_name: string;
    }>;

    const map = new Map<string, CredentialBindingDto[]>();
    for (const r of rows) {
      if (allowedServiceIds && !allowedServiceIds.has(r.service_id)) continue;
      const list = map.get(r.credential_id) ?? [];
      list.push({
        id: r.id,
        serviceEnvId: r.service_env_id,
        serviceId: r.service_id,
        serviceName: r.service_name,
        serviceIcon: r.service_icon,
        serviceColor: r.service_color,
        envId: r.env_id,
        envName: r.env_name,
        usageNote: r.usage_note,
      });
      map.set(r.credential_id, list);
    }
    return map;
  }

  private loadActiveRotationSummary(
    teamId: string,
  ): Map<string, { id: string; status: RotationStatus; pendingCount: number; totalCount: number }> {
    const rows = this.appDb.db
      .prepare(
        `SELECT r.id, r.credential_id, r.status,
                (SELECT COUNT(*) FROM credential_rotation_targets t WHERE t.rotation_id = r.id) AS total_cnt,
                (SELECT COUNT(*) FROM credential_rotation_targets t WHERE t.rotation_id = r.id AND t.status != 'verified') AS pending_cnt
         FROM credential_rotations r
         WHERE r.team_id = ? AND r.status = 'in_progress'
         ORDER BY r.created_at DESC`,
      )
      .all(teamId) as Array<{
      id: string;
      credential_id: string;
      status: RotationStatus;
      total_cnt: number;
      pending_cnt: number;
    }>;
    const map = new Map<
      string,
      { id: string; status: RotationStatus; pendingCount: number; totalCount: number }
    >();
    for (const r of rows) {
      if (!map.has(r.credential_id)) {
        map.set(r.credential_id, {
          id: r.id,
          status: r.status,
          pendingCount: r.pending_cnt,
          totalCount: r.total_cnt,
        });
      }
    }
    return map;
  }

  private mapCredentialSummary(
    row: RawCredentialRow,
    grants: Set<GrantAction> | undefined,
    isGrantManager: boolean,
    bindings: CredentialBindingDto[],
    activeRotation: CredentialSummaryDto['activeRotation'],
    now: number,
  ): CredentialSummaryDto {
    const daysRemaining =
      row.expires_at === null ? null : Math.ceil((row.expires_at - now) / DAY_MS);
    const isExpired = row.expires_at !== null && row.expires_at <= now;
    return {
      id: row.id,
      teamId: row.team_id,
      envId: row.env_id,
      envName: row.env_name,
      isProduction: row.is_production === 1,
      name: row.name,
      kind: row.kind,
      purpose: row.purpose,
      ownerMembershipId: row.owner_membership_id,
      ownerDisplayName: row.owner_display_name ?? '未指派',
      ownerColor: row.owner_color ?? '#416475',
      expiresAt: row.expires_at,
      daysRemaining,
      isExpired,
      status: row.status,
      currentVersion: row.current_version,
      availableFields: JSON.parse(row.available_fields_json),
      bindings,
      myPermissions: {
        canReveal: Boolean(grants?.has('reveal')),
        canUpdate: Boolean(grants?.has('update')),
        canManage: isGrantManager,
      },
      activeRotation,
      updatedAt: row.updated_at,
    };
  }

  listVisibleCredentials(
    ctx: AuthContext,
    teamId: string,
    filter: { envId?: string; kind?: string; serviceEnvId?: string; expiringDays?: number } = {},
  ): CredentialSummaryDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const isGrantManager = team.roles.includes('grant_manager');
    const now = Date.now();
    const myGrants = this.getActiveGrantsForMembership(team.membershipId, now);

    const rows = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.env_id, e.name AS env_name, e.is_production,
                c.name, c.kind, c.purpose, c.owner_membership_id,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                c.expires_at, c.status, c.current_version, c.available_fields_json, c.updated_at
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         LEFT JOIN team_memberships m ON m.id = c.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE c.team_id = ? AND c.deleted_at IS NULL
         ORDER BY e.is_production DESC, c.updated_at DESC`,
      )
      .all(teamId) as unknown as RawCredentialRow[];

    const allowedServiceIds = this.getMemberAllowedServiceIds(teamId, team.membershipId, team.roles);
    const bindingsMap = this.loadBindingsByCredentials(teamId, allowedServiceIds);
    const rotMap = this.loadActiveRotationSummary(teamId);

    const out: CredentialSummaryDto[] = [];
    for (const row of rows) {
      const grants = myGrants.get(row.id);
      const isVisible = isGrantManager || Boolean(grants && grants.size > 0);
      if (!isVisible) continue;
      if (filter.envId && row.env_id !== filter.envId) continue;
      if (filter.kind && row.kind !== filter.kind) continue;

      const bindings = bindingsMap.get(row.id) ?? [];
      if (filter.serviceEnvId && !bindings.some((b) => b.serviceEnvId === filter.serviceEnvId)) {
        continue;
      }

      const dto = this.mapCredentialSummary(
        row,
        grants,
        isGrantManager,
        bindings,
        rotMap.get(row.id) ?? null,
        now,
      );

      if (filter.expiringDays !== undefined) {
        if (dto.daysRemaining === null || dto.daysRemaining > filter.expiringDays) continue;
      }
      out.push(dto);
    }

    return out;
  }

  getCredentialSummary(ctx: AuthContext, credentialId: string): CredentialSummaryDto {
    const row = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.env_id, e.name AS env_name, e.is_production,
                c.name, c.kind, c.purpose, c.owner_membership_id,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                c.expires_at, c.status, c.current_version, c.available_fields_json, c.updated_at
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         LEFT JOIN team_memberships m ON m.id = c.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE c.id = ? AND c.deleted_at IS NULL`,
      )
      .get(credentialId) as RawCredentialRow | undefined;

    if (!row) throw notFoundError('凭据不存在或无权访问');

    const team = ctx.teams.find((t) => t.id === row.team_id);
    if (!team) throw notFoundError('凭据不存在或无权访问');

    const now = Date.now();
    const isGrantManager = team.roles.includes('grant_manager');
    const grants = this.getActiveGrantsForMembership(team.membershipId, now).get(row.id);
    if (!isGrantManager && (!grants || grants.size === 0)) {
      // Identical 404 for unauthorized object query (docs/security.md Section 4)
      throw notFoundError('凭据不存在或无权访问');
    }

    const allowedServiceIds = this.getMemberAllowedServiceIds(
      row.team_id,
      team.membershipId,
      team.roles,
    );
    const bindings = this.loadBindingsByCredentials(row.team_id, allowedServiceIds).get(row.id) ?? [];
    const rot = this.loadActiveRotationSummary(row.team_id).get(row.id) ?? null;
    return this.mapCredentialSummary(row, grants, isGrantManager, bindings, rot, now);
  }

  createCredential(
    ctx: AuthContext,
    teamId: string,
    input: CreateCredentialRequest,
    requestId: string,
  ): CredentialSummaryDto {
    const team = this.identity.requireTeamRole(ctx, teamId, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const env = this.appDb.db
      .prepare('SELECT id, name, is_production FROM environments WHERE id = ? AND team_id = ?')
      .get(input.envId, teamId) as { id: string; name: string; is_production: number } | undefined;
    if (!env) throw badRequestError('环境不存在于当前团队', 'INVALID_ENV');

    const { clean, fields } = validateAndCleanPayload(input.kind, input.payload);

    const ownerMembershipId = input.ownerMembershipId ?? team.membershipId;
    const ownerOk = this.appDb.db
      .prepare("SELECT id FROM team_memberships WHERE id = ? AND team_id = ? AND status = 'active'")
      .get(ownerMembershipId, teamId);
    if (!ownerOk) throw badRequestError('责任人不是本团队有效成员', 'INVALID_OWNER');

    // 校验关联的服务环境：同团队内，生产凭据仅可关联生产环境，非生产凭据可跨开发/测试/通用等非生产环境复用。
    const validatedBindings: Array<{ id: string; env_id: string }> = [];
    for (const seId of Array.from(new Set(input.serviceEnvIds))) {
      const se = this.appDb.db
        .prepare(
          `SELECT se.id, se.env_id, e.is_production
           FROM service_environments se
           JOIN services s ON s.id = se.service_id
           JOIN environments e ON e.id = se.env_id
           WHERE se.id = ? AND se.team_id = ? AND s.archived_at IS NULL`,
        )
        .get(seId, teamId) as { id: string; env_id: string; is_production: number } | undefined;
      if (!se || se.is_production !== env.is_production) {
        throw badRequestError(
          '生产环境与非生产环境凭据必须隔离；非生产凭据可在同团队的开发、测试、通用等非生产环境间共享关联',
          'CROSS_ENV_BINDING_FORBIDDEN',
        );
      }
      validatedBindings.push({ id: se.id, env_id: se.env_id });
    }

    const credId = generateId('crd');
    const now = Date.now();
    const envelope = encryptEnvelope(
      this.keyRing,
      {
        formatVersion: 1,
        purpose: 'credential_payload',
        scopeId: teamId,
        objectId: credId,
        recordVersion: 1,
      },
      JSON.stringify(clean),
    );

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO credentials (
             id, team_id, env_id, name, kind, purpose, owner_membership_id,
             expires_at, status, current_version, available_fields_json,
             payload_envelope_json, master_key_id, created_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          credId,
          teamId,
          env.id,
          input.name.trim(),
          input.kind,
          input.purpose.trim(),
          ownerMembershipId,
          input.expiresAt ?? null,
          JSON.stringify(fields),
          JSON.stringify(envelope),
          envelope.mk,
          ctx.user.id,
          now,
          now,
        );

      const bindStmt = this.appDb.db.prepare(
        `INSERT INTO credential_bindings (id, team_id, env_id, credential_id, service_env_id, usage_note, created_at)
         VALUES (?, ?, ?, ?, ?, '', ?)`,
      );
      for (const se of validatedBindings) {
        bindStmt.run(generateId('bnd'), teamId, se.env_id, credId, se.id, now);
      }

      // 登记人本身已录入该凭据明文，默认授予本人取用与更新权（仍受二次验证与审计约束，且可被其他负责人随时撤销）。
      if (input.grantSelfOnCreate !== false) {
        const grantStmt = this.appDb.db.prepare(
          `INSERT INTO credential_grants (
             id, team_id, credential_id, membership_id, action, expires_at,
             granted_by_membership_id, created_at
           ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        );
        grantStmt.run(generateId('grt'), teamId, credId, team.membershipId, 'reveal', team.membershipId, now);
        grantStmt.run(generateId('grt'), teamId, credId, team.membershipId, 'update', team.membershipId, now);
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '登记凭据',
        objectType: 'credential',
        objectId: credId,
        objectLabel: `${input.name.trim()} (${env.name})`,
        result: 'success',
      });
    });

    return this.getCredentialSummary(ctx, credId);
  }

  updateCredentialMeta(
    ctx: AuthContext,
    credentialId: string,
    input: UpdateCredentialMetaRequest,
    requestId: string,
  ): CredentialSummaryDto {
    const existing = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.env_id, c.name, c.purpose, c.owner_membership_id, c.expires_at, c.status,
                e.name AS env_name, e.is_production
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.id = ? AND c.deleted_at IS NULL`,
      )
      .get(credentialId) as
      | {
          id: string;
          team_id: string;
          env_id: string;
          name: string;
          purpose: string;
          owner_membership_id: string | null;
          expires_at: number | null;
          status: CredentialStatus;
          env_name: string;
          is_production: number;
        }
      | undefined;
    if (!existing) throw notFoundError('凭据不存在或无权访问');
    this.identity.requireTeamRole(ctx, existing.team_id, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    let nextEnvId = existing.env_id;
    let envChangedLabel = '';
    if (input.envId && input.envId !== existing.env_id) {
      const targetEnv = this.appDb.db
        .prepare('SELECT id, name, is_production FROM environments WHERE id = ? AND team_id = ?')
        .get(input.envId, existing.team_id) as
        | { id: string; name: string; is_production: number }
        | undefined;
      if (!targetEnv) throw badRequestError('目标环境不存在于当前团队', 'INVALID_ENV');

      if (targetEnv.is_production !== existing.is_production) {
        const incompatible = this.appDb.db
          .prepare(
            `SELECT s.name AS service_name, e.name AS env_name
             FROM credential_bindings b
             JOIN service_environments se ON se.id = b.service_env_id
             JOIN services s ON s.id = se.service_id
             JOIN environments e ON e.id = se.env_id
             WHERE b.credential_id = ? AND e.is_production != ?
             LIMIT 1`,
          )
          .get(credentialId, targetEnv.is_production) as
          | { service_name: string; env_name: string }
          | undefined;
        if (incompatible) {
          throw badRequestError(
            `该凭据已关联「${incompatible.service_name} · ${incompatible.env_name}」，跨越生产与非生产环境前请先解除原有服务关联`,
            'CROSS_ENV_BINDING_FORBIDDEN',
          );
        }
      }
      nextEnvId = targetEnv.id;
      envChangedLabel = ` (${existing.env_name} -> ${targetEnv.name})`;
    }

    if (input.ownerMembershipId) {
      const ok = this.appDb.db
        .prepare("SELECT id FROM team_memberships WHERE id = ? AND team_id = ? AND status = 'active'")
        .get(input.ownerMembershipId, existing.team_id);
      if (!ok) throw badRequestError('责任人不是本团队有效成员');
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `UPDATE credentials
           SET env_id = ?, name = ?, purpose = ?, owner_membership_id = ?, expires_at = ?, status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextEnvId,
          input.name?.trim() ?? existing.name,
          input.purpose?.trim() ?? existing.purpose,
          input.ownerMembershipId !== undefined ? input.ownerMembershipId : existing.owner_membership_id,
          input.expiresAt !== undefined ? input.expiresAt : existing.expires_at,
          input.status ?? existing.status,
          now,
          credentialId,
        );

      this.audit.record({
        requestId,
        teamId: existing.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: input.status === 'disabled' ? '停用凭据' : '编辑凭据元数据',
        objectType: 'credential',
        objectId: credentialId,
        objectLabel: `${input.name?.trim() ?? existing.name}${envChangedLabel}`,
        result: 'success',
      });
    });

    return this.getCredentialSummary(ctx, credentialId);
  }

  deleteCredential(
    ctx: AuthContext,
    credentialId: string,
    requestId: string,
  ): { ok: true; deletedBindingCount: number; deletedGrantCount: number } {
    const existing = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.name, e.name AS env_name
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.id = ? AND c.deleted_at IS NULL`,
      )
      .get(credentialId) as
      | { id: string; team_id: string; name: string; env_name: string }
      | undefined;

    // 遵循统一响应规则：对象不存在、跨团队或无授权负责人权限均返回相同 404，防止探测凭据编号。
    const team = existing ? ctx.teams.find((t) => t.id === existing.team_id) : undefined;
    if (!existing || !team || !team.roles.includes('grant_manager')) {
      throw notFoundError('凭据不存在或无权访问');
    }
    this.identity.ensureRecentStepUp(ctx);

    let deletedBindingCount = 0;
    let deletedGrantCount = 0;

    this.appDb.transaction(() => {
      const now = Date.now();
      const stillThere = this.appDb.db
        .prepare('SELECT id FROM credentials WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
        .get(credentialId, existing.team_id);
      if (!stillThere) throw notFoundError('凭据不存在或无权访问');

      deletedBindingCount = (
        this.appDb.db
          .prepare('SELECT COUNT(*) AS cnt FROM credential_bindings WHERE credential_id = ?')
          .get(credentialId) as { cnt: number }
      ).cnt;
      deletedGrantCount = (
        this.appDb.db
          .prepare(
            'SELECT COUNT(*) AS cnt FROM credential_grants WHERE credential_id = ? AND revoked_at IS NULL',
          )
          .get(credentialId) as { cnt: number }
      ).cnt;

      // 清理生效关联、撤销生效授权、中止进行中的轮换，但保留历史授权与轮换元数据用于合规追溯。
      this.appDb.db
        .prepare('DELETE FROM credential_bindings WHERE credential_id = ? AND team_id = ?')
        .run(credentialId, existing.team_id);
      this.appDb.db
        .prepare(
          `UPDATE credential_grants
           SET revoked_at = ?, revoked_by_user_id = ?
           WHERE credential_id = ? AND team_id = ? AND revoked_at IS NULL`,
        )
        .run(now, ctx.user.id, credentialId, existing.team_id);
      this.appDb.db
        .prepare(
          `UPDATE credential_rotations
           SET status = 'cancelled', completed_at = ?
           WHERE credential_id = ? AND team_id = ? AND status = 'in_progress'`,
        )
        .run(now, credentialId, existing.team_id);

      // 永久清除密文载荷与主密钥引用，保留最小历史元数据与删除时间戳。
      this.appDb.db
        .prepare(
          `UPDATE credentials
           SET status = 'disabled',
               deleted_at = ?,
               payload_envelope_json = '',
               available_fields_json = '[]',
               master_key_id = '',
               updated_at = ?
           WHERE id = ? AND team_id = ?`,
        )
        .run(now, now, credentialId, existing.team_id);

      this.audit.record({
        requestId,
        teamId: existing.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '删除凭据',
        objectType: 'credential',
        objectId: credentialId,
        objectLabel: `${existing.name} (${existing.env_name}) · 清除密文 / 清理关联 ${deletedBindingCount} / 撤销授权 ${deletedGrantCount}`,
        result: 'success',
      });
    });

    return { ok: true, deletedBindingCount, deletedGrantCount };
  }

  addBinding(
    ctx: AuthContext,
    credentialId: string,
    input: CredentialBindingInput,
    requestId: string,
  ): CredentialSummaryDto {
    const cred = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.env_id, c.name, e.is_production
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.id = ? AND c.deleted_at IS NULL`,
      )
      .get(credentialId) as
      | { id: string; team_id: string; env_id: string; name: string; is_production: number }
      | undefined;
    if (!cred) throw notFoundError('凭据不存在或无权访问');
    this.identity.requireTeamRole(ctx, cred.team_id, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const se = this.appDb.db
      .prepare(
        `SELECT se.id, se.env_id, s.name AS service_name, e.name AS env_name, e.is_production
         FROM service_environments se
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE se.id = ? AND se.team_id = ? AND s.archived_at IS NULL`,
      )
      .get(input.serviceEnvId, cred.team_id) as
      | { id: string; env_id: string; service_name: string; env_name: string; is_production: number }
      | undefined;

    if (!se || se.is_production !== cred.is_production) {
      throw badRequestError(
        '生产环境与非生产环境凭据必须隔离；非生产凭据可在同团队的开发、测试、通用等非生产环境间共享关联',
        'CROSS_ENV_BINDING_FORBIDDEN',
      );
    }

    const dup = this.appDb.db
      .prepare('SELECT id FROM credential_bindings WHERE credential_id = ? AND service_env_id = ?')
      .get(cred.id, se.id);
    if (dup) throw conflictError('该服务环境已关联此凭据', 'BINDING_EXISTS');

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO credential_bindings (id, team_id, env_id, credential_id, service_env_id, usage_note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(generateId('bnd'), cred.team_id, se.env_id, cred.id, se.id, input.usageNote, now);

      this.audit.record({
        requestId,
        teamId: cred.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '关联凭据',
        objectType: 'credential',
        objectId: cred.id,
        objectLabel: `${cred.name} -> ${se.service_name} (${se.env_name})`,
        result: 'success',
      });
    });

    return this.getCredentialSummary(ctx, cred.id);
  }

  addBindingsBatch(
    ctx: AuthContext,
    credentialId: string,
    input: BatchCredentialBindingsInput,
    requestId: string,
  ): { summary: CredentialSummaryDto; addedCount: number; skippedCount: number } {
    const cred = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.env_id, c.name, e.is_production
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.id = ? AND c.deleted_at IS NULL`,
      )
      .get(credentialId) as
      | { id: string; team_id: string; env_id: string; name: string; is_production: number }
      | undefined;
    if (!cred) throw notFoundError('凭据不存在或无权访问');
    this.identity.requireTeamRole(ctx, cred.team_id, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const uniqueSeIds = Array.from(new Set(input.serviceEnvIds));
    const targets: Array<{ id: string; env_id: string; service_name: string; env_name: string }> = [];
    for (const seId of uniqueSeIds) {
      const se = this.appDb.db
        .prepare(
          `SELECT se.id, se.env_id, s.name AS service_name, e.name AS env_name, e.is_production
           FROM service_environments se
           JOIN services s ON s.id = se.service_id
           JOIN environments e ON e.id = se.env_id
           WHERE se.id = ? AND se.team_id = ? AND s.archived_at IS NULL`,
        )
        .get(seId, cred.team_id) as
        | { id: string; env_id: string; service_name: string; env_name: string; is_production: number }
        | undefined;
      if (!se || se.is_production !== cred.is_production) {
        throw badRequestError(
          '生产环境与非生产环境凭据必须隔离；非生产凭据可在同团队的开发、测试、通用等非生产环境间共享关联',
          'CROSS_ENV_BINDING_FORBIDDEN',
        );
      }
      targets.push({ id: se.id, env_id: se.env_id, service_name: se.service_name, env_name: se.env_name });
    }

    const now = Date.now();
    let addedCount = 0;
    let skippedCount = 0;
    this.appDb.transaction(() => {
      const checkStmt = this.appDb.db.prepare(
        'SELECT id FROM credential_bindings WHERE credential_id = ? AND service_env_id = ?',
      );
      const insertStmt = this.appDb.db.prepare(
        `INSERT INTO credential_bindings (id, team_id, env_id, credential_id, service_env_id, usage_note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const addedLabels: string[] = [];
      for (const t of targets) {
        if (checkStmt.get(cred.id, t.id)) {
          skippedCount++;
          continue;
        }
        insertStmt.run(generateId('bnd'), cred.team_id, t.env_id, cred.id, t.id, input.usageNote, now);
        addedCount++;
        addedLabels.push(`${t.service_name} (${t.env_name})`);
      }

      if (addedCount > 0) {
        this.audit.record({
          requestId,
          teamId: cred.team_id,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '关联凭据',
          objectType: 'credential',
          objectId: cred.id,
          objectLabel: `${cred.name} -> ${addedLabels.slice(0, 3).join('、')}${addedLabels.length > 3 ? ` 等 ${addedLabels.length} 项` : ''}`,
          result: 'success',
        });
      }
    });

    return {
      summary: this.getCredentialSummary(ctx, cred.id),
      addedCount,
      skippedCount,
    };
  }

  removeBinding(
    ctx: AuthContext,
    credentialId: string,
    bindingId: string,
    requestId: string,
  ): { summary: CredentialSummaryDto; lastBindingRemovedWarning: boolean } {
    const cred = this.appDb.db
      .prepare('SELECT id, team_id, name FROM credentials WHERE id = ? AND deleted_at IS NULL')
      .get(credentialId) as { id: string; team_id: string; name: string } | undefined;
    if (!cred) throw notFoundError('凭据不存在或无权访问');
    this.identity.requireTeamRole(ctx, cred.team_id, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const binding = this.appDb.db
      .prepare('SELECT id FROM credential_bindings WHERE id = ? AND credential_id = ?')
      .get(bindingId, cred.id);
    if (!binding) throw notFoundError('关联记录不存在');

    this.appDb.transaction(() => {
      this.appDb.db.prepare('DELETE FROM credential_bindings WHERE id = ?').run(bindingId);
      this.audit.record({
        requestId,
        teamId: cred.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '解除凭据关联',
        objectType: 'credential',
        objectId: cred.id,
        objectLabel: cred.name,
        result: 'success',
      });
    });

    const remaining = (
      this.appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM credential_bindings WHERE credential_id = ?')
        .get(cred.id) as { cnt: number }
    ).cnt;

    return {
      summary: this.getCredentialSummary(ctx, cred.id),
      lastBindingRemovedWarning: remaining === 0,
    };
  }

  listGrants(ctx: AuthContext, teamId: string, membershipId?: string): GrantDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const isGrantManager = team.roles.includes('grant_manager');
    const targetMembershipId = membershipId ?? (isGrantManager ? undefined : team.membershipId);

    if (!isGrantManager && targetMembershipId !== team.membershipId) {
      throw forbiddenError('仅团队授权负责人或本人可查看授权明细');
    }

    const now = Date.now();
    const clauses = [
      'g.team_id = ?',
      'c.deleted_at IS NULL',
      'g.revoked_at IS NULL',
      '(g.expires_at IS NULL OR g.expires_at > ?)',
    ];
    const params: (string | number)[] = [teamId, now];
    if (targetMembershipId) {
      clauses.push('g.membership_id = ?');
      params.push(targetMembershipId);
    }

    const rows = this.appDb.db
      .prepare(
        `SELECT g.id, g.team_id, g.credential_id, c.name AS credential_name, c.kind AS credential_kind,
                c.current_version AS credential_version, e.name AS env_name, e.is_production,
                g.membership_id, u.display_name AS member_display_name, g.action, g.expires_at,
                gu.display_name AS granted_by_display_name, g.created_at, g.revoked_at
         FROM credential_grants g
         JOIN credentials c ON c.id = g.credential_id
         JOIN environments e ON e.id = c.env_id
         JOIN team_memberships m ON m.id = g.membership_id AND m.status = 'active'
         JOIN users u ON u.id = m.user_id
         JOIN team_memberships gm ON gm.id = g.granted_by_membership_id
         JOIN users gu ON gu.id = gm.user_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY g.created_at DESC`,
      )
      .all(...params) as Array<{
      id: string;
      team_id: string;
      credential_id: string;
      credential_name: string;
      credential_kind: CredentialKind;
      credential_version: number;
      env_name: string;
      is_production: number;
      membership_id: string;
      member_display_name: string;
      action: GrantAction;
      expires_at: number | null;
      granted_by_display_name: string;
      created_at: number;
      revoked_at: number | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      credentialId: r.credential_id,
      credentialName: r.credential_name,
      credentialKind: r.credential_kind,
      credentialVersion: r.credential_version,
      envName: r.env_name,
      isProduction: r.is_production === 1,
      membershipId: r.membership_id,
      memberDisplayName: r.member_display_name,
      action: r.action,
      expiresAt: r.expires_at,
      grantedByDisplayName: r.granted_by_display_name,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
    }));
  }

  createGrant(
    ctx: AuthContext,
    credentialId: string,
    input: CreateGrantRequest,
    requestId: string,
  ): GrantDto {
    const cred = this.appDb.db
      .prepare(
        `SELECT c.id, c.team_id, c.name, c.kind, c.current_version, e.name AS env_name, e.is_production
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.id = ? AND c.deleted_at IS NULL`,
      )
      .get(credentialId) as
      | {
          id: string;
          team_id: string;
          name: string;
          kind: CredentialKind;
          current_version: number;
          env_name: string;
          is_production: number;
        }
      | undefined;
    if (!cred) throw notFoundError('凭据不存在或无权访问');

    const actorTeam = this.identity.requireTeamRole(ctx, cred.team_id, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const target = this.appDb.db
      .prepare(
        `SELECT m.id, m.user_id, u.display_name, u.status AS user_status
         FROM team_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.id = ? AND m.team_id = ? AND m.status = 'active'`,
      )
      .get(input.membershipId, cred.team_id) as
      | { id: string; user_id: string; display_name: string; user_status: string }
      | undefined;
    if (!target || target.user_status !== 'active') {
      throw badRequestError('目标成员不存在或账号未激活', 'INVALID_TARGET_MEMBER');
    }

    // Strict anti-self-grant rule (docs/security.md Section 2)
    if (target.user_id === ctx.user.id) {
      this.audit.recordBestEffort({
        requestId,
        teamId: cred.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: input.action === 'reveal' ? '授予取用权' : '授予更新权',
        objectType: 'credential',
        objectId: cred.id,
        objectLabel: cred.name,
        result: 'denied',
        reasonCode: 'SELF_GRANT_FORBIDDEN',
      });
      throw forbiddenError('授权负责人不能给自己授予取用权或更新权，请联系另一位授权负责人', 'SELF_GRANT_FORBIDDEN');
    }

    const now = Date.now();
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt <= now) {
      throw badRequestError('授权有效期必须晚于当前时间', 'INVALID_EXPIRY');
    }

    const grantId = generateId('grt');
    this.appDb.transaction(() => {
      // Preserve history by revoking prior active grant for the same (cred, member, action)
      this.appDb.db
        .prepare(
          `UPDATE credential_grants
           SET revoked_at = ?, revoked_by_user_id = ?
           WHERE credential_id = ? AND membership_id = ? AND action = ? AND revoked_at IS NULL`,
        )
        .run(now, ctx.user.id, cred.id, target.id, input.action);

      this.appDb.db
        .prepare(
          `INSERT INTO credential_grants (
             id, team_id, credential_id, membership_id, action, expires_at,
             granted_by_membership_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          grantId,
          cred.team_id,
          cred.id,
          target.id,
          input.action,
          input.expiresAt ?? null,
          actorTeam.membershipId,
          now,
        );

      this.audit.record({
        requestId,
        teamId: cred.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: input.action === 'reveal' ? '授予取用权' : '授予更新权',
        objectType: 'credential',
        objectId: cred.id,
        objectLabel: `${target.display_name} · ${cred.name}`,
        result: 'success',
      });
    });

    return {
      id: grantId,
      teamId: cred.team_id,
      credentialId: cred.id,
      credentialName: cred.name,
      credentialKind: cred.kind,
      credentialVersion: cred.current_version,
      envName: cred.env_name,
      isProduction: cred.is_production === 1,
      membershipId: target.id,
      memberDisplayName: target.display_name,
      action: input.action,
      expiresAt: input.expiresAt ?? null,
      grantedByDisplayName: ctx.user.display_name,
      createdAt: now,
      revokedAt: null,
    };
  }

  batchGrantCredentials(
    ctx: AuthContext,
    teamId: string,
    input: BatchCreateGrantsRequest,
    requestId: string,
  ): { grants: GrantDto[]; count: number } {
    const actorTeam = this.identity.requireTeamRole(ctx, teamId, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const target = this.appDb.db
      .prepare(
        `SELECT m.id, m.user_id, u.display_name, u.status AS user_status
         FROM team_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.id = ? AND m.team_id = ? AND m.status = 'active'`,
      )
      .get(input.membershipId, teamId) as
      | { id: string; user_id: string; display_name: string; user_status: string }
      | undefined;
    if (!target || target.user_status !== 'active') {
      throw badRequestError('目标成员不存在或账号未激活', 'INVALID_TARGET_MEMBER');
    }

    if (target.user_id === ctx.user.id) {
      this.audit.recordBestEffort({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: input.action === 'reveal' ? '授予取用权' : '授予更新权',
        objectType: 'credential',
        objectId: input.credentialIds[0] ?? null,
        objectLabel: `${target.display_name}（批量 ${input.credentialIds.length} 条）`,
        result: 'denied',
        reasonCode: 'SELF_GRANT_FORBIDDEN',
      });
      throw forbiddenError(
        '授权负责人不能给自己授予取用权或更新权，请联系另一位授权负责人',
        'SELF_GRANT_FORBIDDEN',
      );
    }

    const now = Date.now();
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt <= now) {
      throw badRequestError('授权有效期必须晚于当前时间', 'INVALID_EXPIRY');
    }

    const uniqueCredIds = Array.from(new Set(input.credentialIds));
    const creds: Array<{
      id: string;
      team_id: string;
      name: string;
      kind: CredentialKind;
      current_version: number;
      env_name: string;
      is_production: number;
    }> = [];

    const selectCredStmt = this.appDb.db.prepare(
      `SELECT c.id, c.team_id, c.name, c.kind, c.current_version,
              e.name AS env_name, e.is_production
       FROM credentials c
       JOIN environments e ON e.id = c.env_id
       WHERE c.id = ? AND c.team_id = ? AND c.deleted_at IS NULL`,
    );
    for (const cid of uniqueCredIds) {
      const row = selectCredStmt.get(cid, teamId) as (typeof creds)[number] | undefined;
      if (!row) {
        throw notFoundError('所选凭据中存在不属于当前团队或已删除的记录');
      }
      creds.push(row);
    }

    const grants: GrantDto[] = [];
    this.appDb.transaction(() => {
      const revokePrevStmt = this.appDb.db.prepare(
        `UPDATE credential_grants
         SET revoked_at = ?, revoked_by_user_id = ?
         WHERE credential_id = ? AND membership_id = ? AND action = ? AND revoked_at IS NULL`,
      );
      const insertStmt = this.appDb.db.prepare(
        `INSERT INTO credential_grants (
           id, team_id, credential_id, membership_id, action, expires_at,
           granted_by_membership_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const cred of creds) {
        const grantId = generateId('grt');
        revokePrevStmt.run(now, ctx.user.id, cred.id, target.id, input.action);
        insertStmt.run(
          grantId,
          teamId,
          cred.id,
          target.id,
          input.action,
          input.expiresAt ?? null,
          actorTeam.membershipId,
          now,
        );
        this.audit.record({
          requestId,
          teamId,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: input.action === 'reveal' ? '授予取用权' : '授予更新权',
          objectType: 'credential',
          objectId: cred.id,
          objectLabel: `${target.display_name} · ${cred.name}`,
          result: 'success',
        });
        grants.push({
          id: grantId,
          teamId,
          credentialId: cred.id,
          credentialName: cred.name,
          credentialKind: cred.kind,
          credentialVersion: cred.current_version,
          envName: cred.env_name,
          isProduction: cred.is_production === 1,
          membershipId: target.id,
          memberDisplayName: target.display_name,
          action: input.action,
          expiresAt: input.expiresAt ?? null,
          grantedByDisplayName: ctx.user.display_name,
          createdAt: now,
          revokedAt: null,
        });
      }
    });

    return { grants, count: grants.length };
  }

  revokeGrant(ctx: AuthContext, grantId: string, requestId: string): void {
    const grant = this.appDb.db
      .prepare(
        `SELECT g.id, g.team_id, g.credential_id, g.action, g.revoked_at,
                c.name AS cred_name, m.user_id AS target_user_id, u.display_name AS target_name
         FROM credential_grants g
         JOIN credentials c ON c.id = g.credential_id
         JOIN team_memberships m ON m.id = g.membership_id
         JOIN users u ON u.id = m.user_id
         WHERE g.id = ?`,
      )
      .get(grantId) as
      | {
          id: string;
          team_id: string;
          credential_id: string;
          action: GrantAction;
          revoked_at: number | null;
          cred_name: string;
          target_user_id: string;
          target_name: string;
        }
      | undefined;

    if (!grant || grant.revoked_at !== null) throw notFoundError('授权不存在或已撤销');
    this.identity.requireTeamRole(ctx, grant.team_id, ['grant_manager']);
    this.identity.ensureRecentStepUp(ctx);

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE credential_grants SET revoked_at = ?, revoked_by_user_id = ? WHERE id = ?')
        .run(now, ctx.user.id, grantId);

      this.audit.record({
        requestId,
        teamId: grant.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: grant.action === 'reveal' ? '撤销取用权' : '撤销更新权',
        objectType: 'credential',
        objectId: grant.credential_id,
        objectLabel: `${grant.target_name} · ${grant.cred_name}`,
        result: 'success',
      });
    });
  }

  /**
   * Single-field credential reveal.
   * Implements docs/security.md Section 2 & 4 atomically:
   * 1. Pre-check recent step-up outside transaction.
   * 2. Inside BEGIN IMMEDIATE short write transaction:
   *    re-check account, session, membership, optional binding, credential status/expiry, reveal grant;
   *    decrypt only after all checks pass;
   *    commit audit record BEFORE returning plaintext.
   * 3. If DB is readonly or audit commit fails -> fail closed, ZERO plaintext returned.
   */
  private executeRevealTransaction(
    ctx: AuthContext,
    credentialId: string,
    input: { intent: 'view' | 'copy'; serviceEnvId?: string; field?: RevealField },
    requestId: string,
  ): { credentialId: string; payloadMap: Record<string, string>; version: number; autoHideSeconds: number } {
    const requireStepUp = this.config.requireStepUpForReveal;
    if (requireStepUp) {
      this.identity.ensureRecentStepUp(ctx);
    } else {
      this.identity.ensureTotpActivatedForSensitiveAction(ctx);
    }
    const actionLabel = input.intent === 'copy' ? '复制凭据' : '查看凭据';

    let resultData: {
      credentialId: string;
      payloadMap: Record<string, string>;
      version: number;
      autoHideSeconds: number;
    } | null = null;
    let rejection: AppHttpError | null = null;

    try {
      this.appDb.transaction(() => {
        const now = Date.now();

        // 1. Re-verify active user and valid non-revoked session (and step-up window if enabled by policy)
        const sessionCheck = this.appDb.db
          .prepare(
            `SELECT u.status AS user_status, u.totp_enabled, s.revoked_at, s.verified_until, s.expires_at
             FROM sessions s JOIN users u ON u.id = s.user_id
             WHERE s.id = ? AND u.id = ?`,
          )
          .get(ctx.session.id, ctx.user.id) as
          | {
              user_status: string;
              totp_enabled: number;
              revoked_at: number | null;
              verified_until: number | null;
              expires_at: number;
            }
          | undefined;

        const stepUpInvalid =
          requireStepUp && (!sessionCheck?.verified_until || sessionCheck.verified_until <= now);

        if (
          !sessionCheck ||
          sessionCheck.user_status !== 'active' ||
          sessionCheck.revoked_at !== null ||
          sessionCheck.expires_at <= now ||
          stepUpInvalid
        ) {
          this.audit.record({
            requestId,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: credentialId,
            result: 'denied',
            reasonCode: 'SESSION_OR_STEP_UP_INVALID',
          });
          rejection = forbiddenError('会话或二次验证已失效，请重新验证', 'STEP_UP_REQUIRED');
          return;
        }

        // 2. Load credential
        const cred = this.appDb.db
          .prepare(
            `SELECT c.id, c.team_id, c.env_id, e.is_production, c.name, c.status, c.expires_at, c.current_version, c.payload_envelope_json
             FROM credentials c
             JOIN environments e ON e.id = c.env_id
             WHERE c.id = ? AND c.deleted_at IS NULL`,
          )
          .get(credentialId) as
          | {
              id: string;
              team_id: string;
              env_id: string;
              is_production: number;
              name: string;
              status: CredentialStatus;
              expires_at: number | null;
              current_version: number;
              payload_envelope_json: string;
            }
          | undefined;

        if (!cred) {
          this.audit.record({
            requestId,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: credentialId,
            result: 'denied',
            reasonCode: 'CREDENTIAL_NOT_FOUND',
          });
          rejection = notFoundError('凭据不存在或无权访问');
          return;
        }

        // 3. Re-verify active team membership
        const membership = this.appDb.db
          .prepare(
            `SELECT id FROM team_memberships
             WHERE team_id = ? AND user_id = ? AND status = 'active'`,
          )
          .get(cred.team_id, ctx.user.id) as { id: string } | undefined;

        if (!membership) {
          this.audit.record({
            requestId,
            teamId: cred.team_id,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: cred.id,
            objectLabel: cred.name,
            result: 'denied',
            reasonCode: 'NOT_TEAM_MEMBER',
          });
          rejection = notFoundError('凭据不存在或无权访问');
          return;
        }

        // 4. Optional service-env binding check when triggered from Service Detail page
        if (input.serviceEnvId) {
          const validBinding = this.appDb.db
            .prepare(
              `SELECT 1 FROM credential_bindings b
               JOIN service_environments se ON se.id = b.service_env_id
               JOIN environments se_env ON se_env.id = se.env_id
               JOIN services s ON s.id = se.service_id
               WHERE b.credential_id = ? AND b.service_env_id = ?
                 AND b.team_id = ? AND se.team_id = ?
                 AND se_env.is_production = ? AND s.archived_at IS NULL`,
            )
            .get(cred.id, input.serviceEnvId, cred.team_id, cred.team_id, cred.is_production);
          if (!validBinding) {
            this.audit.record({
              requestId,
              teamId: cred.team_id,
              actorUserId: ctx.user.id,
              actorDisplayName: ctx.user.display_name,
              action: actionLabel,
              objectType: 'credential',
              objectId: cred.id,
              objectLabel: cred.name,
              result: 'denied',
              reasonCode: 'INVALID_SERVICE_ENV_BINDING',
            });
            rejection = notFoundError('凭据与当前服务环境的关联已失效');
            return;
          }
        }

        // 5. Re-verify active reveal grant
        const grant = this.appDb.db
          .prepare(
            `SELECT id FROM credential_grants
             WHERE credential_id = ? AND membership_id = ? AND action = 'reveal'
               AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
             LIMIT 1`,
          )
          .get(cred.id, membership.id, now) as { id: string } | undefined;

        if (!grant) {
          this.audit.record({
            requestId,
            teamId: cred.team_id,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: cred.id,
            objectLabel: cred.name,
            result: 'denied',
            reasonCode: 'NO_ACTIVE_REVEAL_GRANT',
          });
          rejection = notFoundError('凭据不存在或无权访问');
          return;
        }

        // 6. Verify credential active & not expired
        if (cred.status !== 'active') {
          this.audit.record({
            requestId,
            teamId: cred.team_id,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: cred.id,
            objectLabel: cred.name,
            result: 'denied',
            reasonCode: 'CREDENTIAL_DISABLED',
          });
          rejection = forbiddenError('该凭据已停用，无法取用', 'CREDENTIAL_DISABLED');
          return;
        }

        if (cred.expires_at !== null && cred.expires_at <= now) {
          this.audit.record({
            requestId,
            teamId: cred.team_id,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: cred.id,
            objectLabel: cred.name,
            result: 'denied',
            reasonCode: 'CREDENTIAL_EXPIRED',
          });
          rejection = forbiddenError('该凭据已过期，请由授权更新人完成轮换后再取用', 'CREDENTIAL_EXPIRED');
          return;
        }

        // 7. Decrypt and verify integrity
        const envelope = JSON.parse(cred.payload_envelope_json) as EncryptedEnvelope;
        let payloadMap: Record<string, string>;
        try {
          const decrypted = decryptEnvelope(
            this.keyRing,
            {
              formatVersion: 1,
              purpose: 'credential_payload',
              scopeId: cred.team_id,
              objectId: cred.id,
              recordVersion: cred.current_version,
            },
            envelope,
          );
          payloadMap = JSON.parse(decrypted) as Record<string, string>;
        } catch {
          this.audit.record({
            requestId,
            teamId: cred.team_id,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: cred.id,
            objectLabel: cred.name,
            result: 'error',
            reasonCode: 'DECRYPT_INTEGRITY_FAILED',
          });
          rejection = new AppHttpError(500, 'DECRYPT_FAILED', '凭据密文完整性校验失败，已拒绝返回');
          return;
        }

        if (input.field && typeof payloadMap[input.field] !== 'string') {
          this.audit.record({
            requestId,
            teamId: cred.team_id,
            actorUserId: ctx.user.id,
            actorDisplayName: ctx.user.display_name,
            action: actionLabel,
            objectType: 'credential',
            objectId: cred.id,
            objectLabel: `${cred.name} · ${input.field}`,
            result: 'denied',
            reasonCode: 'FIELD_NOT_AVAILABLE',
          });
          rejection = badRequestError('该凭据不包含所请求的字段', 'FIELD_NOT_AVAILABLE');
          return;
        }

        // 8. Commit audit record INSIDE the same transaction BEFORE returning plaintext
        const fieldSuffix = input.field ?? Object.keys(payloadMap).join('+');
        this.audit.record({
          requestId,
          teamId: cred.team_id,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: actionLabel,
          objectType: 'credential',
          objectId: cred.id,
          objectLabel: `${cred.name} · v${cred.current_version} · ${fieldSuffix}`,
          result: 'success',
        });

        resultData = {
          credentialId: cred.id,
          payloadMap,
          version: cred.current_version,
          autoHideSeconds: this.config.revealAutoHideSeconds,
        };
      });
    } catch (err) {
      if (err instanceof AppHttpError) throw err;
      // Fail closed on any DB/audit write error: log payload-free alert and never return plaintext
      process.stderr.write(
        `[AUDIT_CRITICAL_FAILURE] requestId=${requestId} action=${actionLabel} credentialId=${credentialId}\n`,
      );
      throw new AppHttpError(
        503,
        'AUDIT_STORAGE_UNAVAILABLE',
        '审计写入失败，出于安全策略已中止凭据取用，请通知运维人员检查数据库状态',
      );
    }

    if (rejection) throw rejection;
    if (!resultData) {
      throw new AppHttpError(500, 'REVEAL_ABORTED', '凭据取用未完成');
    }
    return resultData;
  }

  revealCredentialField(
    ctx: AuthContext,
    credentialId: string,
    input: RevealCredentialRequest,
    requestId: string,
  ): RevealCredentialResponse {
    const res = this.executeRevealTransaction(ctx, credentialId, input, requestId);
    return {
      credentialId: res.credentialId,
      field: input.field,
      value: res.payloadMap[input.field]!,
      version: res.version,
      autoHideSeconds: res.autoHideSeconds,
    };
  }

  revealCredentialBundle(
    ctx: AuthContext,
    credentialId: string,
    input: RevealCredentialBundleRequest,
    requestId: string,
  ): RevealCredentialBundleResponse {
    const res = this.executeRevealTransaction(ctx, credentialId, input, requestId);
    return {
      credentialId: res.credentialId,
      fields: res.payloadMap,
      version: res.version,
      autoHideSeconds: res.autoHideSeconds,
    };
  }

  updateCredentialValue(
    ctx: AuthContext,
    credentialId: string,
    input: UpdateCredentialValueRequest,
    requestId: string,
  ): CredentialSummaryDto {
    this.identity.ensureRecentStepUp(ctx);

    let rejection: AppHttpError | null = null;

    this.appDb.transaction(() => {
      const now = Date.now();
      const cred = this.appDb.db
        .prepare(
          'SELECT id, team_id, name, kind, status, expires_at, current_version FROM credentials WHERE id = ? AND deleted_at IS NULL',
        )
        .get(credentialId) as
        | {
            id: string;
            team_id: string;
            name: string;
            kind: CredentialKind;
            status: CredentialStatus;
            expires_at: number | null;
            current_version: number;
          }
        | undefined;

      if (!cred) {
        rejection = notFoundError('凭据不存在或无权访问');
        return;
      }

      const membership = this.appDb.db
        .prepare(
          "SELECT id FROM team_memberships WHERE team_id = ? AND user_id = ? AND status = 'active'",
        )
        .get(cred.team_id, ctx.user.id) as { id: string } | undefined;

      if (!membership) {
        rejection = notFoundError('凭据不存在或无权访问');
        return;
      }

      // Update grant checked independently; allowed even when credential is expired (docs/security.md Section 2)
      const grant = this.appDb.db
        .prepare(
          `SELECT id FROM credential_grants
           WHERE credential_id = ? AND membership_id = ? AND action = 'update'
             AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           LIMIT 1`,
        )
        .get(cred.id, membership.id, now);

      if (!grant) {
        this.audit.record({
          requestId,
          teamId: cred.team_id,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '更新凭据',
          objectType: 'credential',
          objectId: cred.id,
          objectLabel: cred.name,
          result: 'denied',
          reasonCode: 'NO_ACTIVE_UPDATE_GRANT',
        });
        rejection = forbiddenError('当前成员没有该凭据的更新权');
        return;
      }

      if (cred.status !== 'active') {
        rejection = forbiddenError('已停用凭据不能更新值，请先由授权负责人重新启用');
        return;
      }

      // Optimistic version concurrency control -> 409 Conflict without returning old value
      if (cred.current_version !== input.expectedVersion) {
        this.audit.record({
          requestId,
          teamId: cred.team_id,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '更新凭据',
          objectType: 'credential',
          objectId: cred.id,
          objectLabel: `${cred.name} (expected v${input.expectedVersion}, current v${cred.current_version})`,
          result: 'denied',
          reasonCode: 'VERSION_CONFLICT',
        });
        rejection = conflictError(
          `凭据版本已变更（当前为 v${cred.current_version}），请刷新核对后再提交新值`,
          'VERSION_CONFLICT',
        );
        return;
      }

      const { clean, fields } = validateAndCleanPayload(cred.kind, input.payload);
      const nextVersion = cred.current_version + 1;
      const newEnvelope = encryptEnvelope(
        this.keyRing,
        {
          formatVersion: 1,
          purpose: 'credential_payload',
          scopeId: cred.team_id,
          objectId: cred.id,
          recordVersion: nextVersion,
        },
        JSON.stringify(clean),
      );

      const updated = this.appDb.db
        .prepare(
          `UPDATE credentials
           SET current_version = ?, available_fields_json = ?, payload_envelope_json = ?,
               master_key_id = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND current_version = ?`,
        )
        .run(
          nextVersion,
          JSON.stringify(fields),
          JSON.stringify(newEnvelope),
          newEnvelope.mk,
          input.expiresAt !== undefined ? input.expiresAt : cred.expires_at,
          now,
          cred.id,
          input.expectedVersion,
        );

      if (updated.changes !== 1) {
        rejection = conflictError('发生并发更新冲突，请刷新后重试', 'VERSION_CONFLICT');
        return;
      }

      this.audit.record({
        requestId,
        teamId: cred.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新凭据',
        objectType: 'credential',
        objectId: cred.id,
        objectLabel: `${cred.name} · v${nextVersion}`,
        result: 'success',
      });
    });

    if (rejection) throw rejection;
    return this.getCredentialSummary(ctx, credentialId);
  }

  private ensureCanRotateCredential(ctx: AuthContext, credentialId: string): {
    credId: string;
    teamId: string;
    credName: string;
  } {
    const cred = this.appDb.db
      .prepare('SELECT id, team_id, name FROM credentials WHERE id = ? AND deleted_at IS NULL')
      .get(credentialId) as { id: string; team_id: string; name: string } | undefined;
    if (!cred) throw notFoundError('凭据不存在或无权访问');
    const team = this.identity.getTeamMembership(ctx, cred.team_id);
    const isManager = team.roles.includes('grant_manager');
    const now = Date.now();
    const hasUpdate = Boolean(
      this.appDb.db
        .prepare(
          `SELECT 1 FROM credential_grants
           WHERE credential_id = ? AND membership_id = ? AND action = 'update'
             AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(cred.id, team.membershipId, now),
    );
    if (!isManager && !hasUpdate) {
      throw notFoundError('凭据不存在或无权访问');
    }
    return { credId: cred.id, teamId: cred.team_id, credName: cred.name };
  }

  private buildRotationDto(rotId: string): RotationDto {
    const rot = this.appDb.db
      .prepare(
        `SELECT r.*, c.name AS cred_name, u.display_name AS started_by_name
         FROM credential_rotations r
         JOIN credentials c ON c.id = r.credential_id
         JOIN users u ON u.id = r.started_by_user_id
         WHERE r.id = ?`,
      )
      .get(rotId) as {
      id: string;
      credential_id: string;
      cred_name: string;
      status: RotationStatus;
      note: string;
      started_by_name: string;
      old_value_revoked_confirmed: number;
      snapshot_binding_ids_json: string;
      created_at: number;
      completed_at: number | null;
    };

    const targets = this.appDb.db
      .prepare(
        `SELECT t.id, t.service_env_id, t.service_name_snapshot, t.env_name_snapshot,
                t.status, t.note, u.display_name AS updated_by_name, t.updated_at
         FROM credential_rotation_targets t
         LEFT JOIN users u ON u.id = t.updated_by_user_id
         WHERE t.rotation_id = ?
         ORDER BY t.service_name_snapshot ASC`,
      )
      .all(rotId) as Array<{
      id: string;
      service_env_id: string;
      service_name_snapshot: string;
      env_name_snapshot: string;
      status: RotationTargetStatus;
      note: string;
      updated_by_name: string | null;
      updated_at: number;
    }>;

    const currentBindings = (
      this.appDb.db
        .prepare('SELECT service_env_id FROM credential_bindings WHERE credential_id = ? ORDER BY service_env_id')
        .all(rot.credential_id) as Array<{ service_env_id: string }>
    ).map((r) => r.service_env_id);
    const snapshotBindings = (JSON.parse(rot.snapshot_binding_ids_json) as string[]).slice().sort();
    const bindingsChangedWarning =
      rot.status === 'in_progress' &&
      JSON.stringify(currentBindings) !== JSON.stringify(snapshotBindings);

    return {
      id: rot.id,
      credentialId: rot.credential_id,
      credentialName: rot.cred_name,
      status: rot.status,
      note: rot.note,
      startedByDisplayName: rot.started_by_name,
      oldValueRevokedConfirmed: rot.old_value_revoked_confirmed === 1,
      bindingsChangedWarning,
      createdAt: rot.created_at,
      completedAt: rot.completed_at,
      targets: targets.map((t) => ({
        id: t.id,
        serviceEnvId: t.service_env_id,
        serviceName: t.service_name_snapshot,
        envName: t.env_name_snapshot,
        status: t.status,
        note: t.note,
        updatedByDisplayName: t.updated_by_name,
        updatedAt: t.updated_at,
      })),
    };
  }

  createRotation(
    ctx: AuthContext,
    credentialId: string,
    input: CreateRotationRequest,
    requestId: string,
  ): RotationDto {
    const { credId, teamId, credName } = this.ensureCanRotateCredential(ctx, credentialId);

    const existingOpen = this.appDb.db
      .prepare("SELECT id FROM credential_rotations WHERE credential_id = ? AND status = 'in_progress'")
      .get(credId);
    if (existingOpen) {
      throw conflictError('该凭据已有进行中的轮换任务', 'ROTATION_IN_PROGRESS');
    }

    const bindings = this.appDb.db
      .prepare(
        `SELECT b.service_env_id, s.name AS service_name, e.name AS env_name
         FROM credential_bindings b
         JOIN service_environments se ON se.id = b.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE b.credential_id = ? AND s.archived_at IS NULL
         ORDER BY s.name ASC`,
      )
      .all(credId) as Array<{ service_env_id: string; service_name: string; env_name: string }>;

    const rotId = generateId('rot');
    const now = Date.now();
    const snapshotIds = bindings.map((b) => b.service_env_id).sort();

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO credential_rotations (
             id, team_id, credential_id, status, note, started_by_user_id,
             old_value_revoked_confirmed, snapshot_binding_ids_json, created_at
           ) VALUES (?, ?, ?, 'in_progress', ?, ?, 0, ?, ?)`,
        )
        .run(rotId, teamId, credId, input.note, ctx.user.id, JSON.stringify(snapshotIds), now);

      const targetStmt = this.appDb.db.prepare(
        `INSERT INTO credential_rotation_targets (
           id, rotation_id, service_env_id, service_name_snapshot, env_name_snapshot,
           status, note, updated_by_user_id, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', '', ?, ?)`,
      );
      for (const b of bindings) {
        targetStmt.run(generateId('rtg'), rotId, b.service_env_id, b.service_name, b.env_name, ctx.user.id, now);
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '发起密钥轮换',
        objectType: 'credential',
        objectId: credId,
        objectLabel: `${credName} (${bindings.length} 个使用方)`,
        result: 'success',
      });
    });

    return this.buildRotationDto(rotId);
  }

  listRotations(ctx: AuthContext, credentialId: string): RotationDto[] {
    // 有权查看凭据的成员可查看轮换清单；若其为只读且受限于指定服务，仅展示可见服务的核验项。
    const summary = this.getCredentialSummary(ctx, credentialId);
    const team = this.identity.getTeamMembership(ctx, summary.teamId);
    const allowedServiceIds = summary.myPermissions.canUpdate
      ? null
      : this.getMemberAllowedServiceIds(summary.teamId, team.membershipId, team.roles);
    let allowedServiceEnvIds: Set<string> | null = null;
    if (allowedServiceIds) {
      const seRows = this.appDb.db
        .prepare('SELECT id, service_id FROM service_environments WHERE team_id = ?')
        .all(summary.teamId) as Array<{ id: string; service_id: string }>;
      allowedServiceEnvIds = new Set(
        seRows.filter((r) => allowedServiceIds.has(r.service_id)).map((r) => r.id),
      );
    }
    const rows = this.appDb.db
      .prepare('SELECT id FROM credential_rotations WHERE credential_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(credentialId) as Array<{ id: string }>;
    return rows.map((r) => {
      const dto = this.buildRotationDto(r.id);
      if (!allowedServiceEnvIds) return dto;
      return {
        ...dto,
        targets: dto.targets.filter((t) => allowedServiceEnvIds!.has(t.serviceEnvId)),
      };
    });
  }

  updateRotationTarget(
    ctx: AuthContext,
    rotationId: string,
    targetId: string,
    input: UpdateRotationTargetRequest,
    requestId: string,
  ): RotationDto {
    const rot = this.appDb.db
      .prepare("SELECT id, team_id, credential_id, status FROM credential_rotations WHERE id = ?")
      .get(rotationId) as
      | { id: string; team_id: string; credential_id: string; status: RotationStatus }
      | undefined;
    if (!rot) throw notFoundError('轮换任务不存在');
    const { credName } = this.ensureCanRotateCredential(ctx, rot.credential_id);
    if (rot.status !== 'in_progress') {
      throw badRequestError('该轮换任务已结束，不可修改');
    }

    const target = this.appDb.db
      .prepare('SELECT id, service_name_snapshot FROM credential_rotation_targets WHERE id = ? AND rotation_id = ?')
      .get(targetId, rotationId) as { id: string; service_name_snapshot: string } | undefined;
    if (!target) throw notFoundError('使用方核验项不存在');

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          'UPDATE credential_rotation_targets SET status = ?, note = COALESCE(?, note), updated_by_user_id = ?, updated_at = ? WHERE id = ?',
        )
        .run(input.status, input.note ?? null, ctx.user.id, now, targetId);

      this.audit.record({
        requestId,
        teamId: rot.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新轮换核验进度',
        objectType: 'credential',
        objectId: rot.credential_id,
        objectLabel: `${credName} · ${target.service_name_snapshot} -> ${input.status}`,
        result: 'success',
      });
    });

    return this.buildRotationDto(rotationId);
  }

  syncRotationBindings(
    ctx: AuthContext,
    rotationId: string,
    requestId: string,
  ): RotationDto {
    const rot = this.appDb.db
      .prepare('SELECT id, team_id, credential_id, status FROM credential_rotations WHERE id = ?')
      .get(rotationId) as
      | { id: string; team_id: string; credential_id: string; status: RotationStatus }
      | undefined;
    if (!rot || rot.status !== 'in_progress') throw notFoundError('进行中的轮换任务不存在');
    const { credName } = this.ensureCanRotateCredential(ctx, rot.credential_id);

    const liveBindings = this.appDb.db
      .prepare(
        `SELECT b.service_env_id, s.name AS service_name, e.name AS env_name
         FROM credential_bindings b
         JOIN service_environments se ON se.id = b.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE b.credential_id = ? AND s.archived_at IS NULL`,
      )
      .all(rot.credential_id) as Array<{ service_env_id: string; service_name: string; env_name: string }>;

    const now = Date.now();
    this.appDb.transaction(() => {
      const existingTargets = this.appDb.db
        .prepare(
          'SELECT id, service_env_id, env_name_snapshot, status FROM credential_rotation_targets WHERE rotation_id = ?',
        )
        .all(rotationId) as Array<{
        id: string;
        service_env_id: string;
        env_name_snapshot: string;
        status: RotationTargetStatus;
      }>;
      const existingBySe = new Map(existingTargets.map((t) => [t.service_env_id, t]));
      const liveSet = new Set(liveBindings.map((b) => b.service_env_id));

      for (const b of liveBindings) {
        const prev = existingBySe.get(b.service_env_id);
        if (!prev) {
          this.appDb.db
            .prepare(
              `INSERT INTO credential_rotation_targets (
                 id, rotation_id, service_env_id, service_name_snapshot, env_name_snapshot,
                 status, note, updated_by_user_id, updated_at
               ) VALUES (?, ?, ?, ?, ?, 'pending', '轮换期间新增关联，待核验', ?, ?)`,
            )
            .run(generateId('rtg'), rotationId, b.service_env_id, b.service_name, b.env_name, ctx.user.id, now);
        } else if (prev.status === 'reconfirm_required' || prev.env_name_snapshot !== b.env_name) {
          this.appDb.db
            .prepare(
              `UPDATE credential_rotation_targets
               SET service_name_snapshot = ?, env_name_snapshot = ?, status = 'pending',
                   note = '环境变更后已重新确认范围，待核验', updated_by_user_id = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(b.service_name, b.env_name, ctx.user.id, now, prev.id);
        }
      }
      for (const t of existingTargets) {
        if (!liveSet.has(t.service_env_id)) {
          this.appDb.db.prepare('DELETE FROM credential_rotation_targets WHERE id = ?').run(t.id);
        }
      }

      this.appDb.db
        .prepare('UPDATE credential_rotations SET snapshot_binding_ids_json = ? WHERE id = ?')
        .run(JSON.stringify(liveBindings.map((b) => b.service_env_id).sort()), rotationId);

      this.audit.record({
        requestId,
        teamId: rot.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '重新确认轮换使用方范围',
        objectType: 'credential',
        objectId: rot.credential_id,
        objectLabel: credName,
        result: 'success',
      });
    });

    return this.buildRotationDto(rotationId);
  }

  completeRotation(
    ctx: AuthContext,
    rotationId: string,
    requestId: string,
  ): RotationDto {
    const rot = this.appDb.db
      .prepare('SELECT id, team_id, credential_id, status FROM credential_rotations WHERE id = ?')
      .get(rotationId) as
      | { id: string; team_id: string; credential_id: string; status: RotationStatus }
      | undefined;
    if (!rot || rot.status !== 'in_progress') throw notFoundError('进行中的轮换任务不存在');
    const { credName } = this.ensureCanRotateCredential(ctx, rot.credential_id);

    const dto = this.buildRotationDto(rotationId);
    if (dto.bindingsChangedWarning) {
      throw badRequestError(
        '轮换期间关联服务范围发生了变化，请先重新确认使用方范围后再完成轮换',
        'BINDINGS_CHANGED_RECONFIRM_REQUIRED',
      );
    }
    const unverified = dto.targets.filter((t) => t.status !== 'verified');
    if (unverified.length > 0) {
      throw badRequestError(
        `尚有 ${unverified.length} 个使用方未验证通过，不能标记轮换完成`,
        'ROTATION_TARGETS_UNVERIFIED',
      );
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          "UPDATE credential_rotations SET status = 'completed', old_value_revoked_confirmed = 1, completed_at = ? WHERE id = ?",
        )
        .run(now, rotationId);

      this.audit.record({
        requestId,
        teamId: rot.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '完成密钥轮换',
        objectType: 'credential',
        objectId: rot.credential_id,
        objectLabel: `${credName} (旧值已撤销确认)`,
        result: 'success',
      });
    });

    return this.buildRotationDto(rotationId);
  }
}
