import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  isAbnormalStatus,
  type CreateMcpConnectionRequest,
  type EntryStatus,
  type McpConnectionDto,
  type McpLogDto,
  type McpProposalDto,
  type McpProposalKind,
  type McpToolName,
  type ReviewMcpProposalRequest,
  type TeamRole,
} from '@service-router/contracts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { ServerConfig } from '../../config/index.js';
import { generateId, generateToken, sha256Hex } from '../../crypto/random.js';
import type { AppDatabase } from '../../db/database.js';
import {
  AppHttpError,
  badRequestError,
  conflictError,
  forbiddenError,
  notFoundError,
  unauthorizedError,
} from '../../http/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import type { CatalogService } from '../catalog/catalog.service.js';
import { validateEntryUrl } from '../catalog/url-policy.js';
import type { AuthContext, IdentityService, UserRecord } from '../identity/identity.service.js';

const DAY_MS = 86_400_000;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const DIR_EDIT_MCP_TOOLS: ReadonlySet<McpToolName> = new Set([
  'propose_service',
  'update_service',
  'manage_service_group',
]);

export interface McpCallerContext {
  connectionId: string | null;
  clientName: string;
  userId: string;
  displayName: string;
  teamId: string;
  membershipId: string;
  roles: TeamRole[];
  allowedTools: Set<McpToolName>;
}

interface UpdateProdEntryPayload {
  serviceId: string;
  entryId: string | null;
  envId: string;
  envName: string;
  label: string;
  url: string;
  previousUrl: string | null;
  previousLabel: string | null;
  previousEnvId: string | null;
  previousEnvName: string | null;
}

interface MoveServiceEnvPayload {
  serviceId: string;
  serviceEnvId: string;
  fromEnvId: string;
  fromEnvName: string;
  toEnvId: string;
  toEnvName: string;
}

interface DeleteServiceGroupPayload {
  groupId: string;
  groupName: string;
  targetGroupId: string | null;
  targetGroupName: string | null;
  activeServiceCount: number;
  pendingProposalCount: number;
}

export class McpService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly config: ServerConfig,
    private readonly identity: IdentityService,
    private readonly catalog: CatalogService,
    private readonly audit: AuditService,
  ) {}

  /** 为 MCP 调用方构造实时业务上下文（不含二次验证态，确保高敏操作无法绕过网页确认）。 */
  private buildCallerAuthContext(caller: McpCallerContext): AuthContext {
    const user = this.appDb.db
      .prepare("SELECT * FROM users WHERE id = ? AND status = 'active'")
      .get(caller.userId) as UserRecord | undefined;
    if (!user) {
      throw unauthorizedError('MCP 关联账号已失效或未激活', 'MCP_TOKEN_REVOKED');
    }
    const teams = this.identity.getUserTeams(user.id);
    const now = Date.now();
    return {
      user,
      session: {
        id: caller.connectionId ? `mcp_${caller.connectionId}` : 'mcp_web_test',
        user_id: user.id,
        csrf_token: '',
        created_at: now,
        last_seen_at: now,
        expires_at: now + 60_000,
        verified_until: null,
        revoked_at: null,
      },
      teams,
      totpRequired: false,
    };
  }

  private ensureTeamMcpEnabled(teamId: string): void {
    const row = this.appDb.db
      .prepare('SELECT mcp_enabled FROM teams WHERE id = ?')
      .get(teamId) as { mcp_enabled: number } | undefined;
    if (!row || row.mcp_enabled !== 1) {
      throw forbiddenError('管理员未在当前团队启用 MCP 接入', 'MCP_DISABLED_FOR_TEAM');
    }
  }

  private createPendingProposalInTx(params: {
    caller: McpCallerContext;
    kind: McpProposalKind;
    serviceName: string;
    envId: string;
    entryUrl: string;
    groupName: string;
    description: string;
    payload: Record<string, unknown>;
  }): { id: string; code: string } {
    const countRow = this.appDb.db
      .prepare('SELECT COUNT(*) AS cnt FROM mcp_proposals WHERE team_id = ?')
      .get(params.caller.teamId) as { cnt: number };
    let seq = countRow.cnt + 1;
    let code = `SR-${String(seq).padStart(3, '0')}`;
    while (
      this.appDb.db
        .prepare('SELECT 1 FROM mcp_proposals WHERE team_id = ? AND code = ?')
        .get(params.caller.teamId, code)
    ) {
      seq++;
      code = `SR-${String(seq).padStart(3, '0')}`;
    }

    const propId = generateId('prp');
    const now = Date.now();
    this.appDb.db
      .prepare(
        `INSERT INTO mcp_proposals (
           id, code, team_id, connection_id, submitted_by_user_id, submitted_by_membership_id,
           service_name, env_id, entry_url, group_name, description, proposal_kind, payload_json,
           status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        propId,
        code,
        params.caller.teamId,
        params.caller.connectionId,
        params.caller.userId,
        params.caller.membershipId,
        params.serviceName,
        params.envId,
        params.entryUrl,
        params.groupName,
        params.description,
        params.kind,
        JSON.stringify(params.payload),
        now,
      );
    return { id: propId, code };
  }

  listConnections(ctx: AuthContext, teamId: string): McpConnectionDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const rows = this.appDb.db
      .prepare(
        `SELECT id, team_id, client_name, allowed_tools_json, expires_at, created_at, revoked_at, last_used_at
         FROM mcp_connections
         WHERE team_id = ? AND membership_id = ?
         ORDER BY created_at DESC LIMIT 30`,
      )
      .all(teamId, team.membershipId) as Array<{
      id: string;
      team_id: string;
      client_name: string;
      allowed_tools_json: string;
      expires_at: number | null;
      created_at: number;
      revoked_at: number | null;
      last_used_at: number | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      clientName: r.client_name,
      allowedTools: JSON.parse(r.allowed_tools_json),
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  createConnection(
    ctx: AuthContext,
    teamId: string,
    input: CreateMcpConnectionRequest,
    requestId: string,
  ): { connection: McpConnectionDto; accessToken: string } {
    const team = this.identity.getTeamMembership(ctx, teamId);
    this.ensureTeamMcpEnabled(teamId);

    const canEditDir =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');
    if (input.allowedTools.some((t) => DIR_EDIT_MCP_TOOLS.has(t)) && !canEditDir) {
      throw forbiddenError('只有目录维护者或授权负责人可以开启服务新增建议、编辑服务或管理服务分组工具');
    }

    const now = Date.now();
    const id = generateId('mcp');
    const accessToken = `sr_mcp_${generateToken(32)}`;
    const tokenHash = sha256Hex(accessToken);
    const expiresAt = input.ttlHours === null ? null : now + input.ttlHours * 3600 * 1000;
    const tools = Array.from(new Set(input.allowedTools));

    this.appDb.transaction(() => {
      this.appDb.db
        .prepare(
          `INSERT INTO mcp_connections (
             id, team_id, membership_id, user_id, client_name, token_hash,
             allowed_tools_json, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          teamId,
          team.membershipId,
          ctx.user.id,
          input.clientName.trim(),
          tokenHash,
          JSON.stringify(tools),
          expiresAt,
          now,
        );

      this.audit.record({
        requestId,
        teamId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '创建 MCP 接入',
        objectType: 'mcp_connection',
        objectId: id,
        objectLabel: `${input.clientName.trim()} (${tools.join(',')}${expiresAt === null ? ', 永久有效' : ''})`,
        result: 'success',
      });
    });

    return {
      connection: {
        id,
        teamId,
        clientName: input.clientName.trim(),
        allowedTools: tools,
        expiresAt,
        createdAt: now,
        revokedAt: null,
        lastUsedAt: null,
      },
      accessToken,
    };
  }

  updateConnectionTools(
    ctx: AuthContext,
    connectionId: string,
    allowedTools: McpToolName[],
    requestId: string,
  ): McpConnectionDto {
    const conn = this.appDb.db
      .prepare('SELECT * FROM mcp_connections WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .get(connectionId, ctx.user.id) as
      | {
          id: string;
          team_id: string;
          membership_id: string;
          client_name: string;
          expires_at: number | null;
          created_at: number;
          revoked_at: number | null;
          last_used_at: number | null;
        }
      | undefined;
    if (!conn) throw notFoundError('MCP 接入不存在或已撤销');

    const team = this.identity.getTeamMembership(ctx, conn.team_id);
    if (team.membershipId !== conn.membership_id) {
      throw notFoundError('MCP 接入已失效');
    }

    const canEditDir =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');
    if (allowedTools.some((t) => DIR_EDIT_MCP_TOOLS.has(t)) && !canEditDir) {
      throw forbiddenError('当前身份无目录维护权限，不能开启服务新增建议、编辑服务或管理服务分组工具');
    }

    const uniqueTools = Array.from(new Set(allowedTools));
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE mcp_connections SET allowed_tools_json = ? WHERE id = ?')
        .run(JSON.stringify(uniqueTools), conn.id);

      this.audit.record({
        requestId,
        teamId: conn.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '调整 MCP 工具范围',
        objectType: 'mcp_connection',
        objectId: conn.id,
        objectLabel: `${conn.client_name} (${uniqueTools.join(',')})`,
        result: 'success',
      });
    });

    return {
      id: conn.id,
      teamId: conn.team_id,
      clientName: conn.client_name,
      allowedTools: uniqueTools,
      expiresAt: conn.expires_at,
      createdAt: conn.created_at,
      revokedAt: conn.revoked_at,
      lastUsedAt: conn.last_used_at,
    };
  }

  revokeConnection(ctx: AuthContext, connectionId: string, requestId: string): void {
    const conn = this.appDb.db
      .prepare('SELECT id, team_id, user_id, client_name, revoked_at FROM mcp_connections WHERE id = ?')
      .get(connectionId) as
      | { id: string; team_id: string; user_id: string; client_name: string; revoked_at: number | null }
      | undefined;
    if (!conn || conn.revoked_at !== null) throw notFoundError('MCP 接入不存在或已撤销');

    const team = this.identity.getTeamMembership(ctx, conn.team_id);
    if (conn.user_id !== ctx.user.id && !team.roles.includes('grant_manager')) {
      throw notFoundError('MCP 接入不存在或无权操作');
    }

    const now = Date.now();
    this.appDb.transaction(() => {
      this.appDb.db
        .prepare('UPDATE mcp_connections SET revoked_at = ? WHERE id = ?')
        .run(now, conn.id);
      this.audit.record({
        requestId,
        teamId: conn.team_id,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '撤销 MCP 接入',
        objectType: 'mcp_connection',
        objectId: conn.id,
        objectLabel: conn.client_name,
        result: 'success',
      });
    });
  }

  authenticateBearerToken(bearerHeader: string | undefined): McpCallerContext {
    if (!bearerHeader || !bearerHeader.startsWith('Bearer ')) {
      throw unauthorizedError('缺少 MCP 访问令牌', 'MCP_TOKEN_MISSING');
    }
    const rawToken = bearerHeader.slice('Bearer '.length).trim();
    if (!rawToken) throw unauthorizedError('MCP 访问令牌无效', 'MCP_TOKEN_INVALID');

    if (this.appDb.isRecoveryMode()) {
      throw forbiddenError('系统处于恢复模式，MCP 接口已暂停', 'RECOVERY_MODE_ACTIVE');
    }

    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();
    const row = this.appDb.db
      .prepare(
        `SELECT c.id AS connection_id, c.team_id, c.membership_id, c.user_id,
                c.client_name, c.allowed_tools_json, c.expires_at, c.revoked_at,
                u.display_name, u.status AS user_status,
                m.status AS membership_status,
                t.mcp_enabled
         FROM mcp_connections c
         JOIN users u ON u.id = c.user_id
         JOIN team_memberships m ON m.id = c.membership_id
         JOIN teams t ON t.id = c.team_id
         WHERE c.token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          connection_id: string;
          team_id: string;
          membership_id: string;
          user_id: string;
          client_name: string;
          allowed_tools_json: string;
          expires_at: number | null;
          revoked_at: number | null;
          display_name: string;
          user_status: string;
          membership_status: string;
          mcp_enabled: number;
        }
      | undefined;

    if (
      !row ||
      row.revoked_at !== null ||
      (row.expires_at !== null && row.expires_at <= now) ||
      row.user_status !== 'active' ||
      row.membership_status !== 'active' ||
      row.mcp_enabled !== 1
    ) {
      throw unauthorizedError('MCP 访问令牌已失效、已撤销或成员权限已变更', 'MCP_TOKEN_REVOKED');
    }

    const roles = (
      this.appDb.db
        .prepare('SELECT role FROM team_member_roles WHERE membership_id = ?')
        .all(row.membership_id) as Array<{ role: TeamRole }>
    ).map((r) => r.role);

    try {
      this.appDb.db
        .prepare('UPDATE mcp_connections SET last_used_at = ? WHERE id = ?')
        .run(now, row.connection_id);
    } catch {
      // 最近调用时间记录失败不影响正常调用
    }

    return {
      connectionId: row.connection_id,
      clientName: row.client_name,
      userId: row.user_id,
      displayName: row.display_name,
      teamId: row.team_id,
      membershipId: row.membership_id,
      roles,
      allowedTools: new Set(JSON.parse(row.allowed_tools_json) as McpToolName[]),
    };
  }

  /**
   * 在本人实时权限与连接允许工具集的交集内执行 MCP 工具：
   * - 绝不返回密码、私钥或令牌；
   * - 审计仅记元数据，不记录完整参数、响应或令牌；
   * - 目录读写逻辑统一委托给 CatalogService，高风险写操作转入网页端人工审批。
   */
  async executeTool(
    caller: McpCallerContext,
    toolName: McpToolName,
    args: Record<string, unknown>,
    requestId: string,
  ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
    const auditCall = (
      result: 'success' | 'denied' | 'error',
      objectId: string | null,
      reasonCode?: string,
    ) => {
      this.audit.recordBestEffort({
        requestId,
        teamId: caller.teamId,
        actorUserId: caller.userId,
        actorDisplayName: caller.displayName,
        action: `MCP:${toolName}`,
        objectType: 'mcp_tool',
        objectId,
        objectLabel: caller.clientName,
        result,
        reasonCode: reasonCode ?? null,
      });
    };

    if (!caller.allowedTools.has(toolName)) {
      auditCall('denied', null, 'TOOL_NOT_ENABLED_ON_CONNECTION');
      return {
        isError: true,
        data: { error: `当前 MCP 接入未开启工具 ${toolName}` },
      };
    }

    try {
      if (toolName === 'search_services') {
        return this.handleSearchServices(caller, args, auditCall);
      }
      if (toolName === 'get_service') {
        return this.handleGetService(caller, args, auditCall);
      }
      if (toolName === 'check_service_status') {
        return await this.handleCheckServiceStatus(caller, args, auditCall);
      }
      if (toolName === 'list_service_groups') {
        const authCtx = this.buildCallerAuthContext(caller);
        const groups = this.catalog.listServiceGroups(authCtx, caller.teamId);
        auditCall('success', null);
        return { isError: false, data: { total: groups.length, groups } };
      }
      if (toolName === 'manage_service_group') {
        return this.handleManageServiceGroup(caller, args, requestId, auditCall);
      }
      if (toolName === 'update_service') {
        return this.handleUpdateService(caller, args, requestId, auditCall);
      }
      if (toolName === 'list_expiring_credentials') {
        return this.handleListExpiringCredentials(caller, args, auditCall);
      }
      if (toolName === 'propose_service') {
        return this.handleProposeService(caller, args, auditCall);
      }
      if (toolName === 'get_proposal_status') {
        return this.handleGetProposalStatus(caller, args, auditCall);
      }
    } catch (err) {
      if (err instanceof AppHttpError) {
        auditCall('denied', null, err.code);
        return { isError: true, data: { error: err.message, code: err.code } };
      }
      auditCall('error', null, 'MCP_EXECUTION_ERROR');
      return { isError: true, data: { error: 'MCP 工具执行失败，请稍后重试' } };
    }

    auditCall('denied', null, 'UNKNOWN_TOOL');
    return { isError: true, data: { error: '不支持该工具' } };
  }

  private handleSearchServices(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const query = typeof args.query === 'string' ? args.query.slice(0, 80) : '';
    const envName = typeof args.env === 'string' ? args.env.trim() : undefined;
    const groupFilter = typeof args.group === 'string' ? args.group.trim() : undefined;
    const rawLimit = args.limit === undefined ? 50 : Number(args.limit);
    const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
    const terms = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const rows = this.appDb.db
      .prepare(
        `SELECT s.id AS service_id, s.name AS service_name, s.group_name, s.description,
                s.runbook_md, s.aliases_json, s.tags_json,
                e.name AS env_name, e.is_production, en.label AS entry_label, en.host
         FROM entries en
         JOIN service_environments se ON se.id = en.service_env_id
         JOIN services s ON s.id = se.service_id
         JOIN environments e ON e.id = se.env_id
         WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL
         ORDER BY s.name ASC, e.sort_order ASC`,
      )
      .all(caller.teamId) as Array<{
      service_id: string;
      service_name: string;
      group_name: string;
      description: string;
      runbook_md: string | null;
      aliases_json: string;
      tags_json: string;
      env_name: string;
      is_production: number;
      entry_label: string;
      host: string;
    }>;

    const scope = this.catalog.getMemberServiceAccessScope(
      caller.teamId,
      caller.membershipId,
      caller.roles,
    );
    const byService = new Map<
      string,
      {
        id: string;
        name: string;
        group: string;
        description: string;
        hasRunbook: boolean;
        environments: Set<string>;
      }
    >();

    for (const r of rows) {
      if (!scope.unrestricted && !scope.allowedServiceIds.has(r.service_id)) continue;
      if (envName && r.env_name !== envName) continue;
      if (groupFilter && r.group_name !== groupFilter) continue;
      if (terms.length > 0) {
        const aliases = (JSON.parse(r.aliases_json) as string[]).join(' ');
        const tags = (JSON.parse(r.tags_json) as string[]).join(' ');
        const hay =
          `${r.service_name} ${r.description} ${aliases} ${tags} ${r.group_name} ${r.entry_label} ${r.env_name} ${r.host}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
      }
      const entry = byService.get(r.service_id) ?? {
        id: r.service_id,
        name: r.service_name,
        group: r.group_name,
        description: r.description,
        hasRunbook: Boolean((r.runbook_md ?? '').trim()),
        environments: new Set<string>(),
      };
      entry.environments.add(r.env_name);
      byService.set(r.service_id, entry);
    }

    const services = Array.from(byService.values())
      .slice(0, limit)
      .map((s) => ({
        id: s.id,
        name: s.name,
        group: s.group,
        description: s.description,
        hasRunbook: s.hasRunbook,
        environments: Array.from(s.environments),
      }));

    auditCall('success', null);
    return { isError: false, data: { total: byService.size, services } };
  }

  private handleGetService(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const envName = typeof args.env === 'string' ? args.env.trim() : '';
    if (!id) {
      auditCall('denied', null, 'INVALID_ARGS');
      return { isError: true, data: { error: '必须提供服务编号 id' } };
    }

    const authCtx = this.buildCallerAuthContext(caller);
    const detail = this.catalog.getServiceDetail(authCtx, caller.teamId, id);
    const snapshot = this.catalog.monitor.snapshot(caller.teamId);
    const statusByEntryId = new Map(snapshot.results.map((r) => [r.entryId, r.status]));

    if (envName) {
      const targetEnv = detail.environments.find((e) => e.envName === envName);
      if (!targetEnv) {
        auditCall('denied', id, 'SERVICE_ENV_NOT_FOUND');
        return { isError: true, data: { error: '未找到指定服务环境' } };
      }
      auditCall('success', detail.id);
      return {
        isError: false,
        data: {
          id: detail.id,
          name: detail.name,
          group: detail.groupName,
          description: detail.description,
          runbookMd: detail.runbookMd,
          aliases: detail.aliases,
          tags: detail.tags,
          icon: detail.icon,
          env: targetEnv.envName,
          isProduction: targetEnv.isProduction,
          owner: detail.ownerDisplayName,
          entries: targetEnv.entries.map((e) => {
            const st = statusByEntryId.get(e.id);
            return {
              id: e.id,
              label: e.label,
              url: e.url,
              host: e.host,
              status: st ? { ...st, abnormal: isAbnormalStatus(st.state) } : null,
            };
          }),
        },
      };
    }

    auditCall('success', detail.id);
    return {
      isError: false,
      data: {
        id: detail.id,
        name: detail.name,
        group: detail.groupName,
        description: detail.description,
        runbookMd: detail.runbookMd,
        aliases: detail.aliases,
        tags: detail.tags,
        icon: detail.icon,
        owner: detail.ownerDisplayName,
        environments: detail.environments.map((se) => ({
          env: se.envName,
          isProduction: se.isProduction,
          entries: se.entries.map((e) => {
            const st = statusByEntryId.get(e.id);
            return {
              id: e.id,
              label: e.label,
              url: e.url,
              host: e.host,
              status: st ? { ...st, abnormal: isAbnormalStatus(st.state) } : null,
            };
          }),
        })),
      },
    };
  }

  private async handleCheckServiceStatus(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
    const serviceId = typeof args.serviceId === 'string' ? args.serviceId.trim() : '';
    const envName = typeof args.env === 'string' ? args.env.trim() : '';
    const groupFilter = typeof args.group === 'string' ? args.group.trim() : '';
    const onlyAbnormal = args.onlyAbnormal === true;
    const refresh = args.refresh === true;

    const resolveFreshAccessScope = () => {
      const activeMem = this.appDb.db
        .prepare(
          `SELECT m.id FROM team_memberships m
           JOIN users u ON u.id = m.user_id
           WHERE m.id = ? AND m.team_id = ? AND m.status = 'active' AND u.status = 'active'`,
        )
        .get(caller.membershipId, caller.teamId);
      if (!activeMem) return null;
      const liveRoles = (
        this.appDb.db
          .prepare('SELECT role FROM team_member_roles WHERE membership_id = ?')
          .all(caller.membershipId) as Array<{ role: TeamRole }>
      ).map((r) => r.role);
      return this.catalog.getMemberServiceAccessScope(caller.teamId, caller.membershipId, liveRoles);
    };

    const queryLiveEntries = (activeScope: ReturnType<CatalogService['getMemberServiceAccessScope']>) =>
      (
        this.appDb.db
          .prepare(
            `SELECT en.id AS entry_id, en.label, en.url, en.host,
                    s.id AS service_id, s.name AS service_name, s.group_name,
                    e.name AS env_name, e.is_production
             FROM entries en
             JOIN service_environments se ON se.id = en.service_env_id
             JOIN services s ON s.id = se.service_id
             JOIN environments e ON e.id = se.env_id
             WHERE en.team_id = ? AND en.archived_at IS NULL AND s.archived_at IS NULL
             ORDER BY s.name ASC, e.sort_order ASC, en.sort_order ASC, en.created_at ASC`,
          )
          .all(caller.teamId) as Array<{
          entry_id: string;
          label: string;
          url: string;
          host: string;
          service_id: string;
          service_name: string;
          group_name: string;
          env_name: string;
          is_production: number;
        }>
      ).filter((row) => {
        if (!activeScope.unrestricted && !activeScope.allowedServiceIds.has(row.service_id)) return false;
        if (serviceId && row.service_id !== serviceId) return false;
        if (envName && row.env_name !== envName) return false;
        if (groupFilter && row.group_name !== groupFilter) return false;
        return true;
      });

    const initialScope = resolveFreshAccessScope();
    if (!initialScope) {
      auditCall('denied', serviceId || null, 'MEMBERSHIP_REVOKED');
      return { isError: true, data: { error: '团队成员资格已失效，无法查询服务状态' } };
    }

    const initialMatched = queryLiveEntries(initialScope);
    if (serviceId && initialMatched.length === 0) {
      auditCall('denied', serviceId, 'SERVICE_NOT_FOUND');
      return { isError: true, data: { error: '未找到匹配的服务或入口' } };
    }

    // 严格遵守 refresh 语义：refresh=false 只读缓存快照，不发起静默探测；
    // refresh=true 通过 CatalogService.checkEntryStatus 逐条按库中实时地址探测，避免改址或归档后沿用旧址。
    let refreshedCount = 0;
    if (refresh && initialMatched.length > 0) {
      const authCtx = this.buildCallerAuthContext(caller);
      const targets = initialMatched.slice(0, 20);
      let cursor = 0;
      const workerCount = Math.min(4, targets.length);
      const worker = async () => {
        while (cursor < targets.length) {
          const item = targets[cursor++]!;
          try {
            await this.catalog.checkEntryStatus(authCtx, caller.teamId, item.entry_id);
            refreshedCount++;
          } catch {
            // 入口在检测期间被归档、权限收紧或触发限流时安全跳过
          }
        }
      };
      await Promise.all(Array.from({ length: workerCount }, worker));
    }

    // 异步检测完成后重新核验成员资格与最新服务可见范围，防止检测窗口内权限收紧仍返回旧范围数据。
    let liveMatched = initialMatched;
    if (refresh) {
      const freshScope = resolveFreshAccessScope();
      if (!freshScope) {
        auditCall('denied', serviceId || null, 'MEMBERSHIP_REVOKED');
        return { isError: true, data: { error: '团队成员资格已变更，已中止返回状态结果' } };
      }
      liveMatched = queryLiveEntries(freshScope);
      if (serviceId && liveMatched.length === 0) {
        auditCall('denied', serviceId, 'SERVICE_ACCESS_REVOKED');
        return { isError: true, data: { error: '未找到匹配的服务或入口' } };
      }
    }
    const latestSnap = this.catalog.monitor.snapshot(caller.teamId);
    const cachedMap = new Map<string, EntryStatus>(
      latestSnap.results.map((r) => [r.entryId, r.status]),
    );

    const allItems = liveMatched.map((row) => {
      const st = cachedMap.get(row.entry_id);
      const state = st ? st.state : 'unchecked';
      const abnormal = st ? isAbnormalStatus(st.state) : false;
      return {
        serviceId: row.service_id,
        serviceName: row.service_name,
        group: row.group_name,
        env: row.env_name,
        isProduction: row.is_production === 1,
        entryId: row.entry_id,
        label: row.label,
        url: row.url,
        host: row.host,
        state,
        abnormal,
        httpStatus: st?.httpStatus ?? null,
        latencyMs: st?.latencyMs ?? null,
        checkedAt: st?.checkedAt ?? null,
      };
    });

    const summary = {
      total: allItems.length,
      reachable: allItems.filter((x) => x.state === 'reachable' || x.state === 'redirect' || x.state === 'auth').length,
      abnormal: allItems.filter((x) => x.abnormal).length,
      blocked: allItems.filter((x) => x.state === 'blocked').length,
      unchecked: allItems.filter((x) => x.state === 'unchecked').length,
      refreshed: refreshedCount,
      truncatedRefresh: refresh && initialMatched.length > 20,
    };

    const filteredItems = onlyAbnormal ? allItems.filter((x) => x.abnormal) : allItems;

    auditCall('success', serviceId || null);
    return {
      isError: false,
      data: {
        monitor: {
          enabled: latestSnap.policy.enabled,
          intervalMinutes: latestSnap.policy.intervalMinutes,
          running: latestSnap.running,
          lastRunAt: latestSnap.lastRunAt,
          nextRunAt: latestSnap.nextRunAt,
        },
        summary,
        ...(summary.unchecked > 0 && !refresh
          ? { hint: '当前仅读取缓存状态；如需主动实时检测请传入 refresh=true' }
          : {}),
        entries: filteredItems.slice(0, 100),
      },
    };
  }

  private handleManageServiceGroup(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    requestId: string,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const canEditDir =
      caller.roles.includes('directory_maintainer') || caller.roles.includes('grant_manager');
    if (!canEditDir) {
      auditCall('denied', null, 'NO_DIRECTORY_PERMISSION');
      return { isError: true, data: { error: '当前成员无目录维护权限，不能管理服务分组' } };
    }

    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (action !== 'create' && action !== 'update' && action !== 'delete') {
      auditCall('denied', null, 'INVALID_ACTION');
      return { isError: true, data: { error: 'action 必须为 create、update 或 delete 之一' } };
    }

    const authCtx = this.buildCallerAuthContext(caller);
    const currentGroups = this.catalog.listServiceGroups(authCtx, caller.teamId);

    if (action === 'create') {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name || name.length > 32) {
        auditCall('denied', null, 'INVALID_GROUP_NAME');
        return { isError: true, data: { error: '分组名称必须为 1 到 32 个字符' } };
      }
      const color =
        args.color === undefined
          ? '#7b61ff'
          : typeof args.color === 'string'
            ? args.color.trim()
            : '';
      if (!HEX_COLOR_RE.test(color)) {
        auditCall('denied', null, 'INVALID_GROUP_COLOR');
        return { isError: true, data: { error: '分组色标必须为 #rrggbb 十六进制颜色值' } };
      }
      let sortOrder: number | undefined;
      if (args.sortOrder !== undefined) {
        const n = Number(args.sortOrder);
        if (!Number.isInteger(n) || n < 0 || n > 10000) {
          auditCall('denied', null, 'INVALID_SORT_ORDER');
          return { isError: true, data: { error: 'sortOrder 必须为 0 至 10000 的整数' } };
        }
        sortOrder = n;
      }

      const group = this.catalog.createServiceGroup(
        authCtx,
        caller.teamId,
        { name, color, sortOrder },
        requestId,
      );
      auditCall('success', group.id);
      return { isError: false, data: { ok: true, action: 'create', group } };
    }

    const rawId = typeof args.id === 'string' ? args.id.trim() : '';
    const rawName = typeof args.name === 'string' ? args.name.trim() : '';
    if (!rawId && !rawName) {
      auditCall('denied', null, 'MISSING_GROUP_IDENTIFIER');
      return {
        isError: true,
        data: { error: '必须提供目标分组的 id 或 name（可先调用 list_service_groups 获取）' },
      };
    }

    const existing = rawId
      ? currentGroups.find((g) => g.id === rawId)
      : currentGroups.find((g) => g.name === rawName);
    if (!existing) {
      auditCall('denied', rawId || null, 'SERVICE_GROUP_NOT_FOUND');
      return { isError: true, data: { error: '未找到指定的服务分组' } };
    }

    if (action === 'update') {
      const patch: { name?: string; color?: string; sortOrder?: number } = {};
      const updatedFields: string[] = [];

      if (args.newName !== undefined) {
        if (typeof args.newName !== 'string' || !args.newName.trim() || args.newName.trim().length > 32) {
          auditCall('denied', existing.id, 'INVALID_GROUP_NAME');
          return { isError: true, data: { error: 'newName 必须为 1 到 32 个字符' } };
        }
        const trimmed = args.newName.trim();
        if (trimmed !== existing.name) {
          patch.name = trimmed;
          updatedFields.push('name');
        }
      }

      if (args.color !== undefined) {
        if (typeof args.color !== 'string' || !HEX_COLOR_RE.test(args.color.trim())) {
          auditCall('denied', existing.id, 'INVALID_GROUP_COLOR');
          return { isError: true, data: { error: '分组色标必须为 #rrggbb 十六进制颜色值' } };
        }
        const trimmedColor = args.color.trim();
        if (trimmedColor !== existing.color) {
          patch.color = trimmedColor;
          updatedFields.push('color');
        }
      }

      if (args.sortOrder !== undefined) {
        const n = Number(args.sortOrder);
        if (!Number.isInteger(n) || n < 0 || n > 10000) {
          auditCall('denied', existing.id, 'INVALID_SORT_ORDER');
          return { isError: true, data: { error: 'sortOrder 必须为 0 至 10000 的整数' } };
        }
        if (n !== existing.sortOrder) {
          patch.sortOrder = n;
          updatedFields.push('sortOrder');
        }
      }

      const syncedServices = patch.name ? existing.serviceCount : 0;
      const group =
        updatedFields.length > 0
          ? this.catalog.updateServiceGroup(authCtx, caller.teamId, existing.id, patch, requestId)
          : existing;

      auditCall('success', existing.id);
      return {
        isError: false,
        data: {
          ok: true,
          action: 'update',
          previousName: existing.name,
          updatedFields,
          syncedServices,
          group,
        },
      };
    }

    // 删除分组属于高风险操作：预校验业务约束后生成待审建议，需在网页端二次验证审批通过后执行。
    if (currentGroups.length <= 1) {
      auditCall('denied', existing.id, 'LAST_GROUP_FORBIDDEN');
      return { isError: true, data: { error: '每个团队至少需要保留 1 个服务分组，不能删除最后一个分组' } };
    }

    const rawTargetId = typeof args.targetGroupId === 'string' ? args.targetGroupId.trim() : '';
    const rawTargetName = typeof args.targetGroupName === 'string' ? args.targetGroupName.trim() : '';
    let targetGroup: (typeof currentGroups)[number] | undefined;

    if (rawTargetId || rawTargetName) {
      targetGroup = rawTargetId
        ? currentGroups.find((g) => g.id === rawTargetId)
        : currentGroups.find((g) => g.name === rawTargetName);
      if (!targetGroup) {
        auditCall('denied', existing.id, 'INVALID_TARGET_GROUP');
        return { isError: true, data: { error: '迁移目标分组不存在于当前团队' } };
      }
      if (targetGroup.id === existing.id) {
        auditCall('denied', existing.id, 'INVALID_TARGET_GROUP');
        return { isError: true, data: { error: '迁移目标分组不能是待删除分组本身' } };
      }
    } else if (existing.serviceCount > 0 || existing.pendingProposalCount > 0) {
      const availableTargets = currentGroups
        .filter((g) => g.id !== existing.id)
        .map((g) => ({ id: g.id, name: g.name }));
      auditCall('denied', existing.id, 'GROUP_NOT_EMPTY');
      return {
        isError: true,
        data: {
          error: `分组「${existing.name}」下仍有 ${existing.serviceCount} 个服务 / ${existing.pendingProposalCount} 条待审批建议，删除时请通过 targetGroupId 或 targetGroupName 指定迁移目标分组`,
          activeServiceCount: existing.serviceCount,
          pendingProposalCount: existing.pendingProposalCount,
          availableTargets,
        },
      };
    }

    const existingPendingDelete = this.appDb.db
      .prepare(
        `SELECT code FROM mcp_proposals
         WHERE team_id = ? AND status = 'pending' AND proposal_kind = 'delete_service_group' AND service_name = ?`,
      )
      .get(caller.teamId, existing.name) as { code: string } | undefined;
    if (existingPendingDelete) {
      auditCall('denied', existingPendingDelete.code, 'DUPLICATE_PENDING_PROPOSAL');
      return {
        isError: true,
        data: { error: `已有删除分组「${existing.name}」的待确认建议`, id: existingPendingDelete.code },
      };
    }

    const firstEnv = this.appDb.db
      .prepare('SELECT id FROM environments WHERE team_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1')
      .get(caller.teamId) as { id: string } | undefined;
    if (!firstEnv) {
      auditCall('error', existing.id, 'TEAM_HAS_NO_ENVIRONMENT');
      return { isError: true, data: { error: '团队缺少有效环境记录，无法登记审批建议' } };
    }

    const deletePayload: DeleteServiceGroupPayload = {
      groupId: existing.id,
      groupName: existing.name,
      targetGroupId: targetGroup?.id ?? null,
      targetGroupName: targetGroup?.name ?? null,
      activeServiceCount: existing.serviceCount,
      pendingProposalCount: existing.pendingProposalCount,
    };
    const desc = targetGroup
      ? `删除分组「${existing.name}」，并将 ${existing.serviceCount} 个服务与 ${existing.pendingProposalCount} 条待审建议迁移至「${targetGroup.name}」`
      : `删除空分组「${existing.name}」`;

    const createdProp = this.appDb.transaction(() =>
      this.createPendingProposalInTx({
        caller,
        kind: 'delete_service_group',
        serviceName: existing.name,
        envId: firstEnv.id,
        entryUrl: '',
        groupName: targetGroup?.name ?? existing.name,
        description: desc,
        payload: deletePayload as unknown as Record<string, unknown>,
      }),
    );

    auditCall('success', createdProp.id);
    return {
      isError: false,
      data: {
        ok: true,
        action: 'delete',
        requiresApproval: true,
        proposalId: createdProp.code,
        status: 'pending',
        message: `删除分组属于高风险操作，已生成待确认建议 ${createdProp.code}，请前往网页端「MCP 接入 → 待确认」核对并经二次验证后执行。`,
      },
    };
  }

  private handleUpdateService(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    requestId: string,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const canEditDir =
      caller.roles.includes('directory_maintainer') || caller.roles.includes('grant_manager');
    if (!canEditDir) {
      auditCall('denied', null, 'NO_DIRECTORY_PERMISSION');
      return { isError: true, data: { error: '当前成员无目录维护权限，不能编辑服务' } };
    }

    const serviceId = typeof args.id === 'string' ? args.id.trim() : '';
    if (!serviceId) {
      auditCall('denied', null, 'INVALID_ARGS');
      return { isError: true, data: { error: '必须提供服务编号 id' } };
    }

    const existing = this.appDb.db
      .prepare('SELECT * FROM services WHERE id = ? AND team_id = ? AND archived_at IS NULL')
      .get(serviceId, caller.teamId) as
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
        }
      | undefined;
    if (!existing) {
      auditCall('denied', serviceId, 'SERVICE_NOT_FOUND');
      return { isError: true, data: { error: '未找到该服务或服务已归档' } };
    }

    const updatedFields: string[] = [];
    const metaPatch: {
      name?: string;
      groupName?: string;
      description?: string;
      runbookMd?: string;
      aliases?: string[];
      tags?: string[];
      icon?: string;
    } = {};

    if (args.name !== undefined) {
      if (typeof args.name !== 'string' || !args.name.trim() || args.name.trim().length > 60) {
        auditCall('denied', serviceId, 'INVALID_SERVICE_NAME');
        return { isError: true, data: { error: '服务名称必须为 1 到 60 个字符' } };
      }
      const nextName = args.name.trim();
      if (nextName !== existing.name) {
        metaPatch.name = nextName;
        updatedFields.push('name');
      }
    }

    if (args.group !== undefined) {
      if (typeof args.group !== 'string' || !args.group.trim() || args.group.trim().length > 32) {
        auditCall('denied', serviceId, 'INVALID_GROUP');
        return { isError: true, data: { error: '服务分组必须为 1 到 32 个字符' } };
      }
      const nextGroup = args.group.trim();
      if (nextGroup !== existing.group_name) {
        metaPatch.groupName = nextGroup;
        updatedFields.push('group');
      }
    }

    if (args.description !== undefined) {
      if (typeof args.description !== 'string' || args.description.trim().length > 200) {
        auditCall('denied', serviceId, 'INVALID_DESCRIPTION');
        return { isError: true, data: { error: '简短摘要最多 200 个字符' } };
      }
      const nextDesc = args.description.trim();
      if (nextDesc !== existing.description) {
        metaPatch.description = nextDesc;
        updatedFields.push('description');
      }
    }

    if (args.runbookMd !== undefined) {
      if (typeof args.runbookMd !== 'string' || args.runbookMd.length > 50000) {
        auditCall('denied', serviceId, 'INVALID_RUNBOOK');
        return { isError: true, data: { error: '服务操作说明文档最多 50000 个字符' } };
      }
      const nextRunbook = args.runbookMd.trim();
      if (nextRunbook !== (existing.runbook_md ?? '')) {
        metaPatch.runbookMd = nextRunbook;
        updatedFields.push('runbookMd');
      }
    }

    if (args.aliases !== undefined) {
      if (
        !Array.isArray(args.aliases) ||
        args.aliases.length > 10 ||
        args.aliases.some((x) => typeof x !== 'string' || !x.trim() || x.trim().length > 40)
      ) {
        auditCall('denied', serviceId, 'INVALID_ALIASES');
        return { isError: true, data: { error: 'aliases 须为最多 10 项、每项 1-40 字的字符串数组' } };
      }
      metaPatch.aliases = args.aliases.map((x) => (x as string).trim());
      updatedFields.push('aliases');
    }

    if (args.tags !== undefined) {
      if (
        !Array.isArray(args.tags) ||
        args.tags.length > 10 ||
        args.tags.some((x) => typeof x !== 'string' || !x.trim() || x.trim().length > 24)
      ) {
        auditCall('denied', serviceId, 'INVALID_TAGS');
        return { isError: true, data: { error: 'tags 须为最多 10 项、每项 1-24 字的字符串数组' } };
      }
      metaPatch.tags = args.tags.map((x) => (x as string).trim());
      updatedFields.push('tags');
    }

    if (args.icon !== undefined) {
      if (typeof args.icon !== 'string' || !args.icon.trim() || args.icon.trim().length > 80) {
        auditCall('denied', serviceId, 'INVALID_ICON');
        return { isError: true, data: { error: '图标标识须为 1 到 80 个字符' } };
      }
      const nextIcon = args.icon.trim();
      if (nextIcon !== existing.icon) {
        metaPatch.icon = nextIcon;
        updatedFields.push('icon');
      }
    }

    // 预校验移动服务环境（高风险操作：统一转入网页端人工审批，且提交前严格执行分权与脱敏隔离校验）。
    let moveEnvProposal: MoveServiceEnvPayload | null = null;
    if (args.moveEnv !== undefined) {
      const mv = args.moveEnv as { fromEnv?: unknown; toEnv?: unknown };
      const fromEnv = typeof mv?.fromEnv === 'string' ? mv.fromEnv.trim() : '';
      const toEnv = typeof mv?.toEnv === 'string' ? mv.toEnv.trim() : '';
      if (!fromEnv || !toEnv) {
        auditCall('denied', serviceId, 'INVALID_MOVE_ENV');
        return { isError: true, data: { error: 'moveEnv 必须包含 fromEnv 与 toEnv 环境名称' } };
      }
      if (fromEnv !== toEnv) {
        const sourceSe = this.appDb.db
          .prepare(
            `SELECT se.id, se.env_id, e.is_production
             FROM service_environments se
             JOIN environments e ON e.id = se.env_id
             WHERE se.team_id = ? AND se.service_id = ? AND e.name = ?`,
          )
          .get(caller.teamId, serviceId, fromEnv) as
          | { id: string; env_id: string; is_production: number }
          | undefined;
        if (!sourceSe) {
          auditCall('denied', serviceId, 'SOURCE_ENV_NOT_FOUND');
          return { isError: true, data: { error: `该服务尚未登记「${fromEnv}」环境` } };
        }
        const targetEnv = this.appDb.db
          .prepare('SELECT id, name, is_production FROM environments WHERE team_id = ? AND name = ?')
          .get(caller.teamId, toEnv) as
          | { id: string; name: string; is_production: number }
          | undefined;
        if (!targetEnv) {
          auditCall('denied', serviceId, 'TARGET_ENV_NOT_FOUND');
          return { isError: true, data: { error: `目标环境「${toEnv}」不存在于当前团队` } };
        }

        // 与 CatalogService.moveServiceEnvironment 遵循完全一致的分权与脱敏规则：
        const activeBindingCount = (
          this.appDb.db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM credential_bindings b
               JOIN credentials c ON c.id = b.credential_id
               WHERE b.service_env_id = ? AND b.team_id = ? AND c.deleted_at IS NULL`,
            )
            .get(sourceSe.id, caller.teamId) as { cnt: number }
        ).cnt;
        if (activeBindingCount > 0 && !caller.roles.includes('grant_manager')) {
          auditCall('denied', serviceId, 'CREDENTIAL_BINDING_PERMISSION_REQUIRED');
          return {
            isError: true,
            data: {
              error:
                '该服务环境已关联业务凭据，变更环境会影响凭据关联与轮换范围，需要团队授权负责人操作或先解除凭据关联',
              code: 'CREDENTIAL_BINDING_PERMISSION_REQUIRED',
            },
          };
        }

        if (sourceSe.is_production !== targetEnv.is_production) {
          const incompatibleCount = (
            this.appDb.db
              .prepare(
                `SELECT COUNT(*) AS cnt
                 FROM credential_bindings b
                 JOIN credentials c ON c.id = b.credential_id
                 JOIN environments ce ON ce.id = c.env_id
                 WHERE b.service_env_id = ? AND b.team_id = ? AND c.deleted_at IS NULL AND ce.is_production != ?`,
              )
              .get(sourceSe.id, caller.teamId, targetEnv.is_production) as { cnt: number }
          ).cnt;
          if (incompatibleCount > 0) {
            auditCall('denied', serviceId, 'CROSS_ENV_BINDING_FORBIDDEN');
            return {
              isError: true,
              data: {
                error:
                  '当前服务环境已关联与目标环境隔离级别不兼容的凭据，跨越生产与非生产环境前请由授权负责人在凭据中心解除关联',
                code: 'CROSS_ENV_BINDING_FORBIDDEN',
              },
            };
          }
        }

        moveEnvProposal = {
          serviceId,
          serviceEnvId: sourceSe.id,
          fromEnvId: sourceSe.env_id,
          fromEnvName: fromEnv,
          toEnvId: targetEnv.id,
          toEnvName: targetEnv.name,
        };
      }
    }

    // 预校验入口增改：非生产环境直接通过 CatalogService 执行；涉及生产环境则转入网页审批队列。
    let directEntryPlan: {
      entryId: string | null;
      envId: string;
      label: string;
      url: string;
    } | null = null;
    let prodEntryProposal: UpdateProdEntryPayload | null = null;

    if (args.upsertEntry !== undefined) {
      const up = args.upsertEntry as {
        entryId?: unknown;
        env?: unknown;
        label?: unknown;
        url?: unknown;
      };
      const entryId = typeof up?.entryId === 'string' && up.entryId.trim() ? up.entryId.trim() : null;
      const envName = typeof up?.env === 'string' ? up.env.trim() : '';
      const label = typeof up?.label === 'string' ? up.label.trim() : '';
      const rawUrl = typeof up?.url === 'string' ? up.url.trim() : '';

      if (!envName || !label || label.length > 40 || !rawUrl) {
        auditCall('denied', serviceId, 'INVALID_ENTRY_ARGS');
        return {
          isError: true,
          data: { error: 'upsertEntry 必须提供有效的 env、label（1-40 字）与 url' },
        };
      }

      let validated;
      try {
        validated = validateEntryUrl(rawUrl, this.config);
      } catch (err) {
        auditCall('denied', serviceId, 'INVALID_ENTRY_URL');
        return {
          isError: true,
          data: { error: err instanceof Error ? err.message : '入口地址不符合安全策略' },
        };
      }

      const targetEnv = this.appDb.db
        .prepare('SELECT id, name, is_production FROM environments WHERE team_id = ? AND name = ?')
        .get(caller.teamId, envName) as { id: string; name: string; is_production: number } | undefined;
      if (!targetEnv) {
        auditCall('denied', serviceId, 'ENV_NOT_FOUND');
        return { isError: true, data: { error: `环境「${envName}」不存在于当前团队` } };
      }

      let existingEntry:
        | {
            id: string;
            label: string;
            url: string;
            env_id: string;
            env_name: string;
            is_production: number;
          }
        | undefined;
      if (entryId) {
        existingEntry = this.appDb.db
          .prepare(
            `SELECT en.id, en.label, en.url, se.env_id, e.name AS env_name, e.is_production
             FROM entries en
             JOIN service_environments se ON se.id = en.service_env_id
             JOIN environments e ON e.id = se.env_id
             WHERE en.id = ? AND en.team_id = ? AND se.service_id = ? AND en.archived_at IS NULL`,
          )
          .get(entryId, caller.teamId, serviceId) as
          | {
              id: string;
              label: string;
              url: string;
              env_id: string;
              env_name: string;
              is_production: number;
            }
          | undefined;
        if (!existingEntry) {
          auditCall('denied', entryId, 'ENTRY_NOT_FOUND');
          return { isError: true, data: { error: '指定的入口编号不属于当前服务或已归档' } };
        }
      }

      const involvesProduction =
        targetEnv.is_production === 1 || (existingEntry?.is_production ?? 0) === 1;
      if (involvesProduction) {
        prodEntryProposal = {
          serviceId,
          entryId,
          envId: targetEnv.id,
          envName: targetEnv.name,
          label,
          url: validated.url,
          previousUrl: existingEntry?.url ?? null,
          previousLabel: existingEntry?.label ?? null,
          previousEnvId: existingEntry?.env_id ?? null,
          previousEnvName: existingEntry?.env_name ?? null,
        };
      } else {
        directEntryPlan = {
          entryId,
          envId: targetEnv.id,
          label,
          url: validated.url,
        };
        updatedFields.push('upsertEntry');
      }
    }

    if (updatedFields.length === 0 && !moveEnvProposal && !prodEntryProposal) {
      auditCall('success', serviceId);
      return {
        isError: false,
        data: {
          ok: true,
          id: serviceId,
          name: existing.name,
          updatedFields: [],
          message: '未检测到需要变更的字段',
        },
      };
    }

    const authCtx = this.buildCallerAuthContext(caller);
    let upsertedEntryId: string | null = directEntryPlan?.entryId ?? null;
    let finalName = existing.name;
    let finalGroup = existing.group_name;
    let finalDescription = existing.description;
    let finalRunbookLength = (existing.runbook_md ?? '').length;
    const pendingProposals: Array<{ id: string; kind: McpProposalKind; summary: string }> = [];

    this.appDb.transaction(() => {
      if (Object.keys(metaPatch).length > 0) {
        const updatedSvc = this.catalog.updateService(
          authCtx,
          caller.teamId,
          serviceId,
          metaPatch,
          requestId,
        );
        finalName = updatedSvc.name;
        finalGroup = updatedSvc.groupName;
        finalDescription = updatedSvc.description;
        finalRunbookLength = updatedSvc.runbookMd.length;
      }

      if (directEntryPlan) {
        if (directEntryPlan.entryId) {
          this.catalog.updateEntry(
            authCtx,
            directEntryPlan.entryId,
            {
              envId: directEntryPlan.envId,
              label: directEntryPlan.label,
              url: directEntryPlan.url,
            },
            requestId,
          );
          upsertedEntryId = directEntryPlan.entryId;
        } else {
          const beforeIds = new Set(
            (
              this.appDb.db
                .prepare(
                  `SELECT en.id FROM entries en
                   JOIN service_environments se ON se.id = en.service_env_id
                   WHERE se.service_id = ? AND en.team_id = ? AND en.archived_at IS NULL`,
                )
                .all(serviceId, caller.teamId) as Array<{ id: string }>
            ).map((r) => r.id),
          );
          const detailAfter = this.catalog.createEntry(
            authCtx,
            caller.teamId,
            serviceId,
            {
              envId: directEntryPlan.envId,
              label: directEntryPlan.label,
              url: directEntryPlan.url,
              icon: 'Globe',
            },
            requestId,
          );
          for (const env of detailAfter.environments) {
            const added = env.entries.find((e) => !beforeIds.has(e.id));
            if (added) {
              upsertedEntryId = added.id;
              break;
            }
          }
        }
      }

      if (prodEntryProposal) {
        const summary = prodEntryProposal.entryId
          ? `修改生产入口「${prodEntryProposal.label}」地址：${prodEntryProposal.previousUrl ?? ''} -> ${prodEntryProposal.url}`
          : `新增生产入口「${prodEntryProposal.label}」：${prodEntryProposal.url}`;
        const prop = this.createPendingProposalInTx({
          caller,
          kind: 'update_prod_entry',
          serviceName: finalName,
          envId: prodEntryProposal.envId,
          entryUrl: prodEntryProposal.url,
          groupName: finalGroup,
          description: summary,
          payload: prodEntryProposal as unknown as Record<string, unknown>,
        });
        pendingProposals.push({ id: prop.code, kind: 'update_prod_entry', summary });
      }

      if (moveEnvProposal) {
        const primaryUrl = (
          this.appDb.db
            .prepare(
              `SELECT url FROM entries
               WHERE service_env_id = ? AND archived_at IS NULL
               ORDER BY sort_order ASC, created_at ASC LIMIT 1`,
            )
            .get(moveEnvProposal.serviceEnvId) as { url: string } | undefined
        )?.url ?? '';
        const summary = `将服务「${finalName}」环境由「${moveEnvProposal.fromEnvName}」迁移至「${moveEnvProposal.toEnvName}」`;
        const prop = this.createPendingProposalInTx({
          caller,
          kind: 'move_service_env',
          serviceName: finalName,
          envId: moveEnvProposal.toEnvId,
          entryUrl: primaryUrl,
          groupName: finalGroup,
          description: summary,
          payload: moveEnvProposal as unknown as Record<string, unknown>,
        });
        pendingProposals.push({ id: prop.code, kind: 'move_service_env', summary });
      }
    });

    auditCall('success', serviceId);
    const hasApproval = pendingProposals.length > 0;
    return {
      isError: false,
      data: {
        ok: true,
        id: serviceId,
        name: finalName,
        group: finalGroup,
        description: finalDescription,
        runbookLength: finalRunbookLength,
        upsertedEntryId,
        updatedFields,
        ...(hasApproval
          ? {
              requiresApproval: true,
              proposalId: pendingProposals[0]!.id,
              status: 'pending',
              pendingProposals,
              message: `高风险变更（${pendingProposals.map((p) => p.id).join('、')}）已进入网页审批队列，请前往网页端「MCP 接入 → 待确认」核对并经二次验证后生效。`,
            }
          : {}),
      },
    };
  }

  private handleListExpiringCredentials(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const days = args.days === undefined ? 7 : Number(args.days);
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      auditCall('denied', null, 'INVALID_DAYS');
      return { isError: true, data: { error: 'days 必须为 1 至 90 的整数' } };
    }

    const now = Date.now();
    const cutoff = now + days * DAY_MS;
    const isGrantManager = caller.roles.includes('grant_manager');

    // 仅返回固定元数据字段（name / kind / env / daysRemaining），绝不解密或返回任何凭据值。
    const rows = isGrantManager
      ? (this.appDb.db
          .prepare(
            `SELECT c.name, c.kind, e.name AS env_name, c.expires_at
             FROM credentials c
             JOIN environments e ON e.id = c.env_id
             WHERE c.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
               AND c.expires_at IS NOT NULL AND c.expires_at <= ?
             ORDER BY c.expires_at ASC LIMIT 50`,
          )
          .all(caller.teamId, cutoff) as Array<{
          name: string;
          kind: string;
          env_name: string;
          expires_at: number;
        }>)
      : (this.appDb.db
          .prepare(
            `SELECT DISTINCT c.name, c.kind, e.name AS env_name, c.expires_at
             FROM credentials c
             JOIN environments e ON e.id = c.env_id
             JOIN credential_grants g ON g.credential_id = c.id
             WHERE c.team_id = ? AND c.status = 'active' AND c.deleted_at IS NULL
               AND c.expires_at IS NOT NULL AND c.expires_at <= ?
               AND g.membership_id = ? AND g.revoked_at IS NULL
               AND (g.expires_at IS NULL OR g.expires_at > ?)
             ORDER BY c.expires_at ASC LIMIT 50`,
          )
          .all(caller.teamId, cutoff, caller.membershipId, now) as Array<{
          name: string;
          kind: string;
          env_name: string;
          expires_at: number;
        }>);

    const items = rows.map((r) => ({
      name: r.name,
      kind: r.kind,
      env: r.env_name,
      daysRemaining: Math.ceil((r.expires_at - now) / DAY_MS),
    }));

    auditCall('success', null);
    return { isError: false, data: { items } };
  }

  private handleProposeService(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const canEditDir =
      caller.roles.includes('directory_maintainer') || caller.roles.includes('grant_manager');
    if (!canEditDir) {
      auditCall('denied', null, 'NO_DIRECTORY_PERMISSION');
      return { isError: true, data: { error: '当前成员无目录维护权限，不能提交服务建议' } };
    }

    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    const envName = typeof args.env === 'string' ? args.env.trim() : '通用';
    let groupName =
      typeof args.group === 'string' && args.group.trim() ? args.group.trim().slice(0, 32) : '';
    if (!groupName) {
      const authCtx = this.buildCallerAuthContext(caller);
      const teamGroups = this.catalog.listServiceGroups(authCtx, caller.teamId);
      groupName =
        teamGroups.find((g) => g.name === '研发工具')?.name ?? teamGroups[0]?.name ?? '研发工具';
    }
    const desc =
      typeof args.description === 'string' ? args.description.trim().slice(0, 200) : '通过 MCP 建议添加';

    if (!name || name.length > 60) {
      auditCall('denied', null, 'INVALID_SERVICE_NAME');
      return { isError: true, data: { error: '请提供 1 到 60 字符的服务名称' } };
    }

    let validatedUrl;
    try {
      validatedUrl = validateEntryUrl(url, this.config);
    } catch (err) {
      auditCall('denied', null, 'INVALID_PROPOSAL_URL');
      return {
        isError: true,
        data: { error: err instanceof Error ? err.message : '入口地址不符合安全策略' },
      };
    }

    const env = this.appDb.db
      .prepare('SELECT id, name FROM environments WHERE team_id = ? AND name = ?')
      .get(caller.teamId, envName) as { id: string; name: string } | undefined;
    if (!env) {
      auditCall('denied', null, 'ENV_NOT_FOUND');
      return { isError: true, data: { error: `环境「${envName}」不存在于当前团队` } };
    }

    const dupService = this.appDb.db
      .prepare('SELECT id FROM services WHERE team_id = ? AND name = ? AND archived_at IS NULL')
      .get(caller.teamId, name);
    if (dupService) {
      auditCall('denied', null, 'SERVICE_ALREADY_EXISTS');
      return { isError: true, data: { error: '团队目录中已存在同名服务' } };
    }

    const existingPending = this.appDb.db
      .prepare(
        "SELECT code FROM mcp_proposals WHERE team_id = ? AND service_name = ? AND status = 'pending' AND proposal_kind = 'create_service'",
      )
      .get(caller.teamId, name) as { code: string } | undefined;
    if (existingPending) {
      auditCall('denied', existingPending.code, 'DUPLICATE_PENDING_PROPOSAL');
      return {
        isError: true,
        data: { error: '已有同名待确认建议', id: existingPending.code },
      };
    }

    const created = this.appDb.transaction(() =>
      this.createPendingProposalInTx({
        caller,
        kind: 'create_service',
        serviceName: name,
        envId: env.id,
        entryUrl: validatedUrl.url,
        groupName,
        description: desc,
        payload: {},
      }),
    );

    auditCall('success', created.id);
    return {
      isError: false,
      data: {
        id: created.code,
        status: 'pending',
        message: '建议已登记为待确认，请前往网页端 MCP 接入页核对地址并手动确认。',
      },
    };
  }

  private handleGetProposalStatus(
    caller: McpCallerContext,
    args: Record<string, unknown>,
    auditCall: (result: 'success' | 'denied' | 'error', objectId: string | null, reasonCode?: string) => void,
  ): { isError: boolean; data: Record<string, unknown> } {
    const code = typeof args.id === 'string' ? args.id.trim() : '';
    if (!code) {
      auditCall('denied', null, 'MISSING_PROPOSAL_ID');
      return { isError: true, data: { error: '请提供建议编号 id' } };
    }

    const row = this.appDb.db
      .prepare(
        `SELECT id, code, proposal_kind, status, service_name, description, created_at, reviewed_at
         FROM mcp_proposals
         WHERE team_id = ? AND code = ? AND submitted_by_user_id = ?`,
      )
      .get(caller.teamId, code, caller.userId) as
      | {
          id: string;
          code: string;
          proposal_kind: McpProposalKind;
          status: string;
          service_name: string;
          description: string;
          created_at: number;
          reviewed_at: number | null;
        }
      | undefined;

    if (!row) {
      auditCall('denied', code, 'PROPOSAL_NOT_FOUND');
      return { isError: true, data: { error: '未找到本人提交的该建议编号' } };
    }

    auditCall('success', row.id);
    return {
      isError: false,
      data: {
        id: row.code,
        kind: row.proposal_kind ?? 'create_service',
        serviceName: row.service_name,
        description: row.description,
        status: row.status,
        createdAt: row.created_at,
        reviewedAt: row.reviewed_at,
      },
    };
  }

  async testToolFromWeb(
    ctx: AuthContext,
    teamId: string,
    toolName: McpToolName,
    args: Record<string, unknown>,
    allowedTools: McpToolName[],
    requestId: string,
  ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
    const team = this.identity.getTeamMembership(ctx, teamId);
    this.ensureTeamMcpEnabled(teamId);
    const caller: McpCallerContext = {
      connectionId: null,
      clientName: '页面试用',
      userId: ctx.user.id,
      displayName: ctx.user.display_name,
      teamId,
      membershipId: team.membershipId,
      roles: team.roles,
      allowedTools: new Set(allowedTools),
    };
    return this.executeTool(caller, toolName, args, requestId);
  }

  listProposals(ctx: AuthContext, teamId: string): McpProposalDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const canReview =
      team.roles.includes('directory_maintainer') || team.roles.includes('grant_manager');

    const rows = canReview
      ? (this.appDb.db
          .prepare(
            `SELECT p.*, e.name AS env_name, su.display_name AS submitter_name, ru.display_name AS reviewer_name
             FROM mcp_proposals p
             JOIN environments e ON e.id = p.env_id
             JOIN users su ON su.id = p.submitted_by_user_id
             LEFT JOIN users ru ON ru.id = p.reviewed_by_user_id
             WHERE p.team_id = ?
             ORDER BY p.created_at DESC LIMIT 100`,
          )
          .all(teamId) as Array<any>)
      : (this.appDb.db
          .prepare(
            `SELECT p.*, e.name AS env_name, su.display_name AS submitter_name, ru.display_name AS reviewer_name
             FROM mcp_proposals p
             JOIN environments e ON e.id = p.env_id
             JOIN users su ON su.id = p.submitted_by_user_id
             LEFT JOIN users ru ON ru.id = p.reviewed_by_user_id
             WHERE p.team_id = ? AND p.submitted_by_user_id = ?
             ORDER BY p.created_at DESC LIMIT 100`,
          )
          .all(teamId, ctx.user.id) as Array<any>);

    return rows.map((r) => {
      let parsedPayload: Record<string, unknown> = {};
      try {
        parsedPayload = JSON.parse(r.payload_json || '{}');
      } catch {
        parsedPayload = {};
      }
      return {
        id: r.id,
        code: r.code,
        kind: (r.proposal_kind ?? 'create_service') as McpProposalKind,
        teamId: r.team_id,
        connectionId: r.connection_id,
        submittedByDisplayName: r.submitter_name,
        serviceName: r.service_name,
        envId: r.env_id,
        envName: r.env_name,
        entryUrl: r.entry_url,
        groupName: r.group_name,
        description: r.description,
        payload: parsedPayload,
        status: r.status,
        reviewedByDisplayName: r.reviewer_name ?? null,
        createdAt: r.created_at,
        reviewedAt: r.reviewed_at,
      };
    });
  }

  reviewProposal(
    ctx: AuthContext,
    proposalId: string,
    input: ReviewMcpProposalRequest,
    requestId: string,
  ): McpProposalDto {
    const prop = this.appDb.db
      .prepare('SELECT * FROM mcp_proposals WHERE id = ?')
      .get(proposalId) as
      | {
          id: string;
          code: string;
          team_id: string;
          service_name: string;
          env_id: string;
          entry_url: string;
          group_name: string;
          description: string;
          proposal_kind: McpProposalKind;
          payload_json: string;
          status: string;
        }
      | undefined;

    if (!prop) throw notFoundError('建议不存在');
    const team = this.identity.requireTeamRole(ctx, prop.team_id, [
      'directory_maintainer',
      'grant_manager',
    ]);

    if (prop.status !== 'pending') {
      throw conflictError('该建议已处理，不能重复确认或拒绝', 'PROPOSAL_ALREADY_PROCESSED');
    }

    const now = Date.now();
    const kind: McpProposalKind = prop.proposal_kind ?? 'create_service';
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(prop.payload_json || '{}');
    } catch {
      payload = {};
    }

    if (input.decision === 'reject') {
      this.appDb.transaction(() => {
        const res = this.appDb.db
          .prepare(
            "UPDATE mcp_proposals SET status = 'rejected', reviewed_by_user_id = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'",
          )
          .run(ctx.user.id, now, prop.id);
        if (res.changes !== 1) throw conflictError('该建议已被处理');

        this.audit.record({
          requestId,
          teamId: prop.team_id,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '拒绝 MCP 建议',
          objectType: 'mcp_proposal',
          objectId: prop.id,
          objectLabel: `${prop.code} · ${prop.service_name}`,
          result: 'success',
        });
      });
    } else {
      // 所有高风险提案审批通过均要求网页端近期二次验证。
      this.identity.ensureRecentStepUp(ctx);

      this.appDb.transaction(() => {
        const updated = this.appDb.db
          .prepare(
            `UPDATE mcp_proposals
             SET status = 'approved', reviewed_by_user_id = ?, reviewed_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(ctx.user.id, now, prop.id);
        if (updated.changes !== 1) {
          throw conflictError('该建议已被其他请求处理，已防止重复执行');
        }

        let createdServiceId: string | null = null;

        if (kind === 'create_service') {
          const created = this.catalog.createService(
            ctx,
            prop.team_id,
            {
              name: prop.service_name,
              description: input.description ?? prop.description,
              groupName: (input.groupName ?? prop.group_name).trim(),
              aliases: [],
              tags: [],
              icon: 'Globe',
              color: '#7b61ff',
              ownerMembershipId: team.membershipId,
              envId: prop.env_id,
              entryLabel: '主入口',
              entryUrl: prop.entry_url,
              entryIcon: 'Globe',
            },
            requestId,
          );
          createdServiceId = created.id;
        } else if (kind === 'update_prod_entry') {
          const p = payload as unknown as UpdateProdEntryPayload;
          if (!p.serviceId || !p.envId || !p.label || !p.url) {
            throw badRequestError('生产入口变更提案数据不完整');
          }
          if (p.entryId) {
            // 审批执行前核对原始快照，防止期间人工修改被旧提案静默覆盖。
            const currentEntry = this.appDb.db
              .prepare(
                `SELECT en.id, en.label, en.url, en.archived_at, se.env_id, se.service_id
                 FROM entries en
                 JOIN service_environments se ON se.id = en.service_env_id
                 WHERE en.id = ? AND en.team_id = ?`,
              )
              .get(p.entryId, prop.team_id) as
              | {
                  id: string;
                  label: string;
                  url: string;
                  archived_at: number | null;
                  env_id: string;
                  service_id: string;
                }
              | undefined;
            if (!currentEntry || currentEntry.archived_at !== null || currentEntry.service_id !== p.serviceId) {
              throw conflictError(
                '目标生产入口在建议提交后已被归档或移除，请拒绝该建议并按最新状态重新提交',
                'PROPOSAL_CONFLICT',
              );
            }
            const urlChanged = p.previousUrl !== null && currentEntry.url !== p.previousUrl;
            const labelChanged = p.previousLabel !== null && currentEntry.label !== p.previousLabel;
            const envChanged = Boolean(p.previousEnvId) && currentEntry.env_id !== p.previousEnvId;
            if (urlChanged || labelChanged || envChanged) {
              throw conflictError(
                '该生产入口在建议提交后已被修改，为避免覆盖最新配置已阻止执行，请拒绝并基于当前地址重新提交',
                'PROPOSAL_CONFLICT',
              );
            }
            this.catalog.updateEntry(
              ctx,
              p.entryId,
              { envId: p.envId, label: p.label, url: p.url },
              requestId,
            );
          } else {
            const dupNew = this.appDb.db
              .prepare(
                `SELECT en.id FROM entries en
                 JOIN service_environments se ON se.id = en.service_env_id
                 WHERE en.team_id = ? AND se.service_id = ? AND se.env_id = ?
                   AND en.archived_at IS NULL AND (en.url = ? OR en.label = ?)
                 LIMIT 1`,
              )
              .get(prop.team_id, p.serviceId, p.envId, p.url, p.label);
            if (dupNew) {
              throw conflictError(
                '该生产环境在建议提交后已新增同名或同地址入口，请拒绝该建议并核对最新配置',
                'PROPOSAL_CONFLICT',
              );
            }
            this.catalog.createEntry(
              ctx,
              prop.team_id,
              p.serviceId,
              { envId: p.envId, label: p.label, url: p.url, icon: 'Globe' },
              requestId,
            );
          }
          createdServiceId = p.serviceId;
        } else if (kind === 'move_service_env') {
          const p = payload as unknown as MoveServiceEnvPayload;
          if (!p.serviceId || !p.serviceEnvId || !p.toEnvId) {
            throw badRequestError('服务环境迁移提案数据不完整');
          }
          const currentSe = this.appDb.db
            .prepare(
              'SELECT id, env_id FROM service_environments WHERE id = ? AND service_id = ? AND team_id = ?',
            )
            .get(p.serviceEnvId, p.serviceId, prop.team_id) as
            | { id: string; env_id: string }
            | undefined;
          if (!currentSe || (p.fromEnvId && currentSe.env_id !== p.fromEnvId)) {
            throw conflictError(
              '该服务环境在建议提交后已发生变化，请拒绝该建议并按当前环境重新提交',
              'PROPOSAL_CONFLICT',
            );
          }
          // 统一委托 CatalogService.moveServiceEnvironment：自动复核授权负责人权限、生产隔离与轮换重确认。
          this.catalog.moveServiceEnvironment(
            ctx,
            prop.team_id,
            p.serviceId,
            p.serviceEnvId,
            p.toEnvId,
            requestId,
          );
          createdServiceId = p.serviceId;
        } else if (kind === 'delete_service_group') {
          const p = payload as unknown as DeleteServiceGroupPayload;
          if (!p.groupId) {
            throw badRequestError('删除分组提案数据不完整');
          }
          const currentGrp = this.appDb.db
            .prepare('SELECT id, name FROM service_groups WHERE id = ? AND team_id = ?')
            .get(p.groupId, prop.team_id) as { id: string; name: string } | undefined;
          if (!currentGrp || (p.groupName && currentGrp.name !== p.groupName)) {
            throw conflictError(
              '目标服务分组在建议提交后已被修改或删除，请拒绝该建议并按最新状态重新提交',
              'PROPOSAL_CONFLICT',
            );
          }
          this.catalog.deleteServiceGroup(
            ctx,
            prop.team_id,
            p.groupId,
            p.targetGroupId ?? undefined,
            requestId,
          );
        }

        if (createdServiceId) {
          this.appDb.db
            .prepare('UPDATE mcp_proposals SET created_service_id = ? WHERE id = ?')
            .run(createdServiceId, prop.id);
        }

        this.audit.record({
          requestId,
          teamId: prop.team_id,
          actorUserId: ctx.user.id,
          actorDisplayName: ctx.user.display_name,
          action: '确认 MCP 建议',
          objectType: 'mcp_proposal',
          objectId: prop.id,
          objectLabel: `${prop.code} · ${prop.service_name} (${kind})`,
          result: 'success',
        });
      });
    }

    const updatedList = this.listProposals(ctx, prop.team_id);
    const found = updatedList.find((p) => p.id === prop.id);
    if (!found) throw notFoundError('建议不存在');
    return found;
  }

  listMcpLogs(ctx: AuthContext, teamId: string): McpLogDto[] {
    const team = this.identity.getTeamMembership(ctx, teamId);
    const seeAll = team.roles.includes('grant_manager') || team.roles.includes('auditor');
    const rows = seeAll
      ? (this.appDb.db
          .prepare(
            `SELECT id, request_id, actor_display_name, object_label, action, object_id, result, reason_code, created_at
             FROM audit_events
             WHERE team_id = ? AND object_type = 'mcp_tool'
             ORDER BY created_at DESC LIMIT 100`,
          )
          .all(teamId) as Array<any>)
      : (this.appDb.db
          .prepare(
            `SELECT id, request_id, actor_display_name, object_label, action, object_id, result, reason_code, created_at
             FROM audit_events
             WHERE team_id = ? AND object_type = 'mcp_tool' AND actor_user_id = ?
             ORDER BY created_at DESC LIMIT 100`,
          )
          .all(teamId, ctx.user.id) as Array<any>);

    return rows.map((r) => ({
      id: r.id,
      requestId: r.request_id,
      actorDisplayName: r.actor_display_name,
      clientName: r.object_label,
      toolName: String(r.action).replace(/^MCP:/, ''),
      objectId: r.object_id,
      result: r.result,
      reasonCode: r.reason_code,
      createdAt: r.created_at,
    }));
  }

  /**
   * 处理 Streamable HTTP MCP 请求（/mcp）：
   * 每次请求构造绑定当前认证调用方的无状态 McpServer 实例。
   */
  async handleStreamableHttpRequest(
    caller: McpCallerContext,
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
    requestId: string,
  ): Promise<void> {
    const server = new McpServer({
      name: 'pharosdeck',
      version: this.config.appVersion,
    });

    const wrap = (toolName: McpToolName) => async (args: Record<string, unknown>) => {
      const outcome = await this.executeTool(caller, toolName, args, requestId);
      return {
        isError: outcome.isError,
        content: [{ type: 'text' as const, text: JSON.stringify(outcome.data) }],
      };
    };

    server.registerTool(
      'search_services',
      {
        description: '按关键词、分组和环境检索当前团队的服务列表、摘要、是否已有操作文档及环境。',
        inputSchema: {
          query: z.string().max(80).optional(),
          env: z.string().max(24).optional(),
          group: z.string().max(32).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      wrap('search_services'),
    );

    server.registerTool(
      'get_service',
      {
        description: '查询指定服务的详细信息、Markdown 操作说明文档、负责人及全部或指定环境的入口地址与最新检测状态。',
        inputSchema: {
          id: z.string().min(1).max(64),
          env: z.string().min(1).max(24).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      wrap('get_service'),
    );

    server.registerTool(
      'check_service_status',
      {
        description:
          '查询当前团队服务的入口存活状态。默认 refresh=false 仅读取缓存快照；传入 refresh=true 时按库中最新有效地址实时探测（单次最多 20 条）。',
        inputSchema: {
          serviceId: z.string().min(1).max(64).optional(),
          env: z.string().max(24).optional(),
          group: z.string().max(32).optional(),
          onlyAbnormal: z.boolean().optional(),
          refresh: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true },
      },
      wrap('check_service_status'),
    );

    server.registerTool(
      'list_service_groups',
      {
        description: '列出当前团队全部自定义服务分组的名称、编号、色标、排序值、服务数与待审批建议数。',
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      wrap('list_service_groups'),
    );

    server.registerTool(
      'manage_service_group',
      {
        description:
          '管理当前团队自定义服务分组：action=create 新增、action=update 改名（级联同步服务）/改色/调序直接生效；action=delete 删除分组自动生成待确认审批建议，需在网页端二次验证审批后执行。',
        inputSchema: {
          action: z.enum(['create', 'update', 'delete']),
          id: z.string().min(1).max(64).optional(),
          name: z.string().trim().min(1).max(32).optional(),
          newName: z.string().trim().min(1).max(32).optional(),
          color: z.string().regex(HEX_COLOR_RE).optional(),
          sortOrder: z.number().int().min(0).max(10000).optional(),
          targetGroupId: z.string().min(1).max(64).optional(),
          targetGroupName: z.string().trim().min(1).max(32).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      wrap('manage_service_group'),
    );

    server.registerTool(
      'update_service',
      {
        description:
          '编辑服务信息：修改名称、分组、摘要、Markdown 操作说明文档 runbookMd、标签/别名及非生产环境入口直接生效；修改生产环境入口地址或移动服务环境（moveEnv）属高风险操作，会自动转入网页端人工审批后生效。',
        inputSchema: {
          id: z.string().min(1).max(64),
          name: z.string().trim().min(1).max(60).optional(),
          group: z.string().trim().min(1).max(32).optional(),
          description: z.string().max(200).optional(),
          runbookMd: z.string().max(50000).optional(),
          aliases: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
          tags: z.array(z.string().trim().min(1).max(24)).max(10).optional(),
          icon: z.string().trim().min(1).max(80).optional(),
          moveEnv: z
            .object({
              fromEnv: z.string().trim().min(1).max(24),
              toEnv: z.string().trim().min(1).max(24),
            })
            .optional(),
          upsertEntry: z
            .object({
              entryId: z.string().min(1).max(64).optional(),
              env: z.string().trim().min(1).max(24),
              label: z.string().trim().min(1).max(40),
              url: z.string().url().max(512),
            })
            .optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      wrap('update_service'),
    );

    server.registerTool(
      'list_expiring_credentials',
      {
        description: '仅返回本人可见的即将到期凭据名称、类型、环境和剩余天数，绝不返回密码或密钥。',
        inputSchema: {
          days: z.number().int().min(1).max(90).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      wrap('list_expiring_credentials'),
    );

    server.registerTool(
      'propose_service',
      {
        description: '提交服务登记建议进入待确认状态，需成员在网页端核对并确认后才会加入目录。',
        inputSchema: {
          name: z.string().trim().min(1).max(60),
          url: z.string().url().max(512),
          env: z.string().trim().min(1).max(24),
          group: z.string().max(32).optional(),
          description: z.string().max(200).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      wrap('propose_service'),
    );

    server.registerTool(
      'get_proposal_status',
      {
        description: '按建议编号查询本人提交建议的处理状态。',
        inputSchema: {
          id: z.string().min(1).max(32),
        },
        annotations: { readOnlyHint: true },
      },
      wrap('get_proposal_status'),
    );

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      await transport.handleRequest(req, res, parsedBody);
    } finally {
      await transport.close();
      await server.close();
    }
  }
}
