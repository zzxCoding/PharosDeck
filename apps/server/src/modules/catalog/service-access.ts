import type { TeamRole } from '@service-router/contracts';
import type { AppDatabase } from '../../db/database.js';

export type MemberServiceAccessScope =
  | { unrestricted: true; membershipId: string }
  | { unrestricted: false; membershipId: string; allowedServiceIds: Set<string> };

/**
 * 统一解析成员在指定团队内的服务访问范围（Catalog / Vault / Health / MCP 共享唯一实现）：
 * - 授权负责人（grant_manager）与目录维护者（directory_maintainer）始终拥有全团队服务访问权；
 * - 普通成员默认 service_access_mode = 'all'，可被收窄为 'selected' 白名单。
 */
export function resolveMemberServiceAccessScope(
  appDb: AppDatabase,
  teamId: string,
  membershipId: string,
  roles: TeamRole[],
): MemberServiceAccessScope {
  if (roles.includes('grant_manager') || roles.includes('directory_maintainer')) {
    return { unrestricted: true, membershipId };
  }
  const row = appDb.db
    .prepare(
      "SELECT service_access_mode FROM team_memberships WHERE id = ? AND team_id = ? AND status = 'active'",
    )
    .get(membershipId, teamId) as { service_access_mode: string } | undefined;
  if (!row || row.service_access_mode !== 'selected') {
    return { unrestricted: true, membershipId };
  }
  const rows = appDb.db
    .prepare('SELECT service_id FROM member_service_access WHERE membership_id = ? AND team_id = ?')
    .all(membershipId, teamId) as Array<{ service_id: string }>;
  return {
    unrestricted: false,
    membershipId,
    allowedServiceIds: new Set(rows.map((r) => r.service_id)),
  };
}
