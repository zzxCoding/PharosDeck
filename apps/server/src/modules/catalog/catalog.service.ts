import {
  DEFAULT_SERVICE_GROUPS,
  isAbnormalStatus,
  type BatchOpenQuickLinksRequest,
  type BatchOpenQuickLinksResponse,
  type CommandIndexCredentialDto,
  type CommandIndexEntryDto,
  type CommandIndexResponse,
  type CommandIndexWorkspaceDto,
  type CreateEntryRequest,
  type CreateEnvironmentRequest,
  type CreateQuickLinkRequest,
  type CreateServiceGroupRequest,
  type CreateServiceRequest,
  type CreateWorkspaceRequest,
  type EntryDto,
  type EntryStatus,
  type EnvironmentDto,
  type MonitorSnapshot,
  type OpenEntryResponse,
  type OpenQuickLinkRequest,
  type OpenQuickLinkResponse,
  type OpenWorkspaceQuickLinksRequest,
  type OpenWorkspaceQuickLinksResponse,
  type OpenWorkspaceResponse,
  type QuickLinkParam,
  type ServiceDetailDto,
  type ServiceGroupDto,
  type ServiceQuickLinkDto,
  type ServiceSummaryDto,
  type TeamRole,
  type TeamSearchRequest,
  type UpdateEntryRequest,
  type UpdateQuickLinkRequest,
  type UpdateServiceGroupRequest,
  type UpdateServiceRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceChecklistItem,
  type WorkspaceDto,
  type WorkspaceEntryItemDto,
  type WorkspaceScope,
} from '@service-router/contracts';
import type { ServerConfig } from '../../config/index.js';
import { generateId } from '../../crypto/random.js';
import type { AppDatabase } from '../../db/database.js';
import {
  badRequestError,
  conflictError,
  forbiddenError,
  notFoundError,
} from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import type { AuthContext, IdentityService } from '../identity/identity.service.js';
import {
  renderQuickLinkTemplate,
  validateEntryUrl,
  validateQuickLinkTemplate,
} from './url-policy.js';
import { EntryMonitor } from './entry-monitor.js';
import type { HealthService } from './health.service.js';
import { resolveMemberServiceAccessScope } from './service-access.js';

interface RawEntryRow {
  id: string;
  team_id: string;
  service_env_id: string;
  service_id: string;
  service_name: string;
  service_group: string;
  service_icon: string;
  service_color: string;
  service_desc: string;
  owner_display_name: string | null;
  owner_color: string | null;
  env_id: string;
  env_name: string;
  is_production: number;
  label: string;
  url: string;
  host: string;
  icon: string;
  is_legacy_http: number;
  archived_at: number | null;
}

export class CatalogService {
  readonly monitor: EntryMonitor;

  constructor(
    private readonly appDb: AppDatabase,
    private readonly config: ServerConfig,
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
    private readonly health?: HealthService,
  ) {
    this.monitor = new EntryMonitor(appDb, config, undefined, health);
  }

  /**
   * 解析当前成员在指定团队内可访问的服务范围：
   * - 授权负责人与目录维护者始终拥有全部服务访问权；
   * - 普通成员默认 service_access_mode = 'all'，可按需收窄为 'selected' 白名单。
   */
  getMemberServiceAccessScope(
    teamId: string,
    membershipId: string,
    roles: TeamRole[],
  ): { unrestricted: true } | { unrestricted: false; allowedServiceIds: Set<string> } {
    return resolveMemberServiceAccessScope(this.appDb, teamId, membershipId, roles);
  }

  listEnvironments(ctx: AuthContext, teamId: string): EnvironmentDto[] {
    this.identity.getTeamMembership(ctx, teamId);
    const rows = this.appDb.db
      .prepare(
        `SELECT id, team_id, name, is_production, is_general, sort_order
         FROM environments WHERE team_id = ? ORDER BY sort_order ASC, created_at ASC`,
      )
      .all(teamId) as Array<{
      id: string;
      team_id: string;
      name: string;
      is_production: number;
      is_general: number;
      sort_order: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      name: r.name,
      isProduction: r.is_production === 1,
      isGeneral: r.is_general === 1,
      sortOrder: r.sort_order,
    }));
  }

  createEnvironment(
    ctx: AuthContext,
    teamId: string,
    input: CreateEnvironmentRequest,
    requestId: string,
  ): EnvironmentDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const name = input.name.trim();
    const exists = this.appDb.db
      .prepare('SELECT id FROM environments WHERE team_id = ? AND name = ?')
      .get(teamId, name);
    if (exists) throw conflictError('团队内环境名称已存在', 'ENV_EXISTS');

    const id = generateId('env');
    const now = Date.now();
    const maxSort = (
      this.appDb.db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM environments WHERE team_id = ?')
        .get(teamId) as { m: number }
    ).m;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO environments (id, team_id, name, is_production, is_general, sort_order, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(id, teamId, name, input.isProduction ? 1 : 0, maxSort + 1, now);
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '创建环境',
        objectType: 'environment',
        objectId: id,
        objectLabel: name,
        result: 'success',
      });
    });

    return {
      id,
      teamId,
      name,
      isProduction: input.isProduction,
      isGeneral: false,
      sortOrder: maxSort + 1,
    };
  }

  private ensureServiceGroupExistsInTx(teamId: string, rawGroupName: string, now: number): void {
    const name = rawGroupName.trim();
    if (!name) return;
    const exists = this.appDb.db
      .prepare('SELECT 1 FROM service_groups WHERE team_id = ? AND name = ?')
      .get(teamId, name);
    if (exists) return;
    const maxSort = (
      this.appDb.db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM service_groups WHERE team_id = ?')
        .get(teamId) as { m: number }
    ).m;
    this.appDb.db
      .prepare(
        `INSERT OR IGNORE INTO service_groups (id, team_id, name, color, sort_order, created_at)
         VALUES (?, ?, ?, '#7b61ff', ?, ?)`,
      )
      .run(generateId('grp'), teamId, name, maxSort + 10, now);
  }

  listServiceGroups(ctx: AuthContext, teamId: string): ServiceGroupDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const existingCount = (
      this.appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM service_groups WHERE team_id = ?')
        .get(teamId) as { cnt: number }
    ).cnt;
    if (existingCount === 0) {
      const now = Date.now();
      this.appDb.transaction(() => {
        const ins = this.appDb.db.prepare(
          `INSERT OR IGNORE INTO service_groups (id, team_id, name, color, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const g of DEFAULT_SERVICE_GROUPS) {
          ins.run(generateId('grp'), teamId, g.name, g.color, g.sortOrder, now);
        }
      });
    }

    const rows = this.appDb.db
      .prepare(
        `SELECT g.id, g.team_id, g.name, g.color, g.sort_order,
                (SELECT COUNT(*) FROM services s
                 WHERE s.team_id = g.team_id AND s.group_name = g.name AND s.archived_at IS NULL) AS service_count,
                (SELECT COUNT(*) FROM mcp_proposals p
                 WHERE p.team_id = g.team_id AND p.group_name = g.name
                   AND p.status = 'pending' AND p.proposal_kind = 'create_service') AS pending_proposal_count
         FROM service_groups g
         WHERE g.team_id = ?
         ORDER BY g.sort_order ASC, g.created_at ASC`,
      )
      .all(teamId) as Array<{
      id: string;
      team_id: string;
      name: string;
      color: string;
      sort_order: number;
      service_count: number;
      pending_proposal_count: number;
    }>;

    let restrictedCountByGroup: Map<string, number> | null = null;
    if (!scope.unrestricted) {
      restrictedCountByGroup = new Map<string, number>();
      if (scope.allowedServiceIds.size > 0) {
        const svcRows = this.appDb.db
          .prepare('SELECT id, group_name FROM services WHERE team_id = ? AND archived_at IS NULL')
          .all(teamId) as Array<{ id: string; group_name: string }>;
        for (const s of svcRows) {
          if (!scope.allowedServiceIds.has(s.id)) continue;
          restrictedCountByGroup.set(s.group_name, (restrictedCountByGroup.get(s.group_name) ?? 0) + 1);
        }
      }
    }

    return rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      name: r.name,
      color: r.color,
      sortOrder: r.sort_order,
      serviceCount: restrictedCountByGroup ? (restrictedCountByGroup.get(r.name) ?? 0) : r.service_count,
      pendingProposalCount: scope.unrestricted ? r.pending_proposal_count : 0,
    }));
  }

  createServiceGroup(
    ctx: AuthContext,
    teamId: string,
    input: CreateServiceGroupRequest,
    requestId: string,
  ): ServiceGroupDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const name = input.name.trim();
    const color = input.color.trim();
    const exists = this.appDb.db
      .prepare('SELECT id FROM service_groups WHERE team_id = ? AND name = ?')
      .get(teamId, name);
    if (exists) throw conflictError(`服务分组「${name}」已存在`, 'SERVICE_GROUP_EXISTS');

    const id = generateId('grp');
    const now = Date.now();
    const sortOrder =
      input.sortOrder !== undefined
        ? input.sortOrder
        : (
            this.appDb.db
              .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM service_groups WHERE team_id = ?')
              .get(teamId) as { m: number }
          ).m + 10;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO service_groups (id, team_id, name, color, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, teamId, name, color, sortOrder, now);

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '新增服务分组',
        objectType: 'service_group',
        objectId: id,
        objectLabel: name,
        result: 'success',
      });
    });

    const serviceCount = (
      this.appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM services WHERE team_id = ? AND group_name = ? AND archived_at IS NULL')
        .get(teamId, name) as { cnt: number }
    ).cnt;
    const pendingProposalCount = (
      this.appDb.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM mcp_proposals WHERE team_id = ? AND group_name = ? AND status = 'pending' AND proposal_kind = 'create_service'",
        )
        .get(teamId, name) as { cnt: number }
    ).cnt;

    return { id, teamId, name, color, sortOrder, serviceCount, pendingProposalCount };
  }

  updateServiceGroup(
    ctx: AuthContext,
    teamId: string,
    groupId: string,
    input: UpdateServiceGroupRequest,
    requestId: string,
  ): ServiceGroupDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT id, team_id, name, color, sort_order FROM service_groups WHERE id = ? AND team_id = ?')
      .get(groupId, teamId) as
      | { id: string; team_id: string; name: string; color: string; sort_order: number }
      | undefined;
    if (!existing) throw notFoundError('服务分组不存在');

    const nextName = input.name?.trim() ?? existing.name;
    const nextColor = input.color?.trim() ?? existing.color;
    const nextSortOrder = input.sortOrder ?? existing.sort_order;

    if (nextName !== existing.name) {
      const dup = this.appDb.db
        .prepare('SELECT id FROM service_groups WHERE team_id = ? AND name = ? AND id != ?')
        .get(teamId, nextName, groupId);
      if (dup) throw conflictError(`服务分组「${nextName}」已存在`, 'SERVICE_GROUP_EXISTS');
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE service_groups SET name = ?, color = ?, sort_order = ? WHERE id = ? AND team_id = ?')
        .run(nextName, nextColor, nextSortOrder, groupId, teamId);

      // 重命名分组时原子同步该分组下全部服务及待审新增服务建议，避免出现孤立分组名
      if (nextName !== existing.name) {
        this.appDb.db
          .prepare('UPDATE services SET group_name = ?, updated_at = ? WHERE team_id = ? AND group_name = ?')
          .run(nextName, now, teamId, existing.name);
        this.appDb.db
          .prepare(
            "UPDATE mcp_proposals SET group_name = ? WHERE team_id = ? AND group_name = ? AND status = 'pending' AND proposal_kind = 'create_service'",
          )
          .run(nextName, teamId, existing.name);
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '编辑服务分组',
        objectType: 'service_group',
        objectId: groupId,
        objectLabel: nextName !== existing.name ? `${existing.name} -> ${nextName}` : nextName,
        result: 'success',
      });
    });

    const serviceCount = (
      this.appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM services WHERE team_id = ? AND group_name = ? AND archived_at IS NULL')
        .get(teamId, nextName) as { cnt: number }
    ).cnt;
    const pendingProposalCount = (
      this.appDb.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM mcp_proposals WHERE team_id = ? AND group_name = ? AND status = 'pending' AND proposal_kind = 'create_service'",
        )
        .get(teamId, nextName) as { cnt: number }
    ).cnt;

    return {
      id: groupId,
      teamId,
      name: nextName,
      color: nextColor,
      sortOrder: nextSortOrder,
      serviceCount,
      pendingProposalCount,
    };
  }

  reorderServiceGroups(
    ctx: AuthContext,
    teamId: string,
    groupIds: string[],
    requestId: string,
  ): ServiceGroupDto[] {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT id FROM service_groups WHERE team_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(teamId) as Array<{ id: string }>;
    const existingSet = new Set(existing.map((r) => r.id));

    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const rawId of groupIds) {
      if (!existingSet.has(rawId)) {
        throw badRequestError('分组排序列表中包含不属于当前团队的分组', 'INVALID_GROUP_ORDER');
      }
      if (!seen.has(rawId)) {
        seen.add(rawId);
        deduped.push(rawId);
      }
    }
    for (const row of existing) {
      if (!seen.has(row.id)) {
        deduped.push(row.id);
      }
    }

    this.appDb.transaction(() => {
      const stmt = this.appDb.db.prepare(
        'UPDATE service_groups SET sort_order = ? WHERE id = ? AND team_id = ?',
      );
      deduped.forEach((id, idx) => {
        stmt.run((idx + 1) * 10, id, teamId);
      });

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '调整服务分组顺序',
        objectType: 'service_group',
        objectId: teamId,
        objectLabel: `共 ${deduped.length} 个分组`,
        result: 'success',
      });
    });

    return this.listServiceGroups(ctx, teamId);
  }

  deleteServiceGroup(
    ctx: AuthContext,
    teamId: string,
    groupId: string,
    targetGroupId: string | undefined,
    requestId: string,
  ): { ok: true; migratedCount: number; migratedProposalCount: number; targetGroupName: string | null } {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT id, name FROM service_groups WHERE id = ? AND team_id = ?')
      .get(groupId, teamId) as { id: string; name: string } | undefined;
    if (!existing) throw notFoundError('服务分组不存在');

    const totalGroups = (
      this.appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM service_groups WHERE team_id = ?')
        .get(teamId) as { cnt: number }
    ).cnt;
    if (totalGroups <= 1) {
      throw badRequestError('每个团队至少需要保留 1 个服务分组', 'LAST_GROUP_FORBIDDEN');
    }

    const activeServiceCount = (
      this.appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM services WHERE team_id = ? AND group_name = ? AND archived_at IS NULL')
        .get(teamId, existing.name) as { cnt: number }
    ).cnt;
    const pendingProposalCount = (
      this.appDb.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM mcp_proposals WHERE team_id = ? AND group_name = ? AND status = 'pending' AND proposal_kind = 'create_service'",
        )
        .get(teamId, existing.name) as { cnt: number }
    ).cnt;

    let targetGroup: { id: string; name: string } | undefined;
    if (targetGroupId) {
      if (targetGroupId === groupId) {
        throw badRequestError('迁移目标分组不能是待删除分组本身', 'INVALID_TARGET_GROUP');
      }
      targetGroup = this.appDb.db
        .prepare('SELECT id, name FROM service_groups WHERE id = ? AND team_id = ?')
        .get(targetGroupId, teamId) as { id: string; name: string } | undefined;
      if (!targetGroup) {
        throw badRequestError('迁移目标分组不存在于当前团队', 'INVALID_TARGET_GROUP');
      }
    } else if (activeServiceCount > 0 || pendingProposalCount > 0) {
      const parts: string[] = [];
      if (activeServiceCount > 0) parts.push(`${activeServiceCount} 个服务`);
      if (pendingProposalCount > 0) parts.push(`${pendingProposalCount} 条待审批 MCP 建议`);
      throw badRequestError(
        `该分组下仍有 ${parts.join('与 ')}，请先指定迁移目标分组后再删除`,
        'GROUP_NOT_EMPTY',
      );
    }

    const now = Date.now();
    let migratedCount = 0;
    let migratedProposalCount = 0;
    this.appDb.transaction(() => {
      if (targetGroup) {
        const res = this.appDb.db
          .prepare('UPDATE services SET group_name = ?, updated_at = ? WHERE team_id = ? AND group_name = ?')
          .run(targetGroup.name, now, teamId, existing.name);
        migratedCount = Number(res.changes);
        const propRes = this.appDb.db
          .prepare(
            "UPDATE mcp_proposals SET group_name = ? WHERE team_id = ? AND group_name = ? AND status = 'pending' AND proposal_kind = 'create_service'",
          )
          .run(targetGroup.name, teamId, existing.name);
        migratedProposalCount = Number(propRes.changes);
      }

      this.appDb.db
        .prepare('DELETE FROM service_groups WHERE id = ? AND team_id = ?')
        .run(groupId, teamId);

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '删除服务分组',
        objectType: 'service_group',
        objectId: groupId,
        objectLabel: targetGroup
          ? `${existing.name}（迁移 ${migratedCount} 个服务 / ${migratedProposalCount} 条待审建议至 ${targetGroup.name}）`
          : existing.name,
        result: 'success',
      });
    });

    return {
      ok: true,
      migratedCount,
      migratedProposalCount,
      targetGroupName: targetGroup?.name ?? null,
    };
  }

  private getVisibleCredentialCountsByServiceEnv(
    teamId: string,
    membershipId: string,
    isGrantManager: boolean,
  ): Map<string, number> {
    const now = Date.now();
    const rows = isGrantManager
      ? (this.appDb.db
          .prepare(
            `SELECT b.service_env_id, COUNT(DISTINCT b.credential_id) AS cnt
             FROM credential_bindings b
             JOIN credentials c ON c.id = b.credential_id
             WHERE b.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
             GROUP BY b.service_env_id`,
          )
          .all(teamId) as Array<{ service_env_id: string; cnt: number }>)
      : (this.appDb.db
          .prepare(
            `SELECT b.service_env_id, COUNT(DISTINCT b.credential_id) AS cnt
             FROM credential_bindings b
             JOIN credentials c ON c.id = b.credential_id
             JOIN credential_grants g ON g.credential_id = c.id
             WHERE b.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
               AND g.membership_id = ? AND g.revoked_at IS NULL
               AND (g.expires_at IS NULL OR g.expires_at > ?)
             GROUP BY b.service_env_id`,
          )
          .all(teamId, membershipId, now) as Array<{ service_env_id: string; cnt: number }>);

    const map = new Map<string, number>();
    for (const r of rows) map.set(r.service_env_id, r.cnt);
    return map;
  }

  private getFavoriteEntrySet(userId: string): Set<string> {
    const rows = this.appDb.db
      .prepare('SELECT entry_id FROM favorites WHERE user_id = ?')
      .all(userId) as Array<{ entry_id: string }>;
    return new Set(rows.map((r) => r.entry_id));
  }

  private mapEntryRow(
    r: RawEntryRow,
    favs: Set<string>,
    credCounts: Map<string, number>,
  ): EntryDto {
    return {
      id: r.id,
      serviceEnvId: r.service_env_id,
      serviceId: r.service_id,
      serviceName: r.service_name,
      serviceGroup: r.service_group,
      serviceIcon: r.service_icon,
      serviceColor: r.service_color,
      serviceDesc: r.service_desc,
      ownerDisplayName: r.owner_display_name ?? '未指派',
      ownerColor: r.owner_color ?? '#416475',
      envId: r.env_id,
      envName: r.env_name,
      isProduction: r.is_production === 1,
      label: r.label,
      url: r.url,
      host: r.host,
      icon: r.icon,
      isLegacyHttp: r.is_legacy_http === 1,
      isFavorite: favs.has(r.id),
      linkedCredentialCount: credCounts.get(r.service_env_id) ?? 0,
      archivedAt: r.archived_at,
    };
  }

  listServices(
    ctx: AuthContext,
    teamId: string,
    options: { groupName?: string; envId?: string; includeArchived?: boolean } = {},
  ): ServiceSummaryDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    if (!scope.unrestricted && scope.allowedServiceIds.size === 0) {
      return [];
    }
    const isGrantManager = team.roles.includes('grant_manager');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );

    const clauses = ['s.team_id = ?'];
    const params: (string | number)[] = [teamId];
    if (!options.includeArchived) {
      clauses.push('s.archived_at IS NULL');
    }
    if (options.groupName) {
      clauses.push('s.group_name = ?');
      params.push(options.groupName);
    }

    const serviceRows = this.appDb.db
      .prepare(
        `SELECT s.id, s.team_id, s.name, s.aliases_json, s.tags_json, s.group_name,
                s.description, s.icon, s.color, s.owner_membership_id, s.archived_at,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color
         FROM services s
         LEFT JOIN user_service_orders uso
           ON uso.user_id = ? AND uso.team_id = s.team_id AND uso.service_id = s.id
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY CASE WHEN uso.sort_order IS NULL THEN 1 ELSE 0 END ASC,
                  uso.sort_order ASC,
                  s.created_at ASC,
                  s.name ASC`,
      )
      .all(ctx.user.id, ...params) as Array<{
      id: string;
      team_id: string;
      name: string;
      aliases_json: string;
      tags_json: string;
      group_name: string;
      description: string;
      icon: string;
      color: string;
      owner_membership_id: string | null;
      archived_at: number | null;
      owner_display_name: string | null;
      owner_color: string | null;
    }>;

    const seRows = this.appDb.db
      .prepare(
        `SELECT se.id AS service_env_id, se.service_id, se.env_id, e.name AS env_name,
                e.is_production, e.sort_order
         FROM service_environments se
         JOIN environments e ON e.id = se.env_id
         WHERE se.team_id = ?
         ORDER BY e.sort_order ASC`,
      )
      .all(teamId) as Array<{
      service_env_id: string;
      service_id: string;
      env_id: string;
      env_name: string;
      is_production: number;
      sort_order: number;
    }>;

    const entryRows = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, en.service_env_id, se.service_id,
                s.name AS service_name, s.group_name AS service_group,
                s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                se.env_id, e.name AS env_name, e.is_production,
                en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE en.team_id = ? AND en.archived_at IS NULL
         ORDER BY en.sort_order ASC, en.created_at ASC`,
      )
      .all(teamId) as unknown as RawEntryRow[];

    const entriesBySe = new Map<string, EntryDto[]>();
    for (const er of entryRows) {
      const dto = this.mapEntryRow(er, favs, credCounts);
      const list = entriesBySe.get(er.service_env_id) ?? [];
      list.push(dto);
      entriesBySe.set(er.service_env_id, list);
    }

    const seByService = new Map<string, ServiceSummaryDto['environments']>();
    for (const se of seRows) {
      if (options.envId && se.env_id !== options.envId) continue;
      const seEntries = entriesBySe.get(se.service_env_id) ?? [];
      const list = seByService.get(se.service_id) ?? [];
      list.push({
        serviceEnvId: se.service_env_id,
        envId: se.env_id,
        envName: se.env_name,
        isProduction: se.is_production === 1,
        primaryEntry: seEntries[0] ?? null,
        entryCount: seEntries.length,
        linkedCredentialCount: credCounts.get(se.service_env_id) ?? 0,
      });
      seByService.set(se.service_id, list);
    }

    const quickLinksByService = this.loadQuickLinksByService(teamId, scope);

    const results: ServiceSummaryDto[] = [];
    for (const s of serviceRows) {
      if (!scope.unrestricted && !scope.allowedServiceIds.has(s.id)) continue;
      const envs = seByService.get(s.id) ?? [];
      if (options.envId && envs.length === 0) continue;
      results.push({
        id: s.id,
        teamId: s.team_id,
        name: s.name,
        aliases: JSON.parse(s.aliases_json),
        tags: JSON.parse(s.tags_json),
        groupName: s.group_name,
        description: s.description,
        icon: s.icon,
        color: s.color,
        ownerMembershipId: s.owner_membership_id,
        ownerDisplayName: s.owner_display_name ?? '未指派',
        ownerColor: s.owner_color ?? '#416475',
        archivedAt: s.archived_at,
        quickLinks: quickLinksByService.get(s.id) ?? [],
        environments: envs,
      });
    }
    return results;
  }

  hasUserCustomServiceOrder(ctx: AuthContext, teamId: string): boolean {
    this.identity.getTeamMembership(ctx, teamId);
    const row = this.appDb.db
      .prepare('SELECT 1 FROM user_service_orders WHERE user_id = ? AND team_id = ? LIMIT 1')
      .get(ctx.user.id, teamId);
    return Boolean(row);
  }

  saveUserServiceOrder(
    ctx: AuthContext,
    teamId: string,
    serviceIds: string[],
  ): { hasCustomOrder: boolean } {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const uniqueIds = Array.from(new Set(serviceIds));
    const now = Date.now();

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('DELETE FROM user_service_orders WHERE user_id = ? AND team_id = ?')
        .run(ctx.user.id, teamId);

      if (uniqueIds.length > 0) {
        const validRows = this.appDb.db
          .prepare('SELECT id FROM services WHERE team_id = ? AND archived_at IS NULL')
          .all(teamId) as Array<{ id: string }>;
        const validSet = new Set(
          validRows
            .map((r) => r.id)
            .filter((id) => scope.unrestricted || scope.allowedServiceIds.has(id)),
        );
        const insertStmt = this.appDb.db.prepare(
          `INSERT INTO user_service_orders (user_id, team_id, service_id, sort_order, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        let order = 0;
        for (const sid of uniqueIds) {
          if (!validSet.has(sid)) continue;
          insertStmt.run(ctx.user.id, teamId, sid, order++, now);
        }
      }
    });

    return { hasCustomOrder: this.hasUserCustomServiceOrder(ctx, teamId) };
  }

  moveServiceEnvironment(
    ctx: AuthContext,
    teamId: string,
    serviceId: string,
    serviceEnvId: string,
    targetEnvId: string,
    requestId: string,
  ): ServiceDetailDto {
    const team = this.identity.requireTeamRole(ctx, teamId, [
      'directory_maintainer',
      'grant_manager',
    ]);

    const source = this.appDb.db
      .prepare(
        `SELECT se.id, se.env_id, e.name AS env_name, e.is_production, s.name AS service_name
         FROM service_environments se
         JOIN environments e ON e.id = se.env_id
         JOIN services s ON s.id = se.service_id
         WHERE se.id = ? AND se.service_id = ? AND se.team_id = ? AND s.archived_at IS NULL`,
      )
      .get(serviceEnvId, serviceId, teamId) as
      | {
          id: string;
          env_id: string;
          env_name: string;
          is_production: number;
          service_name: string;
        }
      | undefined;
    if (!source) throw notFoundError('服务环境不存在');

    const targetEnv = this.appDb.db
      .prepare('SELECT id, name, is_production FROM environments WHERE id = ? AND team_id = ?')
      .get(targetEnvId, teamId) as { id: string; name: string; is_production: number } | undefined;
    if (!targetEnv) throw badRequestError('目标环境不存在于当前团队', 'ENV_NOT_FOUND');

    if (source.env_id === targetEnv.id) {
      return this.getServiceDetail(ctx, teamId, serviceId);
    }

    // 分权边界校验：若服务环境已关联业务凭据，仅团队授权负责人可调整其环境与凭据关联，避免越权修改且绝不泄露凭据名称。
    const activeBindingCount = (
      this.appDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM credential_bindings b
           JOIN credentials c ON c.id = b.credential_id
           WHERE b.service_env_id = ? AND b.team_id = ? AND c.deleted_at IS NULL`,
        )
        .get(source.id, teamId) as { cnt: number }
    ).cnt;
    if (activeBindingCount > 0 && !team.roles.includes('grant_manager')) {
      this.audit.recordBestEffort({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '变更服务环境',
        objectType: 'service',
        objectId: serviceId,
        objectLabel: `${source.service_name}: ${source.env_name} -> ${targetEnv.name}（存在凭据关联，需授权负责人）`,
        result: 'denied',
        reasonCode: 'CREDENTIAL_BINDING_PERMISSION_REQUIRED',
      });
      throw forbiddenError(
        '该服务环境已关联业务凭据，变更环境会影响凭据关联与轮换范围，需要团队授权负责人操作或先解除凭据关联',
        'CREDENTIAL_BINDING_PERMISSION_REQUIRED',
      );
    }

    // 生产与非生产环境严格隔离：检查已关联凭据是否与目标环境安全级别兼容，错误提示统一脱敏不暴露凭据名。
    const incompatibleCount = (
      this.appDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM credential_bindings b
           JOIN credentials c ON c.id = b.credential_id
           JOIN environments ce ON ce.id = c.env_id
           WHERE b.service_env_id = ? AND b.team_id = ? AND c.deleted_at IS NULL AND ce.is_production != ?`,
        )
        .get(source.id, teamId, targetEnv.is_production) as { cnt: number }
    ).cnt;
    if (incompatibleCount > 0) {
      this.audit.recordBestEffort({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '变更服务环境',
        objectType: 'service',
        objectId: serviceId,
        objectLabel: `${source.service_name}: ${source.env_name} -> ${targetEnv.name}（跨生产隔离拦截）`,
        result: 'denied',
        reasonCode: 'CROSS_ENV_BINDING_FORBIDDEN',
      });
      throw badRequestError(
        '当前服务环境已关联与目标环境隔离级别不兼容的凭据，跨越生产与非生产环境前请由授权负责人在凭据中心解除关联',
        'CROSS_ENV_BINDING_FORBIDDEN',
      );
    }

    const now = Date.now();
    const reconfirmNote = `服务环境已由「${source.env_name}」变更为「${targetEnv.name}」，请重新核验或同步范围`;
    this.appDb.transaction(() => {
      // 保护轮换历史与核验一致性：绝不篡改已完成/已取消轮换的历史快照；仅将进行中轮换的相关核验项标记为需重新确认。
      this.appDb.db
        .prepare(
          `UPDATE credential_rotation_targets
           SET status = 'reconfirm_required', note = ?, updated_by_user_id = ?, updated_at = ?
           WHERE service_env_id = ?
             AND rotation_id IN (
               SELECT id FROM credential_rotations WHERE team_id = ? AND status = 'in_progress'
             )`,
        )
        .run(reconfirmNote, ctx.user.id, now, source.id, teamId);

      const existingDest = this.appDb.db
        .prepare('SELECT id FROM service_environments WHERE service_id = ? AND env_id = ? AND team_id = ?')
        .get(serviceId, targetEnv.id, teamId) as { id: string } | undefined;

      if (!existingDest) {
        this.appDb.db
          .prepare('UPDATE service_environments SET env_id = ? WHERE id = ?')
          .run(targetEnv.id, source.id);
        this.appDb.db
          .prepare('UPDATE credential_bindings SET env_id = ? WHERE service_env_id = ?')
          .run(targetEnv.id, source.id);
      } else {
        // 目标环境已存在：合并入口与不重复的凭据关联，然后删除空的源服务环境。
        const maxOrder = (
          this.appDb.db
            .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM entries WHERE service_env_id = ?')
            .get(existingDest.id) as { m: number }
        ).m;
        const movingEntries = this.appDb.db
          .prepare('SELECT id FROM entries WHERE service_env_id = ? ORDER BY sort_order ASC, created_at ASC')
          .all(source.id) as Array<{ id: string }>;
        const moveEntryStmt = this.appDb.db.prepare(
          'UPDATE entries SET service_env_id = ?, sort_order = ?, updated_at = ? WHERE id = ?',
        );
        movingEntries.forEach((row, idx) => {
          moveEntryStmt.run(existingDest.id, maxOrder + 1 + idx, now, row.id);
        });

        const movingBindings = this.appDb.db
          .prepare('SELECT id, credential_id FROM credential_bindings WHERE service_env_id = ?')
          .all(source.id) as Array<{ id: string; credential_id: string }>;
        for (const b of movingBindings) {
          const dup = this.appDb.db
            .prepare('SELECT id FROM credential_bindings WHERE credential_id = ? AND service_env_id = ?')
            .get(b.credential_id, existingDest.id);
          if (dup) {
            this.appDb.db.prepare('DELETE FROM credential_bindings WHERE id = ?').run(b.id);
          } else {
            this.appDb.db
              .prepare('UPDATE credential_bindings SET service_env_id = ?, env_id = ? WHERE id = ?')
              .run(existingDest.id, targetEnv.id, b.id);
          }
        }

        this.appDb.db.prepare('DELETE FROM service_environments WHERE id = ?').run(source.id);
      }

      this.appDb.db.prepare('UPDATE services SET updated_at = ? WHERE id = ?').run(now, serviceId);
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '变更服务环境',
        objectType: 'service',
        objectId: serviceId,
        objectLabel: `${source.service_name}: ${source.env_name} -> ${targetEnv.name}`,
        result: 'success',
      });
    });

    return this.getServiceDetail(ctx, teamId, serviceId);
  }

  getServiceDetail(ctx: AuthContext, teamId: string, serviceId: string): ServiceDetailDto {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    if (!scope.unrestricted && !scope.allowedServiceIds.has(serviceId)) {
      throw notFoundError('服务不存在或无权访问');
    }
    const isGrantManager = team.roles.includes('grant_manager');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );

    const s = this.appDb.db
      .prepare(
        `SELECT s.id, s.team_id, s.name, s.aliases_json, s.tags_json, s.group_name,
                s.description, s.runbook_md, s.icon, s.color, s.owner_membership_id, s.archived_at,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color
         FROM services s
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE s.id = ? AND s.team_id = ?`,
      )
      .get(serviceId, teamId) as
      | {
          id: string;
          team_id: string;
          name: string;
          aliases_json: string;
          tags_json: string;
          group_name: string;
          description: string;
          runbook_md: string | null;
          icon: string;
          color: string;
          owner_membership_id: string | null;
          archived_at: number | null;
          owner_display_name: string | null;
          owner_color: string | null;
        }
      | undefined;

    if (!s) throw notFoundError('服务不存在或无权访问');

    const seRows = this.appDb.db
      .prepare(
        `SELECT se.id AS service_env_id, se.env_id, e.name AS env_name, e.is_production
         FROM service_environments se
         JOIN environments e ON e.id = se.env_id
         WHERE se.service_id = ? AND se.team_id = ?
         ORDER BY e.sort_order ASC`,
      )
      .all(serviceId, teamId) as Array<{
      service_env_id: string;
      env_id: string;
      env_name: string;
      is_production: number;
    }>;

    const entryRows = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, en.service_env_id, se.service_id,
                s.name AS service_name, s.group_name AS service_group,
                s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                se.env_id, e.name AS env_name, e.is_production,
                en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE se.service_id = ? AND en.team_id = ? AND en.archived_at IS NULL
         ORDER BY en.sort_order ASC, en.created_at ASC`,
      )
      .all(serviceId, teamId) as unknown as RawEntryRow[];

    const entriesBySe = new Map<string, EntryDto[]>();
    for (const er of entryRows) {
      const list = entriesBySe.get(er.service_env_id) ?? [];
      list.push(this.mapEntryRow(er, favs, credCounts));
      entriesBySe.set(er.service_env_id, list);
    }

    return {
      id: s.id,
      teamId: s.team_id,
      name: s.name,
      aliases: JSON.parse(s.aliases_json),
      tags: JSON.parse(s.tags_json),
      groupName: s.group_name,
      description: s.description,
      runbookMd: s.runbook_md ?? '',
      icon: s.icon,
      color: s.color,
      ownerMembershipId: s.owner_membership_id,
      ownerDisplayName: s.owner_display_name ?? '未指派',
      ownerColor: s.owner_color ?? '#416475',
      archivedAt: s.archived_at,
      quickLinks: this.loadQuickLinksByService(teamId, scope, serviceId).get(s.id) ?? [],
      environments: seRows.map((se) => ({
        serviceEnvId: se.service_env_id,
        envId: se.env_id,
        envName: se.env_name,
        isProduction: se.is_production === 1,
        entries: entriesBySe.get(se.service_env_id) ?? [],
      })),
    };
  }

  createService(
    ctx: AuthContext,
    teamId: string,
    input: CreateServiceRequest,
    requestId: string,
  ): ServiceDetailDto {
    const team = this.identity.requireTeamRole(ctx, teamId, [
      'directory_maintainer',
      'grant_manager',
    ]);
    const validatedUrl = validateEntryUrl(input.entryUrl, this.config);

    // Resolve target environment (defaults to team's '通用' environment per README Section 1)
    let envRow: { id: string; name: string } | undefined;
    if (input.envId) {
      envRow = this.appDb.db
        .prepare('SELECT id, name FROM environments WHERE id = ? AND team_id = ?')
        .get(input.envId, teamId) as { id: string; name: string } | undefined;
    } else {
      envRow = this.appDb.db
        .prepare('SELECT id, name FROM environments WHERE team_id = ? AND is_general = 1 LIMIT 1')
        .get(teamId) as { id: string; name: string } | undefined;
    }
    if (!envRow) throw badRequestError('目标环境不存在', 'ENV_NOT_FOUND');

    const dup = this.appDb.db
      .prepare('SELECT id FROM services WHERE team_id = ? AND name = ? AND archived_at IS NULL')
      .get(teamId, input.name.trim());
    if (dup) throw conflictError('当前团队已存在同名服务', 'SERVICE_NAME_EXISTS');

    const ownerMembershipId = input.ownerMembershipId ?? team.membershipId;
    const ownerCheck = this.appDb.db
      .prepare("SELECT id FROM team_memberships WHERE id = ? AND team_id = ? AND status = 'active'")
      .get(ownerMembershipId, teamId);
    if (!ownerCheck) throw badRequestError('所选负责人不是本团队有效成员', 'INVALID_OWNER');

    const now = Date.now();
    const serviceId = generateId('svc');
    const serviceEnvId = generateId('se');
    const entryId = generateId('ent');

    this.appDb.transaction(() => {
      this.ensureServiceGroupExistsInTx(teamId, input.groupName, now);
      this.appDb.db
        .prepare(
          `INSERT INTO services (
             id, team_id, name, aliases_json, tags_json, group_name, description, runbook_md,
             icon, color, owner_membership_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          serviceId,
          teamId,
          input.name.trim(),
          JSON.stringify(input.aliases),
          JSON.stringify(input.tags),
          input.groupName,
          input.description,
          input.runbookMd ?? '',
          input.icon,
          input.color,
          ownerMembershipId,
          now,
          now,
        );

      this.appDb.db
        .prepare(
          'INSERT INTO service_environments (id, team_id, service_id, env_id, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(serviceEnvId, teamId, serviceId, envRow!.id, now);

      this.appDb.db
        .prepare(
          `INSERT INTO entries (
             id, team_id, service_env_id, label, url, host, port, protocol,
             is_legacy_http, icon, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          entryId,
          teamId,
          serviceEnvId,
          input.entryLabel.trim(),
          validatedUrl.url,
          validatedUrl.host,
          validatedUrl.port,
          validatedUrl.protocol,
          validatedUrl.isLegacyHttp ? 1 : 0,
          input.entryIcon,
          now,
          now,
        );

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '登记服务',
        objectType: 'service',
        objectId: serviceId,
        objectLabel: `${input.name.trim()} (${envRow!.name} · ${validatedUrl.host})`,
        result: 'success',
      });
    });

    return this.getServiceDetail(ctx, teamId, serviceId);
  }

  updateService(
    ctx: AuthContext,
    teamId: string,
    serviceId: string,
    input: UpdateServiceRequest,
    requestId: string,
  ): ServiceDetailDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT * FROM services WHERE id = ? AND team_id = ?')
      .get(serviceId, teamId) as
      | {
          id: string;
          name: string;
          aliases_json: string;
          tags_json: string;
          group_name: string;
          description: string;
          runbook_md: string | null;
          icon: string;
          color: string;
          owner_membership_id: string | null;
        }
      | undefined;
    if (!existing) throw notFoundError('服务不存在');

    if (input.name && input.name.trim() !== existing.name) {
      const dup = this.appDb.db
        .prepare('SELECT id FROM services WHERE team_id = ? AND name = ? AND id != ? AND archived_at IS NULL')
        .get(teamId, input.name.trim(), serviceId);
      if (dup) throw conflictError('当前团队已存在同名服务', 'SERVICE_NAME_EXISTS');
    }

    if (input.ownerMembershipId) {
      const ok = this.appDb.db
        .prepare("SELECT id FROM team_memberships WHERE id = ? AND team_id = ? AND status = 'active'")
        .get(input.ownerMembershipId, teamId);
      if (!ok) throw badRequestError('负责人不是本团队有效成员');
    }

    const now = Date.now();
    const isRunbookOnlyUpdate =
      input.runbookMd !== undefined &&
      input.name === undefined &&
      input.description === undefined &&
      input.groupName === undefined &&
      input.aliases === undefined &&
      input.tags === undefined &&
      input.icon === undefined &&
      input.color === undefined &&
      input.ownerMembershipId === undefined;

    this.appDb.transaction(() => {
      if (input.groupName) {
        this.ensureServiceGroupExistsInTx(teamId, input.groupName, now);
      }
      this.appDb.db
        .prepare(
          `UPDATE services
           SET name = ?, description = ?, runbook_md = ?, group_name = ?, aliases_json = ?, tags_json = ?,
               icon = ?, color = ?, owner_membership_id = ?, updated_at = ?
           WHERE id = ? AND team_id = ?`,
        )
        .run(
          input.name?.trim() ?? existing.name,
          input.description ?? existing.description,
          input.runbookMd !== undefined ? input.runbookMd : (existing.runbook_md ?? ''),
          input.groupName ?? existing.group_name,
          input.aliases ? JSON.stringify(input.aliases) : existing.aliases_json,
          input.tags ? JSON.stringify(input.tags) : existing.tags_json,
          input.icon ?? existing.icon,
          input.color ?? existing.color,
          input.ownerMembershipId !== undefined ? input.ownerMembershipId : existing.owner_membership_id,
          now,
          serviceId,
          teamId,
        );

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: isRunbookOnlyUpdate ? '更新服务操作文档' : '编辑服务',
        objectType: 'service',
        objectId: serviceId,
        objectLabel: input.name?.trim() ?? existing.name,
        result: 'success',
      });
    });

    return this.getServiceDetail(ctx, teamId, serviceId);
  }

  archiveService(
    ctx: AuthContext,
    teamId: string,
    serviceId: string,
    requestId: string,
  ): void {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare('SELECT id, name FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL')
      .get(serviceId, teamId) as { id: string; name: string } | undefined;
    if (!existing) throw notFoundError('服务不存在或已归档');

    const now = Date.now();
    // Archiving service does NOT delete shared credentials (README Section 3)
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE services SET archived_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, serviceId);
      // 归档服务时在同一事务中关闭其所有进行中的故障，避免故障中心残留僵尸故障
      this.health?.closeActiveIncidentsForService(
        teamId,
        serviceId,
        '服务已归档，关联故障已自动结束',
        ctx.user.id,
        ctx.user.display_name,
        now,
      );
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '归档服务',
        objectType: 'service',
        objectId: serviceId,
        objectLabel: existing.name,
        result: 'success',
      });
    });
  }

  createEntry(
    ctx: AuthContext,
    teamId: string,
    serviceId: string,
    input: CreateEntryRequest,
    requestId: string,
  ): ServiceDetailDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const svc = this.appDb.db
      .prepare('SELECT id, name FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL')
      .get(serviceId, teamId) as { id: string; name: string } | undefined;
    if (!svc) throw notFoundError('服务不存在');

    const env = this.appDb.db
      .prepare('SELECT id, name FROM environments WHERE id = ? AND team_id = ?')
      .get(input.envId, teamId) as { id: string; name: string } | undefined;
    if (!env) throw badRequestError('环境不存在');

    const validated = validateEntryUrl(input.url, this.config);
    const now = Date.now();

    this.appDb.transaction(() => {
      let se = this.appDb.db
        .prepare('SELECT id FROM service_environments WHERE service_id = ? AND env_id = ?')
        .get(serviceId, env.id) as { id: string } | undefined;
      if (!se) {
        const seId = generateId('se');
        this.appDb.db
          .prepare(
            'INSERT INTO service_environments (id, team_id, service_id, env_id, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(seId, teamId, serviceId, env.id, now);
        se = { id: seId };
      }

      const maxOrder = (
        this.appDb.db
          .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM entries WHERE service_env_id = ?')
          .get(se.id) as { m: number }
      ).m;

      const entryId = generateId('ent');
      this.appDb.db
        .prepare(
          `INSERT INTO entries (
             id, team_id, service_env_id, label, url, host, port, protocol,
             is_legacy_http, icon, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entryId,
          teamId,
          se.id,
          input.label.trim(),
          validated.url,
          validated.host,
          validated.port,
          validated.protocol,
          validated.isLegacyHttp ? 1 : 0,
          input.icon,
          maxOrder + 1,
          now,
          now,
        );

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '新增入口',
        objectType: 'entry',
        objectId: entryId,
        objectLabel: `${svc.name} / ${env.name} / ${input.label.trim()} (${validated.host})`,
        result: 'success',
      });
    });

    return this.getServiceDetail(ctx, teamId, serviceId);
  }

  updateEntry(
    ctx: AuthContext,
    entryId: string,
    input: UpdateEntryRequest,
    requestId: string,
  ): void {
    const existing = this.appDb.db
      .prepare(
        `SELECT en.*, se.service_id, se.env_id AS current_env_id, s.name AS service_name, e.name AS env_name
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE en.id = ? AND en.archived_at IS NULL`,
      )
      .get(entryId) as
      | {
          id: string;
          team_id: string;
          service_env_id: string;
          service_id: string;
          current_env_id: string;
          label: string;
          url: string;
          host: string;
          port: number | null;
          protocol: string;
          is_legacy_http: number;
          icon: string;
          sort_order: number;
          service_name: string;
          env_name: string;
        }
      | undefined;
    if (!existing) throw notFoundError('入口不存在');
    this.identity.requireTeamRole(ctx, existing.team_id, ['directory_maintainer', 'grant_manager']);

    let targetEnv: { id: string; name: string } | null = null;
    if (input.envId && input.envId !== existing.current_env_id) {
      targetEnv =
        (this.appDb.db
          .prepare('SELECT id, name FROM environments WHERE id = ? AND team_id = ?')
          .get(input.envId, existing.team_id) as { id: string; name: string } | undefined) ?? null;
      if (!targetEnv) throw badRequestError('目标环境不存在于当前团队', 'ENV_NOT_FOUND');
    }

    const validated = input.url ? validateEntryUrl(input.url, this.config) : null;
    const now = Date.now();
    this.appDb.transaction(() => {
      let nextServiceEnvId = existing.service_env_id;
      let nextSortOrder = existing.sort_order;
      if (targetEnv) {
        let destSe = this.appDb.db
          .prepare('SELECT id FROM service_environments WHERE service_id = ? AND env_id = ? AND team_id = ?')
          .get(existing.service_id, targetEnv.id, existing.team_id) as { id: string } | undefined;
        if (!destSe) {
          const newSeId = generateId('se');
          this.appDb.db
            .prepare(
              'INSERT INTO service_environments (id, team_id, service_id, env_id, created_at) VALUES (?, ?, ?, ?, ?)',
            )
            .run(newSeId, existing.team_id, existing.service_id, targetEnv.id, now);
          destSe = { id: newSeId };
        }
        const maxOrder = (
          this.appDb.db
            .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM entries WHERE service_env_id = ?')
            .get(destSe.id) as { m: number }
        ).m;
        nextServiceEnvId = destSe.id;
        nextSortOrder = maxOrder + 1;
      }

      this.appDb.db
        .prepare(
          `UPDATE entries
           SET service_env_id = ?, sort_order = ?, label = ?, url = ?, host = ?, port = ?,
               protocol = ?, is_legacy_http = ?, icon = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextServiceEnvId,
          nextSortOrder,
          input.label?.trim() ?? existing.label,
          validated?.url ?? existing.url,
          validated?.host ?? existing.host,
          validated ? validated.port : existing.port,
          validated?.protocol ?? existing.protocol,
          validated ? (validated.isLegacyHttp ? 1 : 0) : existing.is_legacy_http,
          input.icon ?? existing.icon,
          now,
          entryId,
        );

      // 若旧服务环境已无未归档入口且无凭据关联，顺手清理空环境，避免残留空页签。
      if (targetEnv && nextServiceEnvId !== existing.service_env_id) {
        const remainingEntries = (
          this.appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM entries WHERE service_env_id = ? AND archived_at IS NULL')
            .get(existing.service_env_id) as { cnt: number }
        ).cnt;
        const remainingBindings = (
          this.appDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM credential_bindings WHERE service_env_id = ?')
            .get(existing.service_env_id) as { cnt: number }
        ).cnt;
        if (remainingEntries === 0 && remainingBindings === 0) {
          this.appDb.db
            .prepare('DELETE FROM service_environments WHERE id = ?')
            .run(existing.service_env_id);
        }
      }

      // 入口地址发生变更时，在同一事务中结束旧地址关联的进行中故障并重置计数
      if (validated && validated.url !== existing.url) {
        this.health?.closeActiveIncidentsForEntry(
          existing.team_id,
          entryId,
          '入口地址变更，旧地址关联故障已自动结束',
          ctx.user.id,
          ctx.user.display_name,
          now,
        );
      }

      const envLabel = targetEnv ? `${existing.env_name} -> ${targetEnv.name}` : existing.env_name;
      const action = targetEnv
        ? '变更入口环境'
        : validated && validated.url !== existing.url
          ? '变更入口地址'
          : '编辑入口';
      this.audit.record({
        requestId,
        teamId: existing.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action,
        objectType: 'entry',
        objectId: entryId,
        objectLabel: `${existing.service_name} / ${envLabel} / ${input.label?.trim() ?? existing.label} (${validated?.host ?? existing.host})`,
        result: 'success',
      });
    });
  }

  archiveEntry(ctx: AuthContext, entryId: string, requestId: string): void {
    const existing = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, en.label, s.name AS service_name, e.name AS env_name
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE en.id = ? AND en.archived_at IS NULL`,
      )
      .get(entryId) as
      | { id: string; team_id: string; label: string; service_name: string; env_name: string }
      | undefined;
    if (!existing) throw notFoundError('入口不存在');
    this.identity.requireTeamRole(ctx, existing.team_id, ['directory_maintainer', 'grant_manager']);

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE entries SET archived_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, entryId);
      this.health?.closeActiveIncidentsForEntry(
        existing.team_id,
        entryId,
        '入口已归档，关联故障已自动结束',
        ctx.user.id,
        ctx.user.display_name,
        now,
      );
      this.audit.record({
        requestId,
        teamId: existing.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '归档入口',
        objectType: 'entry',
        objectId: entryId,
        objectLabel: `${existing.service_name} / ${existing.env_name} / ${existing.label}`,
        result: 'success',
      });
    });
  }

  searchTeam(
    ctx: AuthContext,
    teamId: string,
    input: TeamSearchRequest,
  ): {
    entries: EntryDto[];
    credentials: Array<{
      id: string;
      name: string;
      kind: string;
      envId: string;
      envName: string;
      isProduction: boolean;
      purpose: string;
    }>;
  } {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const isGrantManager = team.roles.includes('grant_manager');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );

    const terms = input.query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const matchedEntries: EntryDto[] = [];
    if (scope.unrestricted || scope.allowedServiceIds.size > 0) {
      const sqlClauses = ['en.team_id = ?', 'en.archived_at IS NULL', 's.archived_at IS NULL'];
      const sqlParams: (string | number)[] = [teamId];
      if (!scope.unrestricted) {
        sqlClauses.push(
          'EXISTS (SELECT 1 FROM member_service_access msa WHERE msa.membership_id = ? AND msa.team_id = s.team_id AND msa.service_id = s.id)',
        );
        sqlParams.push(team.membershipId);
      }
      if (input.envId) {
        sqlClauses.push('se.env_id = ?');
        sqlParams.push(input.envId);
      }
      if (input.groupName) {
        sqlClauses.push('s.group_name = ?');
        sqlParams.push(input.groupName);
      }
      for (const term of terms.slice(0, 4)) {
        const like = `%${term}%`;
        sqlClauses.push(
          '(LOWER(s.name) LIKE ? OR LOWER(s.aliases_json) LIKE ? OR LOWER(s.tags_json) LIKE ? OR LOWER(s.group_name) LIKE ? OR LOWER(en.label) LIKE ? OR LOWER(e.name || \'环境\') LIKE ? OR LOWER(en.host) LIKE ? OR LOWER(s.description) LIKE ?)',
        );
        sqlParams.push(like, like, like, like, like, like, like, like);
      }
      sqlParams.push(input.limit);

      const entryRows = this.appDb.db
        .prepare(
          `SELECT en.id, en.team_id, en.service_env_id, se.service_id,
                  s.name AS service_name, s.group_name AS service_group,
                  s.aliases_json, s.tags_json,
                  s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                  u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                  se.env_id, e.name AS env_name, e.is_production,
                  en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at, en.sort_order
           FROM entries en
           JOIN service_environments se ON se.id = en.service_env_id
           JOIN services s ON s.id = se.service_id
           JOIN environments e ON e.id = se.env_id
           LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
           LEFT JOIN users u ON u.id = m.user_id
           WHERE ${sqlClauses.join(' AND ')}
           ORDER BY en.sort_order ASC, e.sort_order ASC, s.name ASC
           LIMIT ?`,
        )
        .all(...sqlParams) as unknown as Array<RawEntryRow & { aliases_json: string; tags_json: string; sort_order: number }>;

      for (const r of entryRows) {
        if (terms.length > 4) {
          const hay =
            `${r.service_name} ${r.aliases_json} ${r.tags_json} ${r.service_group} ${r.label} ${r.env_name} ${r.env_name}环境 ${r.host} ${r.service_desc}`.toLowerCase();
          if (!terms.every((t) => hay.includes(t))) continue;
        }
        matchedEntries.push(this.mapEntryRow(r, favs, credCounts));
      }
    }

    // Only return credentials visible to the current member (NEVER leak unauthorized credentials!)
    const now = Date.now();
    const credRows = isGrantManager
      ? (this.appDb.db
          .prepare(
            `SELECT c.id, c.name, c.kind, c.purpose, c.env_id, e.name AS env_name, e.is_production
             FROM credentials c
             JOIN environments e ON e.id = c.env_id
             WHERE c.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
             ORDER BY e.is_production DESC, c.name ASC`,
          )
          .all(teamId) as Array<{
          id: string;
          name: string;
          kind: string;
          purpose: string;
          env_id: string;
          env_name: string;
          is_production: number;
        }>)
      : (this.appDb.db
          .prepare(
            `SELECT DISTINCT c.id, c.name, c.kind, c.purpose, c.env_id, e.name AS env_name, e.is_production
             FROM credentials c
             JOIN environments e ON e.id = c.env_id
             JOIN credential_grants g ON g.credential_id = c.id
             WHERE c.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
               AND g.membership_id = ? AND g.revoked_at IS NULL
               AND (g.expires_at IS NULL OR g.expires_at > ?)
             ORDER BY e.is_production DESC, c.name ASC`,
          )
          .all(teamId, team.membershipId, now) as Array<{
          id: string;
          name: string;
          kind: string;
          purpose: string;
          env_id: string;
          env_name: string;
          is_production: number;
        }>);

    const matchedCredentials = credRows
      .filter((c) => {
        if (input.envId && c.env_id !== input.envId) return false;
        if (terms.length === 0) return false;
        const hay = `${c.name} ${c.kind} ${c.purpose} ${c.env_name} ${c.env_name}环境`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 15)
      .map((c) => ({
        id: c.id,
        name: c.name,
        kind: c.kind,
        envId: c.env_id,
        envName: c.env_name,
        isProduction: c.is_production === 1,
        purpose: c.purpose,
      }));

    return { entries: matchedEntries, credentials: matchedCredentials };
  }

  /**
   * 为前端 ⌘K / Ctrl+K 智能命令面板提供一次性的受控只读索引：
   * - 服务入口与缓存健康状态严格遵循成员服务访问白名单；
   * - 凭据仅返回当前成员有权访问的元数据，绝不返回密文或明文；
   * - 待办计数严格按角色隔离（待审建议仅目录维护者/负责人，交接清单仅负责人/审计员）。
   */
  getCommandIndex(ctx: AuthContext, teamId: string): CommandIndexResponse {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const isGrantManager = team.roles.includes('grant_manager');
    const canEditDir = isGrantManager || team.roles.includes('directory_maintainer');
    const canViewHandovers = isGrantManager || team.roles.includes('auditor');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );

    const recentRows = this.appDb.db
      .prepare('SELECT entry_id, opened_at FROM recent_entries WHERE user_id = ?')
      .all(ctx.user.id) as Array<{ entry_id: string; opened_at: number }>;
    const recentMap = new Map<string, number>();
    for (const r of recentRows) recentMap.set(r.entry_id, r.opened_at);

    const entries: CommandIndexEntryDto[] = [];
    if (scope.unrestricted || scope.allowedServiceIds.size > 0) {
      const envNameRows = this.appDb.db
        .prepare(
          `SELECT se.service_id, e.name AS env_name
           FROM service_environments se
           JOIN environments e ON e.id = se.env_id
           WHERE se.team_id = ?
           ORDER BY e.sort_order ASC`,
        )
        .all(teamId) as Array<{ service_id: string; env_name: string }>;
      const envNamesByService = new Map<string, string[]>();
      for (const row of envNameRows) {
        const list = envNamesByService.get(row.service_id) ?? [];
        if (!list.includes(row.env_name)) list.push(row.env_name);
        envNamesByService.set(row.service_id, list);
      }

      const entryRows = this.appDb.db
        .prepare(
          `SELECT en.id, en.team_id, en.service_env_id, se.service_id,
                  s.name AS service_name, s.group_name AS service_group,
                  s.aliases_json, s.tags_json, s.runbook_md,
                  s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                  u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                  se.env_id, e.name AS env_name, e.is_production,
                  en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at
           FROM entries en
           JOIN service_environments se ON se.id = en.service_env_id
           JOIN services s ON s.id = se.service_id
           JOIN environments e ON e.id = se.env_id
           LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
           LEFT JOIN users u ON u.id = m.user_id
           WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL
           ORDER BY e.sort_order ASC, en.sort_order ASC, s.name ASC`,
        )
        .all(teamId) as unknown as Array<
        RawEntryRow & { aliases_json: string; tags_json: string; runbook_md: string | null }
      >;

      for (const r of entryRows) {
        if (!scope.unrestricted && !scope.allowedServiceIds.has(r.service_id)) continue;
        entries.push({
          ...this.mapEntryRow(r, favs, credCounts),
          serviceAliases: JSON.parse(r.aliases_json) as string[],
          serviceTags: JSON.parse(r.tags_json) as string[],
          hasRunbook: Boolean((r.runbook_md ?? '').trim()),
          allEnvNames: envNamesByService.get(r.service_id) ?? [r.env_name],
          recentOpenedAt: recentMap.get(r.id) ?? null,
        });
      }
    }

    const now = Date.now();
    const DAY_MS = 86_400_000;
    const grantRows = this.appDb.db
      .prepare(
        `SELECT credential_id, action FROM credential_grants
         WHERE membership_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .all(team.membershipId, now) as Array<{ credential_id: string; action: 'reveal' | 'update' }>;
    const grantsByCred = new Map<string, Set<'reveal' | 'update'>>();
    for (const g of grantRows) {
      const set = grantsByCred.get(g.credential_id) ?? new Set<'reveal' | 'update'>();
      set.add(g.action);
      grantsByCred.set(g.credential_id, set);
    }

    const rawCreds = this.appDb.db
      .prepare(
        `SELECT c.id, c.name, c.kind, c.purpose, c.env_id, c.expires_at,
                e.name AS env_name, e.is_production
         FROM credentials c
         JOIN environments e ON e.id = c.env_id
         WHERE c.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
         ORDER BY e.is_production DESC, c.name ASC`,
      )
      .all(teamId) as Array<{
      id: string;
      name: string;
      kind: 'password' | 'api_key' | 'token' | 'ssh_key';
      purpose: string;
      env_id: string;
      expires_at: number | null;
      env_name: string;
      is_production: number;
    }>;

    const credentials: CommandIndexCredentialDto[] = [];
    let expiringCredentials = 0;
    for (const c of rawCreds) {
      const grants = grantsByCred.get(c.id);
      if (!isGrantManager && (!grants || grants.size === 0)) continue;
      const daysRemaining = c.expires_at === null ? null : Math.ceil((c.expires_at - now) / DAY_MS);
      const isExpired = c.expires_at !== null && c.expires_at <= now;
      if (daysRemaining !== null && daysRemaining <= 7) expiringCredentials++;
      credentials.push({
        id: c.id,
        name: c.name,
        kind: c.kind,
        envId: c.env_id,
        envName: c.env_name,
        isProduction: c.is_production === 1,
        purpose: c.purpose,
        daysRemaining,
        isExpired,
        canReveal: Boolean(grants?.has('reveal')),
        canUpdate: Boolean(grants?.has('update')),
      });
    }

    const monitorSnap = this.getMonitorSnapshot(ctx, teamId);
    const statuses: Record<string, EntryStatus> = {};
    let abnormalEntries = 0;
    for (const r of monitorSnap.results) {
      statuses[r.entryId] = r.status;
      if (isAbnormalStatus(r.status.state)) abnormalEntries++;
    }

    const pendingProposals = canEditDir
      ? (
          this.appDb.db
            .prepare("SELECT COUNT(*) AS cnt FROM mcp_proposals WHERE team_id = ? AND status = 'pending'")
            .get(teamId) as { cnt: number }
        ).cnt
      : 0;
    const openHandovers = canViewHandovers
      ? (
          this.appDb.db
            .prepare("SELECT COUNT(*) AS cnt FROM handover_checklists WHERE team_id = ? AND status = 'open'")
            .get(teamId) as { cnt: number }
        ).cnt
      : 0;

    const workspaces: CommandIndexWorkspaceDto[] = this.listWorkspaces(ctx, teamId).map((w) => ({
      id: w.id,
      name: w.name,
      description: w.description,
      scope: w.scope,
      icon: w.icon,
      color: w.color,
      envName: w.envName,
      isProduction: w.isProduction,
      entryCount: w.entries.length,
      abnormalCount: w.health.abnormal,
      serviceNames: Array.from(new Set(w.entries.map((item) => item.entry.serviceName))),
    }));

    return {
      entries,
      credentials,
      workspaces,
      statuses,
      todo: {
        expiringCredentials,
        pendingProposals,
        openHandovers,
        abnormalEntries,
      },
    };
  }

  private validateWorkspaceEntries(
    teamId: string,
    membershipId: string,
    roles: TeamRole[],
    entriesInput: Array<{ entryId: string; note: string }>,
    boundEnvId: string | null = null,
  ): Array<{ entryId: string; note: string }> {
    const scope = this.getMemberServiceAccessScope(teamId, membershipId, roles);
    const boundEnvRow = boundEnvId
      ? (this.appDb.db
          .prepare('SELECT id, name FROM environments WHERE id = ? AND team_id = ?')
          .get(boundEnvId, teamId) as { id: string; name: string } | undefined)
      : undefined;
    const deduped: Array<{ entryId: string; note: string }> = [];
    const seen = new Set<string>();
    const checkStmt = this.appDb.db.prepare(
      `SELECT en.id, se.service_id, se.env_id, e.name AS env_name, e.is_general
       FROM entries en
       JOIN service_environments se ON se.id = en.service_env_id
       JOIN services s ON s.id = se.service_id
       JOIN environments e ON e.id = se.env_id
       WHERE en.id = ? AND en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL`,
    );

    for (const item of entriesInput) {
      if (seen.has(item.entryId)) continue;
      const found = checkStmt.get(item.entryId, teamId) as
        | { id: string; service_id: string; env_id: string; env_name: string; is_general: number }
        | undefined;
      if (!found || (!scope.unrestricted && !scope.allowedServiceIds.has(found.service_id))) {
        throw badRequestError('工作空间包含不存在或无权访问的入口', 'INVALID_WORKSPACE_ENTRY');
      }
      // 绑定环境模式下仅允许该目标环境及通用（is_general=1）入口，防止测试工作空间混入生产入口
      if (boundEnvRow && found.env_id !== boundEnvRow.id && found.is_general !== 1) {
        throw badRequestError(
          `工作空间已绑定「${boundEnvRow.name}」环境，不能包含「${found.env_name}」环境的入口；如需跨环境组合请切换为「混合环境」`,
          'WORKSPACE_ENV_MISMATCH',
        );
      }
      seen.add(item.entryId);
      deduped.push({ entryId: item.entryId, note: item.note.trim() });
    }
    return deduped;
  }

  private isEnvCompatibleWithWorkspace(
    targetEnvId: string | null,
    targetIsGeneral: number | null | undefined,
    boundEnvId: string | null,
  ): boolean {
    if (!boundEnvId || !targetEnvId) return true;
    return targetEnvId === boundEnvId || targetIsGeneral === 1;
  }

  private hydrateWorkspaces(
    ctx: AuthContext,
    teamId: string,
    rows: Array<{
      id: string;
      team_id: string;
      scope: WorkspaceScope;
      owner_user_id: string;
      owner_display_name: string | null;
      name: string;
      description: string;
      icon: string;
      color: string;
      env_id: string | null;
      env_name: string | null;
      is_production: number | null;
      runbook_md: string;
      checklist_json: string;
      sort_order: number;
      created_at: number;
      updated_at: number;
    }>,
  ): WorkspaceDto[] {
    if (rows.length === 0) return [];
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const isGrantManager = team.roles.includes('grant_manager');
    const canEditDir = isGrantManager || team.roles.includes('directory_maintainer');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );
    const monitorSnap = this.getMonitorSnapshot(ctx, teamId);
    const statusByEntryId = new Map<string, EntryStatus>(
      monitorSnap.results.map((r) => [r.entryId, r.status]),
    );

    const wsBoundEnvById = new Map<string, string | null>(rows.map((r) => [r.id, r.env_id]));
    const workspaceIds = rows.map((r) => r.id);
    const placeholders = workspaceIds.map(() => '?').join(', ');
    const weRows = this.appDb.db
      .prepare(
        `SELECT we.workspace_id, we.sort_order AS ws_sort_order, we.note AS ws_note,
                en.id, en.team_id, en.service_env_id, se.service_id,
                s.name AS service_name, s.group_name AS service_group,
                s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                se.env_id, e.name AS env_name, e.is_production, e.is_general,
                en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at
         FROM workspace_entries we
         JOIN entries en ON en.id = we.entry_id
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE we.team_id = ? AND we.workspace_id IN (${placeholders})
           AND en.archived_at IS NULL AND s.archived_at IS NULL
         ORDER BY we.sort_order ASC, we.created_at ASC`,
      )
      .all(teamId, ...workspaceIds) as unknown as Array<
      RawEntryRow & {
        workspace_id: string;
        ws_sort_order: number;
        ws_note: string;
        is_general: number;
      }
    >;

    const itemsByWs = new Map<string, WorkspaceEntryItemDto[]>();
    for (const r of weRows) {
      // 自动过滤当前成员无权访问的服务，绝不暴露受限服务元数据
      if (!scope.unrestricted && !scope.allowedServiceIds.has(r.service_id)) continue;
      const boundEnvId = wsBoundEnvById.get(r.workspace_id) ?? null;
      const envMismatch = !this.isEnvCompatibleWithWorkspace(r.env_id, r.is_general, boundEnvId);
      const list = itemsByWs.get(r.workspace_id) ?? [];
      list.push({
        entryId: r.id,
        sortOrder: r.ws_sort_order,
        note: r.ws_note,
        entry: this.mapEntryRow(r, favs, credCounts),
        status: statusByEntryId.get(r.id) ?? null,
        envMismatch,
      });
      itemsByWs.set(r.workspace_id, list);
    }

    const wqlRows = this.appDb.db
      .prepare(
        `SELECT wql.workspace_id,
                q.id, q.team_id, q.service_id, s.name AS service_name,
                q.env_id, e.name AS env_name, e.is_production, e.is_general,
                q.label, q.url_template, q.host, q.params_json, q.description,
                q.sort_order, q.created_at, q.updated_at
         FROM workspace_quick_links wql
         JOIN service_quick_links q ON q.id = wql.quick_link_id AND q.team_id = wql.team_id
         JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
         LEFT JOIN environments e ON e.id = q.env_id
         WHERE wql.team_id = ? AND wql.workspace_id IN (${placeholders}) AND s.archived_at IS NULL
         ORDER BY wql.sort_order ASC, wql.created_at ASC`,
      )
      .all(teamId, ...workspaceIds) as Array<{
      workspace_id: string;
      id: string;
      team_id: string;
      service_id: string;
      service_name: string;
      env_id: string | null;
      env_name: string | null;
      is_production: number | null;
      is_general: number | null;
      label: string;
      url_template: string;
      host: string;
      params_json: string;
      description: string;
      sort_order: number;
      created_at: number;
      updated_at: number;
    }>;

    const quickLinksByWs = new Map<string, ServiceQuickLinkDto[]>();
    for (const q of wqlRows) {
      if (!scope.unrestricted && !scope.allowedServiceIds.has(q.service_id)) continue;
      const boundEnvId = wsBoundEnvById.get(q.workspace_id) ?? null;
      const envMismatch = !this.isEnvCompatibleWithWorkspace(q.env_id, q.is_general, boundEnvId);
      const list = quickLinksByWs.get(q.workspace_id) ?? [];
      list.push({
        ...this.mapQuickLinkRow(q),
        envMismatch,
      });
      quickLinksByWs.set(q.workspace_id, list);
    }

    return rows.map((w) => {
      const items = itemsByWs.get(w.id) ?? [];
      const wsQuickLinks = quickLinksByWs.get(w.id) ?? [];
      const envMismatchCount =
        items.filter((i) => i.envMismatch).length +
        wsQuickLinks.filter((q) => q.envMismatch).length;
      let healthy = 0;
      let abnormal = 0;
      let unchecked = 0;
      for (const item of items) {
        if (item.envMismatch) continue;
        const st = item.status;
        if (!st) {
          unchecked++;
        } else if (isAbnormalStatus(st.state)) {
          abnormal++;
        } else if (st.state === 'reachable' || st.state === 'redirect' || st.state === 'auth') {
          healthy++;
        } else {
          unchecked++;
        }
      }
      let checklist: WorkspaceChecklistItem[] = [];
      try {
        const parsed = JSON.parse(w.checklist_json);
        if (Array.isArray(parsed)) checklist = parsed as WorkspaceChecklistItem[];
      } catch {
        checklist = [];
      }

      const canEdit =
        w.scope === 'team' ? canEditDir : w.owner_user_id === ctx.user.id;

      return {
        id: w.id,
        teamId: w.team_id,
        scope: w.scope,
        ownerUserId: w.owner_user_id,
        ownerDisplayName: w.owner_display_name ?? '已离组用户',
        name: w.name,
        description: w.description,
        icon: w.icon,
        color: w.color,
        envId: w.env_id,
        envName: w.env_name,
        isProduction: w.is_production === 1,
        runbookMd: w.runbook_md,
        checklist,
        sortOrder: w.sort_order,
        entries: items,
        quickLinks: wsQuickLinks,
        envMismatchCount,
        health: {
          total: items.filter((i) => !i.envMismatch).length,
          healthy,
          abnormal,
          unchecked,
        },
        canEdit,
        createdAt: w.created_at,
        updatedAt: w.updated_at,
      };
    });
  }

  listWorkspaces(ctx: AuthContext, teamId: string): WorkspaceDto[] {
    this.identity.getTeamMembership(ctx, teamId);
    const rows = this.appDb.db
      .prepare(
        `SELECT w.id, w.team_id, w.scope, w.owner_user_id, u.display_name AS owner_display_name,
                w.name, w.description, w.icon, w.color, w.env_id,
                e.name AS env_name, e.is_production,
                w.runbook_md, w.checklist_json, w.sort_order, w.created_at, w.updated_at
         FROM workspaces w
         LEFT JOIN users u ON u.id = w.owner_user_id
         LEFT JOIN environments e ON e.id = w.env_id
         WHERE w.team_id = ? AND (w.scope = 'team' OR w.owner_user_id = ?)
         ORDER BY CASE WHEN w.scope = 'team' THEN 0 ELSE 1 END ASC,
                  w.sort_order ASC,
                  w.updated_at DESC`,
      )
      .all(teamId, ctx.user.id) as Array<{
      id: string;
      team_id: string;
      scope: WorkspaceScope;
      owner_user_id: string;
      owner_display_name: string | null;
      name: string;
      description: string;
      icon: string;
      color: string;
      env_id: string | null;
      env_name: string | null;
      is_production: number | null;
      runbook_md: string;
      checklist_json: string;
      sort_order: number;
      created_at: number;
      updated_at: number;
    }>;

    return this.hydrateWorkspaces(ctx, teamId, rows);
  }

  getWorkspace(ctx: AuthContext, teamId: string, workspaceId: string): WorkspaceDto {
    this.identity.getTeamMembership(ctx, teamId);
    const row = this.appDb.db
      .prepare(
        `SELECT w.id, w.team_id, w.scope, w.owner_user_id, u.display_name AS owner_display_name,
                w.name, w.description, w.icon, w.color, w.env_id,
                e.name AS env_name, e.is_production,
                w.runbook_md, w.checklist_json, w.sort_order, w.created_at, w.updated_at
         FROM workspaces w
         LEFT JOIN users u ON u.id = w.owner_user_id
         LEFT JOIN environments e ON e.id = w.env_id
         WHERE w.id = ? AND w.team_id = ? AND (w.scope = 'team' OR w.owner_user_id = ?)`,
      )
      .get(workspaceId, teamId, ctx.user.id) as
      | {
          id: string;
          team_id: string;
          scope: WorkspaceScope;
          owner_user_id: string;
          owner_display_name: string | null;
          name: string;
          description: string;
          icon: string;
          color: string;
          env_id: string | null;
          env_name: string | null;
          is_production: number | null;
          runbook_md: string;
          checklist_json: string;
          sort_order: number;
          created_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) throw notFoundError('工作空间不存在或无权访问');
    return this.hydrateWorkspaces(ctx, teamId, [row])[0]!;
  }

  createWorkspace(
    ctx: AuthContext,
    teamId: string,
    input: CreateWorkspaceRequest,
    requestId: string,
  ): WorkspaceDto {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const canEditDir =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');
    if (input.scope === 'team' && !canEditDir) {
      throw forbiddenError('仅目录维护者或团队授权负责人可创建团队共享工作空间');
    }

    const envId = input.envId ?? null;
    if (envId) {
      const envOk = this.appDb.db
        .prepare('SELECT 1 FROM environments WHERE id = ? AND team_id = ?')
        .get(envId, teamId);
      if (!envOk) throw badRequestError('所选绑定环境不存在于当前团队', 'ENV_NOT_FOUND');
    }

    const validatedEntries = this.validateWorkspaceEntries(
      teamId,
      team.membershipId,
      team.roles,
      input.entries,
      envId,
    );
    const validatedQuickLinkIds = this.validateWorkspaceQuickLinks(
      teamId,
      team.membershipId,
      team.roles,
      input.quickLinkIds ?? [],
      envId,
    );

    const id = generateId('ws');
    const now = Date.now();
    const maxSort = (
      this.appDb.db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM workspaces WHERE team_id = ? AND scope = ?')
        .get(teamId, input.scope) as { m: number }
    ).m;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO workspaces (
             id, team_id, scope, owner_user_id, name, description, icon, color,
             env_id, runbook_md, checklist_json, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          teamId,
          input.scope,
          ctx.user.id,
          input.name.trim(),
          input.description.trim(),
          input.icon.trim(),
          input.color.trim(),
          envId,
          input.runbookMd,
          JSON.stringify(input.checklist),
          maxSort + 10,
          now,
          now,
        );

      const insEntry = this.appDb.db.prepare(
        `INSERT INTO workspace_entries (workspace_id, team_id, entry_id, sort_order, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      validatedEntries.forEach((item, idx) => {
        insEntry.run(id, teamId, item.entryId, idx, item.note, now);
      });

      if (validatedQuickLinkIds.length > 0) {
        const insQl = this.appDb.db.prepare(
          `INSERT INTO workspace_quick_links (workspace_id, team_id, quick_link_id, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        validatedQuickLinkIds.forEach((qlId, idx) => {
          insQl.run(id, teamId, qlId, idx, now);
        });
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: input.scope === 'team' ? '创建团队工作空间' : '创建个人工作空间',
        objectType: 'workspace',
        objectId: id,
        objectLabel: `${input.name.trim()}（${validatedEntries.length} 个入口）`,
        result: 'success',
      });
    });

    return this.getWorkspace(ctx, teamId, id);
  }

  updateWorkspace(
    ctx: AuthContext,
    teamId: string,
    workspaceId: string,
    input: UpdateWorkspaceRequest,
    requestId: string,
  ): WorkspaceDto {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const canEditDir =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');
    const existing = this.appDb.db
      .prepare('SELECT * FROM workspaces WHERE id = ? AND team_id = ?')
      .get(workspaceId, teamId) as
      | {
          id: string;
          team_id: string;
          scope: WorkspaceScope;
          owner_user_id: string;
          name: string;
          description: string;
          icon: string;
          color: string;
          env_id: string | null;
          runbook_md: string;
          checklist_json: string;
        }
      | undefined;

    if (!existing) throw notFoundError('工作空间不存在或无权访问');
    if (existing.scope === 'personal' && existing.owner_user_id !== ctx.user.id) {
      throw notFoundError('工作空间不存在或无权访问');
    }
    if (existing.scope === 'team' && !canEditDir) {
      throw forbiddenError('仅目录维护者或团队授权负责人可编辑团队共享工作空间');
    }

    const nextScope = input.scope ?? existing.scope;
    if (nextScope !== existing.scope && !canEditDir) {
      throw forbiddenError('仅目录维护者或团队授权负责人可变更工作空间共享范围');
    }

    const nextEnvId = input.envId !== undefined ? input.envId : existing.env_id;
    if (nextEnvId) {
      const envOk = this.appDb.db
        .prepare('SELECT 1 FROM environments WHERE id = ? AND team_id = ?')
        .get(nextEnvId, teamId);
      if (!envOk) throw badRequestError('所选绑定环境不存在于当前团队', 'ENV_NOT_FOUND');
    }

    const validatedEntries =
      input.entries !== undefined
        ? this.validateWorkspaceEntries(
            teamId,
            team.membershipId,
            team.roles,
            input.entries,
            nextEnvId,
          )
        : null;
    const validatedQuickLinkIds =
      input.quickLinkIds !== undefined
        ? this.validateWorkspaceQuickLinks(
            teamId,
            team.membershipId,
            team.roles,
            input.quickLinkIds,
            nextEnvId,
          )
        : null;

    // 仅切换绑定环境而未同时提交 entries/quickLinkIds 时，同样核验已有入口与快捷模板是否满足新环境约束
    if (nextEnvId && nextEnvId !== existing.env_id) {
      if (validatedEntries === null) {
        const curEntries = this.appDb.db
          .prepare('SELECT entry_id, note FROM workspace_entries WHERE workspace_id = ? AND team_id = ?')
          .all(workspaceId, teamId) as Array<{ entry_id: string; note: string }>;
        this.validateWorkspaceEntries(
          teamId,
          team.membershipId,
          team.roles,
          curEntries.map((r) => ({ entryId: r.entry_id, note: r.note })),
          nextEnvId,
        );
      }
      if (validatedQuickLinkIds === null) {
        const curQls = this.appDb.db
          .prepare('SELECT quick_link_id FROM workspace_quick_links WHERE workspace_id = ? AND team_id = ?')
          .all(workspaceId, teamId) as Array<{ quick_link_id: string }>;
        this.validateWorkspaceQuickLinks(
          teamId,
          team.membershipId,
          team.roles,
          curQls.map((r) => r.quick_link_id),
          nextEnvId,
        );
      }
    }

    const now = Date.now();
    const nextName = input.name?.trim() ?? existing.name;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `UPDATE workspaces
           SET scope = ?, name = ?, description = ?, icon = ?, color = ?,
               env_id = ?, runbook_md = ?, checklist_json = ?, updated_at = ?
           WHERE id = ? AND team_id = ?`,
        )
        .run(
          nextScope,
          nextName,
          input.description !== undefined ? input.description.trim() : existing.description,
          input.icon?.trim() ?? existing.icon,
          input.color?.trim() ?? existing.color,
          nextEnvId,
          input.runbookMd !== undefined ? input.runbookMd : existing.runbook_md,
          input.checklist !== undefined ? JSON.stringify(input.checklist) : existing.checklist_json,
          now,
          workspaceId,
          teamId,
        );

      if (validatedEntries !== null) {
        this.appDb.db
          .prepare('DELETE FROM workspace_entries WHERE workspace_id = ? AND team_id = ?')
          .run(workspaceId, teamId);
        const insEntry = this.appDb.db.prepare(
          `INSERT INTO workspace_entries (workspace_id, team_id, entry_id, sort_order, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        validatedEntries.forEach((item, idx) => {
          insEntry.run(workspaceId, teamId, item.entryId, idx, item.note, now);
        });
      }

      if (validatedQuickLinkIds !== null) {
        this.appDb.db
          .prepare('DELETE FROM workspace_quick_links WHERE workspace_id = ? AND team_id = ?')
          .run(workspaceId, teamId);
        const insQl = this.appDb.db.prepare(
          `INSERT INTO workspace_quick_links (workspace_id, team_id, quick_link_id, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        validatedQuickLinkIds.forEach((qlId, idx) => {
          insQl.run(workspaceId, teamId, qlId, idx, now);
        });
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新工作空间',
        objectType: 'workspace',
        objectId: workspaceId,
        objectLabel: nextName,
        result: 'success',
      });
    });

    return this.getWorkspace(ctx, teamId, workspaceId);
  }

  deleteWorkspace(
    ctx: AuthContext,
    teamId: string,
    workspaceId: string,
    requestId: string,
  ): void {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const canEditDir =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');
    const existing = this.appDb.db
      .prepare('SELECT id, scope, owner_user_id, name FROM workspaces WHERE id = ? AND team_id = ?')
      .get(workspaceId, teamId) as
      | { id: string; scope: WorkspaceScope; owner_user_id: string; name: string }
      | undefined;

    if (!existing) throw notFoundError('工作空间不存在或无权访问');
    if (existing.scope === 'personal' && existing.owner_user_id !== ctx.user.id) {
      throw notFoundError('工作空间不存在或无权访问');
    }
    if (existing.scope === 'team' && !canEditDir) {
      throw forbiddenError('仅目录维护者或团队授权负责人可删除团队共享工作空间');
    }

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('DELETE FROM workspaces WHERE id = ? AND team_id = ?')
        .run(workspaceId, teamId);

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '删除工作空间',
        objectType: 'workspace',
        objectId: workspaceId,
        objectLabel: existing.name,
        result: 'success',
      });
    });
  }

  openWorkspaceEntry(
    ctx: AuthContext, teamId: string, workspaceId: string, entryId: string, requestId: string,
  ): OpenEntryResponse {
    // 以点击时的成员权限与环境为准，旧页面中的入口可能已被移除或迁移。
    const item = this.getWorkspace(ctx, teamId, workspaceId).entries.find((e) => e.entryId === entryId);
    if (!item) throw notFoundError('工作空间入口不存在或无权访问');
    if (item.envMismatch) {
      throw conflictError('入口所属环境已变更，请刷新工作空间后重新配置', 'WORKSPACE_ENV_MISMATCH');
    }
    return this.openEntry(ctx, entryId, requestId);
  }

  openWorkspace(
    ctx: AuthContext,
    teamId: string,
    workspaceId: string,
    requestId: string,
  ): OpenWorkspaceResponse {
    const ws = this.getWorkspace(ctx, teamId, workspaceId);
    const validatedList: OpenWorkspaceResponse['entries'] = [];
    let skippedCount = 0;
    let envMismatchSkippedCount = 0;

    for (const item of ws.entries) {
      // 实时二次校验：入口后续若已移出工作空间绑定环境，严禁返回或直接打开
      if (item.envMismatch) {
        skippedCount++;
        envMismatchSkippedCount++;
        continue;
      }
      try {
        const validated = validateEntryUrl(item.entry.url, this.config);
        validatedList.push({
          entryId: item.entry.id,
          serviceName: item.entry.serviceName,
          envName: item.entry.envName,
          label: item.entry.label,
          url: validated.url,
          host: validated.host,
          isLegacyHttp: validated.isLegacyHttp,
          warning: validated.isLegacyHttp
            ? '该地址为管理员放行的遗留 HTTP 内网主机，传输未加密，请勿在不受信网络中输入敏感信息。'
            : null,
        });
      } catch {
        skippedCount++;
      }
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      const upsertRecent = this.appDb.db.prepare(
        `INSERT INTO recent_entries (user_id, entry_id, opened_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, entry_id) DO UPDATE SET opened_at = excluded.opened_at`,
      );
      validatedList.forEach((item, idx) => {
        // 保持微小的毫秒递减，确保最近访问顺序与工作空间配置顺序一致
        upsertRecent.run(ctx.user.id, item.entryId, now - idx);
      });
      if (validatedList.length > 0) {
        this.appDb.db
          .prepare(
            `DELETE FROM recent_entries
             WHERE user_id = ? AND entry_id NOT IN (
               SELECT entry_id FROM recent_entries WHERE user_id = ? ORDER BY opened_at DESC LIMIT 20
             )`,
          )
          .run(ctx.user.id, ctx.user.id);
      }

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '打开工作空间',
        objectType: 'workspace',
        objectId: ws.id,
        objectLabel: `${ws.name}（打开 ${validatedList.length} 个入口${skippedCount > 0 ? `，跳过 ${skippedCount} 个${envMismatchSkippedCount > 0 ? `含 ${envMismatchSkippedCount} 个环境已变更` : ''}` : ''}）`,
        result: 'success',
      });
    });

    return {
      workspaceId: ws.id,
      workspaceName: ws.name,
      entries: validatedList,
      skippedCount,
      envMismatchSkippedCount,
    };
  }

  private getRegisteredTeamHosts(teamId: string): Set<string> {
    const rows = this.appDb.db
      .prepare(
        `SELECT DISTINCT LOWER(en.host) AS host
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL`,
      )
      .all(teamId) as Array<{ host: string }>;
    return new Set(rows.map((r) => r.host));
  }

  private normalizeQuickLinkParams(
    paramNames: string[],
    inputParams: QuickLinkParam[],
  ): QuickLinkParam[] {
    const defaultLabels: Record<string, { label: string; placeholder: string }> = {
      orderNo: { label: '订单号', placeholder: '如：202612250001' },
      orderId: { label: '订单编号', placeholder: '输入订单编号' },
      traceId: { label: '链路 ID', placeholder: '输入 TraceId' },
      txId: { label: '交易流水号', placeholder: '输入交易流水号' },
      tradeNo: { label: '交易单号', placeholder: '输入交易单号' },
      project: { label: '项目名', placeholder: '如：pharos-deck' },
      mr: { label: 'MR 编号', placeholder: '如：128' },
      pr: { label: 'PR 编号', placeholder: '如：128' },
      userId: { label: '用户 ID', placeholder: '输入用户 ID' },
      batchNo: { label: '批次号', placeholder: '输入批处理批次号' },
      keyword: { label: '关键词', placeholder: '输入检索关键词' },
      q: { label: '查询词', placeholder: '输入查询关键词' },
    };
    const byName = new Map(inputParams.map((p) => [p.name, p]));
    return paramNames.map((name) => {
      const provided = byName.get(name);
      const fallback = defaultLabels[name];
      return {
        name,
        label: provided?.label.trim() || fallback?.label || name,
        placeholder: provided?.placeholder.trim() ?? fallback?.placeholder ?? `输入 ${name}`,
      };
    });
  }

  private mapQuickLinkRow(row: {
    id: string;
    team_id: string;
    service_id: string;
    service_name?: string;
    env_id: string | null;
    env_name: string | null;
    is_production: number | null;
    label: string;
    url_template: string;
    host: string;
    params_json: string;
    description: string;
    sort_order: number;
    created_at: number;
    updated_at: number;
  }): ServiceQuickLinkDto {
    let params: QuickLinkParam[] = [];
    try {
      const parsed = JSON.parse(row.params_json);
      if (Array.isArray(parsed)) params = parsed as QuickLinkParam[];
    } catch {
      params = [];
    }
    return {
      id: row.id,
      teamId: row.team_id,
      serviceId: row.service_id,
      ...(row.service_name !== undefined ? { serviceName: row.service_name } : {}),
      envId: row.env_id,
      envName: row.env_name,
      isProduction: row.is_production === 1,
      label: row.label,
      urlTemplate: row.url_template,
      host: row.host,
      params,
      description: row.description,
      sortOrder: row.sort_order,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private loadQuickLinksByService(
    teamId: string,
    scope: { unrestricted: true } | { unrestricted: false; allowedServiceIds: Set<string> },
    onlyServiceId?: string,
  ): Map<string, ServiceQuickLinkDto[]> {
    const map = new Map<string, ServiceQuickLinkDto[]>();
    if (!scope.unrestricted && scope.allowedServiceIds.size === 0) return map;

    const sql = onlyServiceId
      ? `SELECT q.id, q.team_id, q.service_id, s.name AS service_name,
                q.env_id, e.name AS env_name, e.is_production,
                q.label, q.url_template, q.host, q.params_json, q.description,
                q.sort_order, q.created_at, q.updated_at
         FROM service_quick_links q
         JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
         LEFT JOIN environments e ON e.id = q.env_id
         WHERE q.team_id = ? AND q.service_id = ? AND s.archived_at IS NULL
         ORDER BY q.sort_order ASC, q.created_at ASC`
      : `SELECT q.id, q.team_id, q.service_id, s.name AS service_name,
                q.env_id, e.name AS env_name, e.is_production,
                q.label, q.url_template, q.host, q.params_json, q.description,
                q.sort_order, q.created_at, q.updated_at
         FROM service_quick_links q
         JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
         LEFT JOIN environments e ON e.id = q.env_id
         WHERE q.team_id = ? AND s.archived_at IS NULL
         ORDER BY s.name ASC, q.sort_order ASC, q.created_at ASC`;

    const rows = (
      onlyServiceId
        ? this.appDb.db.prepare(sql).all(teamId, onlyServiceId)
        : this.appDb.db.prepare(sql).all(teamId)
    ) as Array<{
      id: string;
      team_id: string;
      service_id: string;
      service_name: string;
      env_id: string | null;
      env_name: string | null;
      is_production: number | null;
      label: string;
      url_template: string;
      host: string;
      params_json: string;
      description: string;
      sort_order: number;
      created_at: number;
      updated_at: number;
    }>;

    for (const r of rows) {
      if (!scope.unrestricted && !scope.allowedServiceIds.has(r.service_id)) continue;
      const dto = this.mapQuickLinkRow(r);
      const list = map.get(r.service_id) ?? [];
      list.push(dto);
      map.set(r.service_id, list);
    }
    return map;
  }

  private validateWorkspaceQuickLinks(
    teamId: string,
    membershipId: string,
    roles: TeamRole[],
    quickLinkIds: string[],
    boundEnvId: string | null = null,
  ): string[] {
    const scope = this.getMemberServiceAccessScope(teamId, membershipId, roles);
    const boundEnvRow = boundEnvId
      ? (this.appDb.db
          .prepare('SELECT id, name FROM environments WHERE id = ? AND team_id = ?')
          .get(boundEnvId, teamId) as { id: string; name: string } | undefined)
      : undefined;
    const deduped: string[] = [];
    const seen = new Set<string>();
    const checkStmt = this.appDb.db.prepare(
      `SELECT q.id, q.service_id, q.env_id, e.name AS env_name, e.is_general
       FROM service_quick_links q
       JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
       LEFT JOIN environments e ON e.id = q.env_id
       WHERE q.id = ? AND q.team_id = ? AND s.archived_at IS NULL`,
    );
    for (const id of quickLinkIds) {
      if (seen.has(id)) continue;
      const row = checkStmt.get(id, teamId) as
        | { id: string; service_id: string; env_id: string | null; env_name: string | null; is_general: number | null }
        | undefined;
      if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
        throw badRequestError(
          '工作空间包含不存在或无权访问的参数化快捷入口',
          'INVALID_WORKSPACE_QUICK_LINK',
        );
      }
      if (boundEnvRow && row.env_id && row.env_id !== boundEnvRow.id && row.is_general !== 1) {
        throw badRequestError(
          `工作空间已绑定「${boundEnvRow.name}」环境，不能关联限定为「${row.env_name ?? '其他'}」环境的快捷入口`,
          'WORKSPACE_ENV_MISMATCH',
        );
      }
      seen.add(id);
      deduped.push(id);
    }
    return deduped;
  }

  listQuickLinks(
    ctx: AuthContext,
    teamId: string,
    options: { serviceId?: string } = {},
  ): ServiceQuickLinkDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const byService = this.loadQuickLinksByService(teamId, scope, options.serviceId);
    const out: ServiceQuickLinkDto[] = [];
    for (const list of byService.values()) out.push(...list);
    return out;
  }

  createQuickLink(
    ctx: AuthContext,
    teamId: string,
    serviceId: string,
    input: CreateQuickLinkRequest,
    requestId: string,
  ): ServiceQuickLinkDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const svc = this.appDb.db
      .prepare('SELECT id, name FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL')
      .get(serviceId, teamId) as { id: string; name: string } | undefined;
    if (!svc) throw notFoundError('服务不存在或已归档');

    const envId = input.envId ?? null;
    if (envId) {
      const envOk = this.appDb.db
        .prepare('SELECT 1 FROM environments WHERE id = ? AND team_id = ?')
        .get(envId, teamId);
      if (!envOk) throw badRequestError('所选环境不存在于当前团队', 'ENV_NOT_FOUND');
    }

    const registeredHosts = this.getRegisteredTeamHosts(teamId);
    const validated = validateQuickLinkTemplate(input.urlTemplate, this.config, registeredHosts);
    const normalizedParams = this.normalizeQuickLinkParams(validated.paramNames, input.params);

    const id = generateId('qlk');
    const now = Date.now();
    const maxSort = (
      this.appDb.db
        .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM service_quick_links WHERE service_id = ? AND team_id = ?')
        .get(serviceId, teamId) as { m: number }
    ).m;

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO service_quick_links (
             id, team_id, service_id, env_id, label, url_template, host,
             params_json, description, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          teamId,
          serviceId,
          envId,
          input.label.trim(),
          validated.urlTemplate,
          validated.host,
          JSON.stringify(normalizedParams),
          input.description.trim(),
          maxSort + 1,
          now,
          now,
        );

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '新增参数化快捷入口',
        objectType: 'quick_link',
        objectId: id,
        objectLabel: `${svc.name} / ${input.label.trim()} (${validated.host})`,
        result: 'success',
      });
    });

    return this.loadQuickLinksByService(teamId, { unrestricted: true }, serviceId)
      .get(serviceId)!
      .find((q) => q.id === id)!;
  }

  updateQuickLink(
    ctx: AuthContext,
    teamId: string,
    quickLinkId: string,
    input: UpdateQuickLinkRequest,
    requestId: string,
  ): ServiceQuickLinkDto {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare(
        `SELECT q.*, s.name AS service_name
         FROM service_quick_links q
         JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
         WHERE q.id = ? AND q.team_id = ? AND s.archived_at IS NULL`,
      )
      .get(quickLinkId, teamId) as
      | {
          id: string;
          team_id: string;
          service_id: string;
          service_name: string;
          env_id: string | null;
          label: string;
          url_template: string;
          host: string;
          params_json: string;
          description: string;
          sort_order: number;
        }
      | undefined;
    if (!existing) throw notFoundError('参数化快捷入口不存在');

    const nextEnvId = input.envId !== undefined ? input.envId : existing.env_id;
    if (nextEnvId) {
      const envOk = this.appDb.db
        .prepare('SELECT 1 FROM environments WHERE id = ? AND team_id = ?')
        .get(nextEnvId, teamId);
      if (!envOk) throw badRequestError('所选环境不存在于当前团队', 'ENV_NOT_FOUND');
    }

    const nextTemplate = input.urlTemplate?.trim() ?? existing.url_template;
    const registeredHosts = this.getRegisteredTeamHosts(teamId);
    const validated = validateQuickLinkTemplate(nextTemplate, this.config, registeredHosts);
    const prevParams = JSON.parse(existing.params_json) as QuickLinkParam[];
    const normalizedParams = this.normalizeQuickLinkParams(
      validated.paramNames,
      input.params ?? prevParams,
    );
    const nextLabel = input.label?.trim() ?? existing.label;
    const nextDesc = input.description !== undefined ? input.description.trim() : existing.description;
    const nextSort = input.sortOrder ?? existing.sort_order;
    const now = Date.now();

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `UPDATE service_quick_links
           SET env_id = ?, label = ?, url_template = ?, host = ?, params_json = ?,
               description = ?, sort_order = ?, updated_at = ?
           WHERE id = ? AND team_id = ?`,
        )
        .run(
          nextEnvId,
          nextLabel,
          validated.urlTemplate,
          validated.host,
          JSON.stringify(normalizedParams),
          nextDesc,
          nextSort,
          now,
          quickLinkId,
          teamId,
        );

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '编辑参数化快捷入口',
        objectType: 'quick_link',
        objectId: quickLinkId,
        objectLabel: `${existing.service_name} / ${nextLabel} (${validated.host})`,
        result: 'success',
      });
    });

    return this.loadQuickLinksByService(teamId, { unrestricted: true }, existing.service_id)
      .get(existing.service_id)!
      .find((q) => q.id === quickLinkId)!;
  }

  deleteQuickLink(
    ctx: AuthContext,
    teamId: string,
    quickLinkId: string,
    requestId: string,
  ): void {
    this.identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const existing = this.appDb.db
      .prepare(
        `SELECT q.id, q.label, s.name AS service_name
         FROM service_quick_links q
         JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
         WHERE q.id = ? AND q.team_id = ?`,
      )
      .get(quickLinkId, teamId) as { id: string; label: string; service_name: string } | undefined;
    if (!existing) throw notFoundError('参数化快捷入口不存在');

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('DELETE FROM service_quick_links WHERE id = ? AND team_id = ?')
        .run(quickLinkId, teamId);
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '删除参数化快捷入口',
        objectType: 'quick_link',
        objectId: quickLinkId,
        objectLabel: `${existing.service_name} / ${existing.label}`,
        result: 'success',
      });
    });
  }

  openQuickLink(
    ctx: AuthContext,
    teamId: string,
    quickLinkId: string,
    input: OpenQuickLinkRequest,
    requestId: string,
  ): OpenQuickLinkResponse {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const row = this.appDb.db
      .prepare(
        `SELECT q.id, q.service_id, q.label, q.url_template, q.host,
                s.name AS service_name, e.name AS env_name
         FROM service_quick_links q
         JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
         LEFT JOIN environments e ON e.id = q.env_id
         WHERE q.id = ? AND q.team_id = ? AND s.archived_at IS NULL`,
      )
      .get(quickLinkId, teamId) as
      | {
          id: string;
          service_id: string;
          label: string;
          url_template: string;
          host: string;
          service_name: string;
          env_name: string | null;
        }
      | undefined;
    if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
      throw notFoundError('参数化快捷入口不存在或无权访问');
    }

    const registeredHosts = this.getRegisteredTeamHosts(teamId);
    if (!registeredHosts.has(row.host.toLowerCase())) {
      throw badRequestError(
        `主机 ${row.host} 当前已无有效登记入口，已拦截跳转`,
        'TEMPLATE_HOST_NOT_REGISTERED',
      );
    }

    const rendered = renderQuickLinkTemplate(row.url_template, input.params, this.config);

    // 审计仅记录元数据，绝不写入用户填入的参数明文
    this.appDb.transaction(() => {
      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '参数化快捷查询',
        objectType: 'quick_link',
        objectId: row.id,
        objectLabel: `${row.service_name} / ${row.label} (${rendered.host})`,
        result: 'success',
      });
    });

    return {
      quickLinkId: row.id,
      serviceId: row.service_id,
      serviceName: row.service_name,
      envName: row.env_name,
      label: row.label,
      url: rendered.url,
      host: rendered.host,
      isLegacyHttp: rendered.isLegacyHttp,
      warning: rendered.isLegacyHttp
        ? '该地址为管理员放行的遗留 HTTP 内网主机，传输未加密，请勿在不受信网络中输入敏感信息。'
        : null,
    };
  }

  openQuickLinksBatch(
    ctx: AuthContext,
    teamId: string,
    input: BatchOpenQuickLinksRequest,
    requestId: string,
  ): BatchOpenQuickLinksResponse {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    const registeredHosts = this.getRegisteredTeamHosts(teamId);
    const uniqueIds = Array.from(new Set(input.quickLinkIds));

    const fetchStmt = this.appDb.db.prepare(
      `SELECT q.id, q.service_id, q.label, q.url_template, q.host,
              s.name AS service_name, e.name AS env_name
       FROM service_quick_links q
       JOIN services s ON s.id = q.service_id AND s.team_id = q.team_id
       LEFT JOIN environments e ON e.id = q.env_id
       WHERE q.id = ? AND q.team_id = ? AND s.archived_at IS NULL`,
    );

    const items: OpenQuickLinkResponse[] = [];
    let skippedCount = 0;

    for (const qlId of uniqueIds) {
      const row = fetchStmt.get(qlId, teamId) as
        | {
            id: string;
            service_id: string;
            label: string;
            url_template: string;
            host: string;
            service_name: string;
            env_name: string | null;
          }
        | undefined;
      if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
        continue;
      }
      if (!registeredHosts.has(row.host.toLowerCase())) {
        skippedCount++;
        continue;
      }
      try {
        const rendered = renderQuickLinkTemplate(row.url_template, input.params, this.config);
        items.push({
          quickLinkId: row.id,
          serviceId: row.service_id,
          serviceName: row.service_name,
          envName: row.env_name,
          label: row.label,
          url: rendered.url,
          host: rendered.host,
          isLegacyHttp: rendered.isLegacyHttp,
          warning: rendered.isLegacyHttp
            ? '该地址为管理员放行的遗留 HTTP 内网主机，传输未加密，请勿在不受信网络中输入敏感信息。'
            : null,
        });
      } catch {
        skippedCount++;
      }
    }

    if (items.length > 0) {
      this.appDb.transaction(() => {
        this.audit.record({
          requestId,
          teamId,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '跨系统快捷联查',
          objectType: 'quick_link',
          objectId: items[0]!.quickLinkId,
          objectLabel: `联查 ${items.length} 个入口（${items.map((i) => i.label).slice(0, 4).join(' / ')}）`,
          result: 'success',
        });
      });
    }

    return { items, skippedCount };
  }

  openWorkspaceQuickLinks(
    ctx: AuthContext,
    teamId: string,
    workspaceId: string,
    input: OpenWorkspaceQuickLinksRequest,
    requestId: string,
  ): OpenWorkspaceQuickLinksResponse {
    const ws = this.getWorkspace(ctx, teamId, workspaceId);
    const allowedIdSet = input.quickLinkIds?.length ? new Set(input.quickLinkIds) : null;
    const targets = ws.quickLinks.filter((q) => !allowedIdSet || allowedIdSet.has(q.id));
    const registeredHosts = this.getRegisteredTeamHosts(teamId);

    const items: OpenQuickLinkResponse[] = [];
    let skippedCount = 0;
    let envMismatchSkippedCount = 0;
    for (const q of targets) {
      // 实时二次校验：快捷模板后续若已变更环境不再匹配绑定环境，禁止打开
      if (q.envMismatch) {
        skippedCount++;
        envMismatchSkippedCount++;
        continue;
      }
      if (!registeredHosts.has(q.host.toLowerCase())) {
        skippedCount++;
        continue;
      }
      // 仅渲染当前已提供全部必需参数的模板，支持工作空间内包含不同参数集的联查模板
      const hasAllParams = q.params.every(
        (p) => typeof input.params[p.name] === 'string' && input.params[p.name]!.trim().length > 0,
      );
      if (!hasAllParams) {
        skippedCount++;
        continue;
      }
      try {
        const rendered = renderQuickLinkTemplate(q.urlTemplate, input.params, this.config);
        items.push({
          quickLinkId: q.id,
          serviceId: q.serviceId,
          serviceName: q.serviceName ?? '',
          envName: q.envName,
          label: q.label,
          url: rendered.url,
          host: rendered.host,
          isLegacyHttp: rendered.isLegacyHttp,
          warning: rendered.isLegacyHttp
            ? '该地址为管理员放行的遗留 HTTP 内网主机，传输未加密，请勿在不受信网络中输入敏感信息。'
            : null,
        });
      } catch {
        skippedCount++;
      }
    }

    if (items.length > 0) {
      this.appDb.transaction(() => {
        this.audit.record({
          requestId,
          teamId,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '工作空间跨系统联查',
          objectType: 'workspace',
          objectId: ws.id,
          objectLabel: `${ws.name}（联查 ${items.length} 个快捷入口）`,
          result: 'success',
        });
      });
    }

    return {
      workspaceId: ws.id,
      workspaceName: ws.name,
      items,
      skippedCount,
      envMismatchSkippedCount,
    };
  }

  getMonitorSnapshot(ctx: AuthContext, teamId: string): MonitorSnapshot {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const snap = this.monitor.snapshot(teamId);
    const healthAgg = this.health?.getTeamEntryHealthCards(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    if (scope.unrestricted) {
      return {
        ...snap,
        ...(healthAgg ?? {}),
      };
    }
    if (scope.allowedServiceIds.size === 0 || snap.results.length === 0) {
      return {
        ...snap,
        results: [],
        ...(healthAgg ?? {}),
      };
    }
    const allowedEntryRows = this.appDb.db
      .prepare(
        `SELECT en.id
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN member_service_access msa
           ON msa.service_id = se.service_id AND msa.team_id = en.team_id AND msa.membership_id = ?
         WHERE en.team_id = ? AND en.archived_at IS NULL`,
      )
      .all(team.membershipId, teamId) as Array<{ id: string }>;
    const allowedEntryIds = new Set(allowedEntryRows.map((r) => r.id));
    return {
      ...snap,
      results: snap.results.filter((r) => allowedEntryIds.has(r.entryId)),
      ...(healthAgg ?? {}),
    };
  }

  checkEntryStatus(ctx: AuthContext, teamId: string, entryId: string) {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    // 始终从当前团队的有效入口读取地址，不接收客户端提供的请求目标。
    const row = this.appDb.db
      .prepare(
        `SELECT en.url, s.id AS service_id FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         WHERE en.id = ? AND en.team_id = ? AND s.team_id = ?
           AND en.archived_at IS NULL AND s.archived_at IS NULL`,
      )
      .get(entryId, teamId, teamId) as { url: string; service_id: string } | undefined;
    if (!row || (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id))) {
      throw notFoundError('入口不存在');
    }
    return this.monitor.check(teamId, { id: entryId, url: row.url });
  }

  openEntry(ctx: AuthContext, entryId: string, requestId: string): OpenEntryResponse {
    const row = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, se.service_id, en.label, en.url, en.host, en.is_legacy_http,
                en.archived_at AS entry_archived, s.archived_at AS service_archived,
                s.name AS service_name, e.name AS env_name
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE en.id = ?`,
      )
      .get(entryId) as
      | {
          id: string;
          team_id: string;
          service_id: string;
          label: string;
          url: string;
          host: string;
          is_legacy_http: number;
          entry_archived: number | null;
          service_archived: number | null;
          service_name: string;
          env_name: string;
        }
      | undefined;

    if (!row || row.entry_archived !== null || row.service_archived !== null) {
      throw notFoundError('入口不存在或已归档');
    }

    // 实时校验成员资格及可访问服务范围
    const team = this.identity.getTeamMembership(ctx, row.team_id);
    const scope = this.getMemberServiceAccessScope(row.team_id, team.membershipId, team.roles);
    if (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id)) {
      throw notFoundError('入口不存在或已归档');
    }

    // Re-validate URL against current deployment URL policy before allowing open
    let validated;
    try {
      validated = validateEntryUrl(row.url, this.config);
    } catch (err) {
      this.audit.recordBestEffort({
        requestId,
        teamId: row.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '打开入口',
        objectType: 'entry',
        objectId: row.id,
        objectLabel: `${row.service_name} / ${row.env_name} / ${row.label}`,
        result: 'denied',
        reasonCode: 'URL_POLICY_REJECTED',
      });
      throw err;
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO recent_entries (user_id, entry_id, opened_at)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id, entry_id) DO UPDATE SET opened_at = excluded.opened_at`,
        )
        .run(ctx.user.id, row.id, now);

      // Keep at most 20 recent entries per user
      this.appDb.db
        .prepare(
          `DELETE FROM recent_entries
           WHERE user_id = ? AND entry_id NOT IN (
             SELECT entry_id FROM recent_entries WHERE user_id = ? ORDER BY opened_at DESC LIMIT 20
           )`,
        )
        .run(ctx.user.id, ctx.user.id);

      this.audit.record({
        requestId,
        teamId: row.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '打开入口',
        objectType: 'entry',
        objectId: row.id,
        objectLabel: `${row.service_name} / ${row.env_name} / ${row.label} (${validated.host})`,
        result: 'success',
      });
    });

    return {
      entryId: row.id,
      url: validated.url,
      host: validated.host,
      isLegacyHttp: validated.isLegacyHttp,
      warning: validated.isLegacyHttp
        ? '该地址为管理员放行的遗留 HTTP 内网主机，传输未加密，请勿在不受信网络中输入敏感信息。'
        : null,
    };
  }

  toggleFavorite(ctx: AuthContext, entryId: string): { isFavorite: boolean } {
    const row = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, se.service_id
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         WHERE en.id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL`,
      )
      .get(entryId) as { id: string; team_id: string; service_id: string } | undefined;
    if (!row) throw notFoundError('入口不存在');
    const team = this.identity.getTeamMembership(ctx, row.team_id);
    const scope = this.getMemberServiceAccessScope(row.team_id, team.membershipId, team.roles);
    if (!scope.unrestricted && !scope.allowedServiceIds.has(row.service_id)) {
      throw notFoundError('入口不存在');
    }

    const exists = this.appDb.db
      .prepare('SELECT 1 FROM favorites WHERE user_id = ? AND entry_id = ?')
      .get(ctx.user.id, entryId);
    if (exists) {
      this.appDb.db
        .prepare('DELETE FROM favorites WHERE user_id = ? AND entry_id = ?')
        .run(ctx.user.id, entryId);
      return { isFavorite: false };
    }
    this.appDb.db
      .prepare('INSERT INTO favorites (user_id, entry_id, created_at) VALUES (?, ?, ?)')
      .run(ctx.user.id, entryId, Date.now());
    return { isFavorite: true };
  }

  listFavorites(ctx: AuthContext, teamId: string): EntryDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    if (!scope.unrestricted && scope.allowedServiceIds.size === 0) return [];
    const isGrantManager = team.roles.includes('grant_manager');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );

    // Re-validates membership & non-archived status on display (README Section 3)
    const rows = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, en.service_env_id, se.service_id,
                s.name AS service_name, s.group_name AS service_group,
                s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                se.env_id, e.name AS env_name, e.is_production,
                en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at
         FROM favorites f
         JOIN entries en ON en.id = f.entry_id
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE f.user_id = ? AND en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL
         ORDER BY f.created_at DESC`,
      )
      .all(ctx.user.id, teamId) as unknown as RawEntryRow[];

    return rows
      .filter((r) => scope.unrestricted || scope.allowedServiceIds.has(r.service_id))
      .map((r) => this.mapEntryRow(r, favs, credCounts));
  }

  listRecent(ctx: AuthContext, teamId: string): EntryDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const scope = this.getMemberServiceAccessScope(teamId, team.membershipId, team.roles);
    if (!scope.unrestricted && scope.allowedServiceIds.size === 0) return [];
    const isGrantManager = team.roles.includes('grant_manager');
    const favs = this.getFavoriteEntrySet(ctx.user.id);
    const credCounts = this.getVisibleCredentialCountsByServiceEnv(
      teamId,
      team.membershipId,
      isGrantManager,
    );

    const rows = this.appDb.db
      .prepare(
        `SELECT en.id, en.team_id, en.service_env_id, se.service_id,
                s.name AS service_name, s.group_name AS service_group,
                s.icon AS service_icon, s.color AS service_color, s.description AS service_desc,
                u.display_name AS owner_display_name, u.avatar_color AS owner_color,
                se.env_id, e.name AS env_name, e.is_production,
                en.label, en.url, en.host, en.icon, en.is_legacy_http, en.archived_at
         FROM recent_entries r
         JOIN entries en ON en.id = r.entry_id
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         LEFT JOIN team_memberships m ON m.id = s.owner_membership_id
         LEFT JOIN users u ON u.id = m.user_id
         WHERE r.user_id = ? AND en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL
         ORDER BY r.opened_at DESC
         LIMIT 20`,
      )
      .all(ctx.user.id, teamId) as unknown as RawEntryRow[];

    return rows
      .filter((r) => scope.unrestricted || scope.allowedServiceIds.has(r.service_id))
      .map((r) => this.mapEntryRow(r, favs, credCounts));
  }
}
