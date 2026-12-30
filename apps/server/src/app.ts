import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import {
  ActivateAccountRequestSchema,
  AddIncidentNoteRequestSchema,
  AdminSetPasswordRequestSchema,
  AddTeamMemberRequestSchema,
  AuditQuerySchema,
  BatchCreateGrantsRequestSchema,
  BatchCredentialBindingsInputSchema,
  BatchOpenQuickLinksRequestSchema,
  BrandingDtoSchema,
  type BrandingDto,
  ChangePasswordRequestSchema,
  ClaimIncidentRequestSchema,
  CompleteRotationRequestSchema,
  CreateCredentialRequestSchema,
  CreateEntryRequestSchema,
  CreateEnvironmentRequestSchema,
  CreateGrantRequestSchema,
  CreateMaintenanceWindowRequestSchema,
  CreateMcpConnectionRequestSchema,
  CreatePlatformUserRequestSchema,
  CreateQuickLinkRequestSchema,
  CreateRotationRequestSchema,
  CreateServiceGroupRequestSchema,
  CreateServiceRequestSchema,
  CreateTeamRequestSchema,
  CreateWorkspaceRequestSchema,
  CredentialBindingInputSchema,
  DeleteServiceGroupRequestSchema,
  ExportMigrationBackupRequestSchema,
  FetchFaviconRequestSchema,
  GenerateBackupKeyRequestSchema,
  ImportMigrationBackupRequestSchema,
  LoginRequestSchema,
  McpToolNameSchema,
  MonitorPolicySchema,
  MoveServiceEnvironmentRequestSchema,
  OpenQuickLinkRequestSchema,
  OpenWorkspaceQuickLinksRequestSchema,
  PasswordPolicySchema,
  PreviewMigrationBackupRequestSchema,
  RemovePlatformUserRequestSchema,
  RecoveryCodeRequestSchema,
  ReorderServiceGroupsRequestSchema,
  ResolveIncidentRequestSchema,
  RevealCredentialBundleRequestSchema,
  RevealCredentialRequestSchema,
  ReviewMcpProposalRequestSchema,
  SecurityPolicyDtoSchema,
  type SecurityPolicyDto,
  SessionPolicyDtoSchema,
  type SessionPolicyDto,
  StepUpVerifyRequestSchema,
  TeamSearchRequestSchema,
  TestMcpToolRequestSchema,
  TestUrlPolicyRequestSchema,
  TestWebhookRequestSchema,
  TotpConfirmRequestSchema,
  UpdateBrandingRequestSchema,
  UpdateCredentialMetaRequestSchema,
  UpdateCredentialValueRequestSchema,
  UpdateEntryRequestSchema,
  UpdateMaintenanceWindowRequestSchema,
  UpdateMcpConnectionToolsRequestSchema,
  UpdateMemberRolesRequestSchema,
  UpdateMemberServiceAccessRequestSchema,
  UpdateQuickLinkRequestSchema,
  UpdateRotationTargetRequestSchema,
  UpdateSecurityPolicyRequestSchema,
  UpdateServiceGroupRequestSchema,
  UpdateServiceOrderRequestSchema,
  UpdateServiceRequestSchema,
  UpdateSessionPolicyRequestSchema,
  UpdateTeamPolicyRequestSchema,
  UpdateUrlPolicyRequestSchema,
  UpdateWorkspaceRequestSchema,
  UrlPolicyDtoSchema,
  type UrlPolicyDto,
} from '@service-router/contracts';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ServerConfig } from './config/index.js';
import { constantTimeEqualStrings, generateId, type MasterKeyRing } from './crypto/index.js';
import type { AppDatabase } from './db/database.js';
import { AppHttpError, badRequestError, forbiddenError, unauthorizedError } from './http/errors.js';
import { AuditService } from './modules/audit/audit.service.js';
import { CatalogService } from './modules/catalog/catalog.service.js';
import { fetchAndCacheSiteFavicon, readCachedFavicon } from './modules/catalog/favicon-fetcher.js';
import { HealthService } from './modules/catalog/health.service.js';
import { validateEntryUrl } from './modules/catalog/url-policy.js';
import { IdentityService, type AuthContext } from './modules/identity/identity.service.js';
import { McpService } from './modules/mcp/mcp.service.js';
import { OpsService } from './modules/ops/backup.service.js';
import { VaultService } from './modules/vault/vault.service.js';

export const SESSION_COOKIE_NAME = 'sr_session';

export interface AppServices {
  config: ServerConfig;
  appDb: AppDatabase;
  keyRing: MasterKeyRing;
  audit: AuditService;
  identity: IdentityService;
  catalog: CatalogService;
  health: HealthService;
  vault: VaultService;
  mcp: McpService;
  ops: OpsService;
}

declare module 'fastify' {
  interface FastifyRequest {
    srRequestId: string;
    authCtx: AuthContext | null;
  }
}

function parseBody<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw badRequestError(first?.message ?? '请求参数校验失败', 'VALIDATION_ERROR');
  }
  return parsed.data;
}

function setSessionCookie(reply: FastifyReply, token: string, config: ServerConfig): void {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: Math.floor(config.sessionMaxMs / 1000),
  });
}

function clearSessionCookie(reply: FastifyReply, config: ServerConfig): void {
  reply.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
  });
}

function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.authCtx) throw unauthorizedError('请先登录', 'UNAUTHORIZED');
  return req.authCtx;
}

export async function createApp(options: {
  config: ServerConfig;
  appDb: AppDatabase;
  keyRing: MasterKeyRing;
  enableLogger?: boolean;
}): Promise<{ app: FastifyInstance; services: AppServices }> {
  const { config, appDb, keyRing } = options;

  const httpsOpts = config.tls.enabled
    ? {
        key: fs.readFileSync(config.tls.keyPath),
        cert: fs.readFileSync(config.tls.certPath),
      }
    : undefined;

  const app = Fastify({
    ...(httpsOpts ? { https: httpsOpts } : {}),
    logger: options.enableLogger
      ? {
          level: 'info',
          redact: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-csrf-token"]',
            'res.headers["set-cookie"]',
          ],
          serializers: {
            req(req) {
              // Never log query strings or request bodies (docs/security.md Section 5)
              return {
                method: req.method,
                path: req.url.split('?')[0],
              };
            },
          },
        }
      : false,
    bodyLimit: 256 * 1024,
  });

  await app.register(fastifyCookie);
  await app.register(fastifyHelmet, {
    hsts: config.tls.enabled ? { maxAge: 31536000, includeSubDomains: true } : false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: config.tls.enabled ? [] : null,
      },
    },
    referrerPolicy: { policy: 'no-referrer' },
  });

  const initialConfigDefaults = {
    systemName: config.systemName,
    systemSubtitle: config.systemSubtitle,
    allowedHostPatterns: [...config.allowedHostPatterns],
    legacyHttpHosts: [...config.legacyHttpHosts],
    allowHttpForAllowedHosts: config.allowHttpForAllowedHosts,
    blockSensitiveUrlParams: config.blockSensitiveUrlParams,
    allowProbeExternalHosts: config.allowProbeExternalHosts,
    requireStepUpForReveal: config.requireStepUpForReveal,
    requireTotpForSensitiveActions: config.requireTotpForSensitiveActions,
    sessionIdleMs: config.sessionIdleMs,
    sessionMaxMs: config.sessionMaxMs,
    stepUpWindowMs: config.stepUpWindowMs,
  };

  function hydratePersistedRuntimeConfig(): void {
    const persistedBranding = appDb.getPlatformSetting<BrandingDto>('branding');
    const parsedBranding = persistedBranding ? BrandingDtoSchema.safeParse(persistedBranding) : null;
    if (parsedBranding?.success) {
      config.systemName = parsedBranding.data.systemName;
      config.systemSubtitle = parsedBranding.data.systemSubtitle;
    } else {
      config.systemName = initialConfigDefaults.systemName;
      config.systemSubtitle = initialConfigDefaults.systemSubtitle;
    }

    const persistedUrlPolicy = appDb.getPlatformSetting<UrlPolicyDto>('url_policy');
    const parsedPolicy = persistedUrlPolicy ? UrlPolicyDtoSchema.safeParse(persistedUrlPolicy) : null;
    if (parsedPolicy?.success) {
      config.allowedHostPatterns = parsedPolicy.data.allowedHostPatterns;
      config.legacyHttpHosts = parsedPolicy.data.legacyHttpHosts;
      config.allowHttpForAllowedHosts = parsedPolicy.data.allowHttpForAllowedHosts;
      config.blockSensitiveUrlParams = parsedPolicy.data.blockSensitiveUrlParams;
      // 旧库尚无探测范围字段，继续使用当前部署配置。
      config.allowProbeExternalHosts = persistedUrlPolicy?.allowProbeExternalHosts ?? initialConfigDefaults.allowProbeExternalHosts;
    } else {
      config.allowedHostPatterns = [...initialConfigDefaults.allowedHostPatterns];
      config.legacyHttpHosts = [...initialConfigDefaults.legacyHttpHosts];
      config.allowHttpForAllowedHosts = initialConfigDefaults.allowHttpForAllowedHosts;
      config.blockSensitiveUrlParams = initialConfigDefaults.blockSensitiveUrlParams;
      config.allowProbeExternalHosts = initialConfigDefaults.allowProbeExternalHosts;
    }

    const persistedSecurityPolicy = appDb.getPlatformSetting<SecurityPolicyDto>('security_policy');
    const parsedSec = persistedSecurityPolicy ? SecurityPolicyDtoSchema.safeParse(persistedSecurityPolicy) : null;
    if (parsedSec?.success) {
      config.requireStepUpForReveal = parsedSec.data.requireStepUpForReveal;
      config.requireTotpForSensitiveActions = parsedSec.data.requireTotpForSensitiveActions;
    } else {
      config.requireStepUpForReveal = initialConfigDefaults.requireStepUpForReveal;
      config.requireTotpForSensitiveActions = initialConfigDefaults.requireTotpForSensitiveActions;
    }

    const persistedSessionPolicy = appDb.getPlatformSetting<SessionPolicyDto>('session_policy');
    const parsedSess = persistedSessionPolicy ? SessionPolicyDtoSchema.safeParse(persistedSessionPolicy) : null;
    if (parsedSess?.success) {
      config.sessionIdleMs = parsedSess.data.sessionIdleMinutes * 60 * 1000;
      config.sessionMaxMs = parsedSess.data.sessionMaxHours * 60 * 60 * 1000;
      config.stepUpWindowMs = parsedSess.data.stepUpWindowMinutes * 60 * 1000;
    } else {
      config.sessionIdleMs = initialConfigDefaults.sessionIdleMs;
      config.sessionMaxMs = initialConfigDefaults.sessionMaxMs;
      config.stepUpWindowMs = initialConfigDefaults.stepUpWindowMs;
    }
  }

  hydratePersistedRuntimeConfig();

  const audit = new AuditService(appDb);
  const identity = new IdentityService(appDb, keyRing, config, audit);
  const health = new HealthService(appDb, keyRing, config, identity, audit);
  const catalog = new CatalogService(appDb, config, identity, audit, health);
  app.addHook('onReady', async () => catalog.monitor.start());
  app.addHook('onClose', async () => catalog.monitor.stop());
  const vault = new VaultService(appDb, keyRing, config, identity, audit);
  const mcp = new McpService(appDb, config, identity, catalog, audit);
  const ops = new OpsService(appDb, keyRing, config, audit);
  const services: AppServices = { config, appDb, keyRing, audit, identity, catalog, health, vault, mcp, ops };

  // Request ID, no-store on API/MCP, session auth, Origin & CSRF verification
  app.addHook('onRequest', async (req, reply) => {
    req.srRequestId = generateId('req');
    req.authCtx = null;
    reply.header('X-Request-Id', req.srRequestId);

    if (req.url.startsWith('/api/') || req.url === '/mcp') {
      reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
      reply.header('Pragma', 'no-cache');
    }

    if (req.url.startsWith('/api/')) {
      const token = req.cookies[SESSION_COOKIE_NAME];
      // 首页与顶栏后台轮询检测结果/未读提醒不能使长时间未操作的登录会话持续续期。
      const automaticRead =
        req.method === 'GET' &&
        (req.routeOptions.url === '/api/teams/:teamId/monitor' ||
          (req.routeOptions.url === '/api/teams/:teamId/notifications' && req.url.includes('silent=1')));
      req.authCtx = identity.authenticateSession(token, !automaticRead);

      const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      const isPublicAuth =
        req.url === '/api/auth/login' ||
        req.url === '/api/auth/activate' ||
        req.url === '/api/auth/recover';

      if (isMutation && !isPublicAuth && req.authCtx) {
        // Verify Origin matches Host when Origin header is present
        const origin = req.headers.origin;
        const host = req.headers.host;
        if (origin && host) {
          try {
            const originHost = new URL(origin).host;
            if (originHost !== host) {
              throw forbiddenError('跨站来源请求被拒绝', 'ORIGIN_MISMATCH');
            }
          } catch (e) {
            if (e instanceof AppHttpError) throw e;
            throw forbiddenError('来源校验失败', 'INVALID_ORIGIN');
          }
        }

        // Verify CSRF token matches server session
        const csrfHeader = req.headers['x-csrf-token'];
        const csrfToken = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
        if (!csrfToken || !constantTimeEqualStrings(csrfToken, req.authCtx.session.csrf_token)) {
          throw forbiddenError('CSRF 校验失败，请刷新页面重试', 'CSRF_MISMATCH');
        }
      }
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppHttpError) {
      return reply.status(err.statusCode).send({
        error: err.message,
        code: err.code,
        requestId: req.srRequestId,
        ...(err.details ? { details: err.details } : {}),
      });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const errMsg = err instanceof Error ? err.message : '请求错误';
    return reply.status(statusCode).send({
      error: statusCode >= 500 ? '服务器内部错误' : (errMsg || '请求错误'),
      code: statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
      requestId: req.srRequestId,
    });
  });

  // --- Health Probes (never leak config details) ---
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const meta = appDb.getInstallMeta();
    const writable = appDb.checkWritable();
    if (!meta || !writable || !keyRing.hasKey(meta.masterKeyId)) {
      return reply.status(503).send({ status: 'not_ready' });
    }
    return { status: 'ready', recoveryMode: meta.recoveryMode };
  });

  // --- Auth & Session ---
  app.get('/api/session', async (req) => {
    if (!req.authCtx) {
      return {
        authenticated: false,
        recoveryMode: appDb.isRecoveryMode(),
        teams: [],
      };
    }
    return identity.buildSessionInfo(req.authCtx.user, req.authCtx.session, req.authCtx.teams);
  });

  app.get('/api/auth/password-policy', async () => identity.getPasswordPolicy());

  app.put('/api/admin/password-policy', async (req) => {
    const ctx = requireAuth(req);
    return identity.updatePasswordPolicy(ctx, parseBody(PasswordPolicySchema, req.body), req.srRequestId);
  });

  app.post('/api/auth/activate', async (req) => {
    const body = parseBody(ActivateAccountRequestSchema, req.body);
    return identity.activateAccount(body, req.srRequestId);
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = parseBody(LoginRequestSchema, req.body);
    const { rawToken, sessionInfo } = await identity.login(
      body,
      req.headers['user-agent'] ?? '',
      req.srRequestId,
    );
    setSessionCookie(reply, rawToken, config);
    return sessionInfo;
  });

  app.post('/api/auth/recover', async (req, reply) => {
    const body = parseBody(RecoveryCodeRequestSchema, req.body);
    clearSessionCookie(reply, config);
    return identity.recoverWithRecoveryCode(body, req.srRequestId);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.authCtx) {
      identity.logout(req.authCtx, req.srRequestId);
    }
    clearSessionCookie(reply, config);
    return { ok: true };
  });

  app.post('/api/auth/change-password', async (req, reply) => {
    const ctx = requireAuth(req);
    const body = parseBody(ChangePasswordRequestSchema, req.body);
    const { rawToken, sessionInfo } = await identity.changeOwnPassword(
      ctx,
      body,
      req.headers['user-agent'] ?? '',
      req.srRequestId,
    );
    setSessionCookie(reply, rawToken, config);
    return sessionInfo;
  });

  app.post('/api/session/verify', async (req, reply) => {
    const ctx = requireAuth(req);
    const body = parseBody(StepUpVerifyRequestSchema, req.body);
    const { rawToken, sessionInfo } = await identity.stepUpVerify(
      ctx,
      body,
      req.headers['user-agent'] ?? '',
      req.srRequestId,
    );
    setSessionCookie(reply, rawToken, config);
    return sessionInfo;
  });

  app.post('/api/auth/totp/enroll', async (req) => {
    const ctx = requireAuth(req);
    const body = parseBody(z.object({ password: z.string().min(1).max(256) }), req.body);
    return identity.startTotpEnrollment(ctx, body.password, req.srRequestId);
  });

  app.post('/api/auth/totp/confirm', async (req, reply) => {
    const ctx = requireAuth(req);
    const body = parseBody(TotpConfirmRequestSchema, req.body);
    const { recoveryCodes, rawToken, sessionInfo } = await identity.confirmTotpEnrollment(
      ctx,
      body,
      req.headers['user-agent'] ?? '',
      req.srRequestId,
    );
    setSessionCookie(reply, rawToken, config);
    return { totpEnabled: true as const, recoveryCodes, session: sessionInfo };
  });

  // --- Teams & Members ---
  app.get('/api/teams/:teamId/environments', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { environments: catalog.listEnvironments(ctx, teamId) };
  });

  app.post('/api/teams/:teamId/environments', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateEnvironmentRequestSchema, req.body);
    return catalog.createEnvironment(ctx, teamId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/members', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { members: identity.listTeamMembers(ctx, teamId) };
  });

  app.get('/api/teams/:teamId/candidate-users', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { users: identity.listCandidateUsersForTeam(ctx, teamId) };
  });

  app.post('/api/teams/:teamId/members', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(AddTeamMemberRequestSchema, req.body);
    return identity.addTeamMember(ctx, teamId, body, req.srRequestId);
  });

  app.put('/api/teams/:teamId/members/:membershipId/roles', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, membershipId } = req.params as { teamId: string; membershipId: string };
    const body = parseBody(UpdateMemberRolesRequestSchema, req.body);
    identity.updateMemberRoles(ctx, teamId, membershipId, body.roles, req.srRequestId);
    return { ok: true };
  });

  app.put('/api/teams/:teamId/members/:membershipId/service-access', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, membershipId } = req.params as { teamId: string; membershipId: string };
    const body = parseBody(UpdateMemberServiceAccessRequestSchema, req.body);
    return identity.updateMemberServiceAccess(ctx, teamId, membershipId, body, req.srRequestId);
  });

  app.delete('/api/teams/:teamId/members/:membershipId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, membershipId } = req.params as { teamId: string; membershipId: string };
    identity.removeTeamMember(ctx, teamId, membershipId, req.srRequestId);
    return { ok: true };
  });

  app.patch('/api/teams/:teamId/policy', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(UpdateTeamPolicyRequestSchema, req.body);
    identity.updateTeamPolicy(teamId, body, ctx, req.srRequestId);
    return { ok: true };
  });

  app.get('/api/teams/:teamId/handovers', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { handovers: identity.listHandoverChecklists(ctx, teamId) };
  });

  app.patch('/api/teams/:teamId/handovers/:handoverId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, handoverId } = req.params as { teamId: string; handoverId: string };
    const body = parseBody(
      z.object({
        checkedCredentialIds: z.array(z.string()),
        markCompleted: z.boolean().default(false),
      }),
      req.body,
    );
    return identity.updateHandoverChecklist(
      ctx,
      teamId,
      handoverId,
      body.checkedCredentialIds,
      body.markCompleted,
      req.srRequestId,
    );
  });

  // --- Service Catalog ---
  app.get('/api/teams/:teamId/service-groups', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { groups: catalog.listServiceGroups(ctx, teamId) };
  });

  app.post('/api/teams/:teamId/service-groups', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateServiceGroupRequestSchema, req.body);
    return catalog.createServiceGroup(ctx, teamId, body, req.srRequestId);
  });

  app.put('/api/teams/:teamId/service-groups/order', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(ReorderServiceGroupsRequestSchema, req.body);
    return { groups: catalog.reorderServiceGroups(ctx, teamId, body.groupIds, req.srRequestId) };
  });

  app.patch('/api/teams/:teamId/service-groups/:groupId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, groupId } = req.params as { teamId: string; groupId: string };
    const body = parseBody(UpdateServiceGroupRequestSchema, req.body);
    return catalog.updateServiceGroup(ctx, teamId, groupId, body, req.srRequestId);
  });

  app.delete('/api/teams/:teamId/service-groups/:groupId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, groupId } = req.params as { teamId: string; groupId: string };
    const query = req.query as { targetGroupId?: string };
    const body = parseBody(DeleteServiceGroupRequestSchema, {
      ...(req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {}),
      ...(query.targetGroupId ? { targetGroupId: query.targetGroupId } : {}),
    });
    return catalog.deleteServiceGroup(ctx, teamId, groupId, body.targetGroupId, req.srRequestId);
  });

  app.get('/api/teams/:teamId/services', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const q = req.query as { groupName?: string; envId?: string };
    return {
      services: catalog.listServices(ctx, teamId, q),
      hasCustomOrder: catalog.hasUserCustomServiceOrder(ctx, teamId),
    };
  });

  app.put('/api/teams/:teamId/service-order', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(UpdateServiceOrderRequestSchema, req.body);
    return catalog.saveUserServiceOrder(ctx, teamId, body.serviceIds);
  });

  app.post('/api/teams/:teamId/services', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateServiceRequestSchema, req.body);
    return catalog.createService(ctx, teamId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/services/:serviceId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId } = req.params as { teamId: string; serviceId: string };
    return catalog.getServiceDetail(ctx, teamId, serviceId);
  });

  app.patch('/api/teams/:teamId/services/:serviceId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId } = req.params as { teamId: string; serviceId: string };
    const body = parseBody(UpdateServiceRequestSchema, req.body);
    return catalog.updateService(ctx, teamId, serviceId, body, req.srRequestId);
  });

  app.patch('/api/teams/:teamId/services/:serviceId/environments/:serviceEnvId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId, serviceEnvId } = req.params as {
      teamId: string;
      serviceId: string;
      serviceEnvId: string;
    };
    const body = parseBody(MoveServiceEnvironmentRequestSchema, req.body);
    return catalog.moveServiceEnvironment(
      ctx,
      teamId,
      serviceId,
      serviceEnvId,
      body.targetEnvId,
      req.srRequestId,
    );
  });

  app.delete('/api/teams/:teamId/services/:serviceId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId } = req.params as { teamId: string; serviceId: string };
    catalog.archiveService(ctx, teamId, serviceId, req.srRequestId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/services/:serviceId/entries', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId } = req.params as { teamId: string; serviceId: string };
    const body = parseBody(CreateEntryRequestSchema, req.body);
    return catalog.createEntry(ctx, teamId, serviceId, body, req.srRequestId);
  });

  app.patch('/api/entries/:entryId', async (req) => {
    const ctx = requireAuth(req);
    const { entryId } = req.params as { entryId: string };
    const body = parseBody(UpdateEntryRequestSchema, req.body);
    catalog.updateEntry(ctx, entryId, body, req.srRequestId);
    return { ok: true };
  });

  app.delete('/api/entries/:entryId', async (req) => {
    const ctx = requireAuth(req);
    const { entryId } = req.params as { entryId: string };
    catalog.archiveEntry(ctx, entryId, req.srRequestId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/search', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(TeamSearchRequestSchema, req.body);
    return catalog.searchTeam(ctx, teamId, body);
  });

  app.get('/api/teams/:teamId/command-index', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return catalog.getCommandIndex(ctx, teamId);
  });

  // --- Scenario Workspaces ---
  app.get('/api/teams/:teamId/workspaces', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { workspaces: catalog.listWorkspaces(ctx, teamId) };
  });

  app.post('/api/teams/:teamId/workspaces', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateWorkspaceRequestSchema, req.body);
    return catalog.createWorkspace(ctx, teamId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/workspaces/:workspaceId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, workspaceId } = req.params as { teamId: string; workspaceId: string };
    return catalog.getWorkspace(ctx, teamId, workspaceId);
  });

  app.patch('/api/teams/:teamId/workspaces/:workspaceId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, workspaceId } = req.params as { teamId: string; workspaceId: string };
    const body = parseBody(UpdateWorkspaceRequestSchema, req.body);
    return catalog.updateWorkspace(ctx, teamId, workspaceId, body, req.srRequestId);
  });

  app.delete('/api/teams/:teamId/workspaces/:workspaceId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, workspaceId } = req.params as { teamId: string; workspaceId: string };
    catalog.deleteWorkspace(ctx, teamId, workspaceId, req.srRequestId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/workspaces/:workspaceId/open', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, workspaceId } = req.params as { teamId: string; workspaceId: string };
    return catalog.openWorkspace(ctx, teamId, workspaceId, req.srRequestId);
  });

  app.post('/api/teams/:teamId/workspaces/:workspaceId/open-quick-links', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, workspaceId } = req.params as { teamId: string; workspaceId: string };
    const body = parseBody(OpenWorkspaceQuickLinksRequestSchema, req.body);
    return catalog.openWorkspaceQuickLinks(ctx, teamId, workspaceId, body, req.srRequestId);
  });

  app.post('/api/teams/:teamId/workspaces/:workspaceId/entries/:entryId/open', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, workspaceId, entryId } = req.params as { teamId: string; workspaceId: string; entryId: string };
    return catalog.openWorkspaceEntry(ctx, teamId, workspaceId, entryId, req.srRequestId);
  });

  // --- Parameterized Quick Links ---
  app.get('/api/teams/:teamId/quick-links', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const q = req.query as { serviceId?: string };
    return { quickLinks: catalog.listQuickLinks(ctx, teamId, { serviceId: q.serviceId }) };
  });

  app.post('/api/teams/:teamId/services/:serviceId/quick-links', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId } = req.params as { teamId: string; serviceId: string };
    const body = parseBody(CreateQuickLinkRequestSchema, req.body);
    return catalog.createQuickLink(ctx, teamId, serviceId, body, req.srRequestId);
  });

  app.patch('/api/teams/:teamId/quick-links/:quickLinkId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, quickLinkId } = req.params as { teamId: string; quickLinkId: string };
    const body = parseBody(UpdateQuickLinkRequestSchema, req.body);
    return catalog.updateQuickLink(ctx, teamId, quickLinkId, body, req.srRequestId);
  });

  app.delete('/api/teams/:teamId/quick-links/:quickLinkId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, quickLinkId } = req.params as { teamId: string; quickLinkId: string };
    catalog.deleteQuickLink(ctx, teamId, quickLinkId, req.srRequestId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/quick-links/:quickLinkId/open', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, quickLinkId } = req.params as { teamId: string; quickLinkId: string };
    const body = parseBody(OpenQuickLinkRequestSchema, req.body);
    return catalog.openQuickLink(ctx, teamId, quickLinkId, body, req.srRequestId);
  });

  app.post('/api/teams/:teamId/quick-links/open-batch', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(BatchOpenQuickLinksRequestSchema, req.body);
    return catalog.openQuickLinksBatch(ctx, teamId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/monitor', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return catalog.getMonitorSnapshot(ctx, teamId);
  });

  app.put('/api/teams/:teamId/monitor', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(MonitorPolicySchema, req.body);
    const saved = health.saveMonitorPolicy(ctx, teamId, body, req.srRequestId);
    catalog.monitor.configure(teamId, saved);
    return catalog.getMonitorSnapshot(ctx, teamId);
  });

  app.post('/api/teams/:teamId/monitor/test-webhook', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(TestWebhookRequestSchema, req.body);
    return health.testWebhook(ctx, teamId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/health/overview', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return health.getTeamHealthOverview(ctx, teamId);
  });

  app.get('/api/teams/:teamId/services/:serviceId/health', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, serviceId } = req.params as { teamId: string; serviceId: string };
    const q = req.query as { entryId?: string; window?: string };
    const win = q.window === '7d' || q.window === '30d' ? q.window : '24h';
    return health.getServiceHealthDetail(ctx, teamId, serviceId, q.entryId, win);
  });

  app.get('/api/teams/:teamId/incidents', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const q = req.query as { status?: string; serviceId?: string; limit?: string; offset?: string };
    const status =
      q.status === 'active' || q.status === 'open' || q.status === 'acknowledged' || q.status === 'resolved'
        ? q.status
        : undefined;
    const limit = q.limit ? Math.min(200, Math.max(1, Number(q.limit) || 80)) : 80;
    const offset = q.offset ? Math.max(0, Math.floor(Number(q.offset) || 0)) : 0;
    return {
      incidents: health.listIncidents(ctx, teamId, {
        status,
        serviceId: q.serviceId,
        limit,
        offset,
      }),
      total: health.countIncidents(ctx, teamId, {
        status,
        serviceId: q.serviceId,
      }),
      limit,
      offset,
    };
  });

  app.get('/api/teams/:teamId/incidents/:incidentId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, incidentId } = req.params as { teamId: string; incidentId: string };
    return health.getIncidentDetail(ctx, teamId, incidentId);
  });

  app.post('/api/teams/:teamId/incidents/:incidentId/claim', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, incidentId } = req.params as { teamId: string; incidentId: string };
    const body = parseBody(ClaimIncidentRequestSchema, req.body ?? {});
    return health.claimIncident(ctx, teamId, incidentId, body, req.srRequestId);
  });

  app.post('/api/teams/:teamId/incidents/:incidentId/notes', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, incidentId } = req.params as { teamId: string; incidentId: string };
    const body = parseBody(AddIncidentNoteRequestSchema, req.body);
    return health.addIncidentNote(ctx, teamId, incidentId, body, req.srRequestId);
  });

  app.post('/api/teams/:teamId/incidents/:incidentId/resolve', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, incidentId } = req.params as { teamId: string; incidentId: string };
    const body = parseBody(ResolveIncidentRequestSchema, req.body ?? {});
    return health.resolveIncident(ctx, teamId, incidentId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/maintenances', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { maintenances: health.listMaintenanceWindows(ctx, teamId) };
  });

  app.post('/api/teams/:teamId/maintenances', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateMaintenanceWindowRequestSchema, req.body);
    return health.createMaintenanceWindow(ctx, teamId, body, req.srRequestId);
  });

  app.patch('/api/teams/:teamId/maintenances/:windowId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, windowId } = req.params as { teamId: string; windowId: string };
    const body = parseBody(UpdateMaintenanceWindowRequestSchema, req.body);
    return health.updateMaintenanceWindow(ctx, teamId, windowId, body, req.srRequestId);
  });

  app.delete('/api/teams/:teamId/maintenances/:windowId', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, windowId } = req.params as { teamId: string; windowId: string };
    health.deleteMaintenanceWindow(ctx, teamId, windowId, req.srRequestId);
    return { ok: true };
  });

  app.get('/api/teams/:teamId/notifications', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const q = req.query as { unreadOnly?: string; limit?: string };
    return health.listNotifications(ctx, teamId, {
      unreadOnly: q.unreadOnly === '1' || q.unreadOnly === 'true',
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });

  app.post('/api/teams/:teamId/notifications/:notificationId/read', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, notificationId } = req.params as { teamId: string; notificationId: string };
    health.markNotificationRead(ctx, teamId, notificationId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/notifications/read-all', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    health.markAllNotificationsRead(ctx, teamId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/entries/:entryId/status', async (req) => {
    const ctx = requireAuth(req);
    const { teamId, entryId } = req.params as { teamId: string; entryId: string };
    return catalog.checkEntryStatus(ctx, teamId, entryId);
  });

  app.post('/api/entries/:entryId/open', async (req) => {
    const ctx = requireAuth(req);
    const { entryId } = req.params as { entryId: string };
    return catalog.openEntry(ctx, entryId, req.srRequestId);
  });

  app.post('/api/entries/:entryId/favorite', async (req) => {
    const ctx = requireAuth(req);
    const { entryId } = req.params as { entryId: string };
    return catalog.toggleFavorite(ctx, entryId);
  });

  app.get('/api/teams/:teamId/favorites', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { entries: catalog.listFavorites(ctx, teamId) };
  });

  app.get('/api/teams/:teamId/recent', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { entries: catalog.listRecent(ctx, teamId) };
  });

  // --- Vault ---
  app.get('/api/teams/:teamId/credentials', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const q = req.query as { envId?: string; kind?: string; serviceEnvId?: string; expiringDays?: string };
    return {
      credentials: vault.listVisibleCredentials(ctx, teamId, {
        envId: q.envId,
        kind: q.kind,
        serviceEnvId: q.serviceEnvId,
        expiringDays: q.expiringDays ? Number(q.expiringDays) : undefined,
      }),
    };
  });

  app.post('/api/teams/:teamId/credentials', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateCredentialRequestSchema, req.body);
    return vault.createCredential(ctx, teamId, body, req.srRequestId);
  });

  app.get('/api/credentials/:id', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    return vault.getCredentialSummary(ctx, id);
  });

  app.patch('/api/credentials/:id', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(UpdateCredentialMetaRequestSchema, req.body);
    return vault.updateCredentialMeta(ctx, id, body, req.srRequestId);
  });

  app.delete('/api/credentials/:id', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    return vault.deleteCredential(ctx, id, req.srRequestId);
  });

  app.post('/api/credentials/:id/reveal', async (req, reply) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(RevealCredentialRequestSchema, req.body);
    reply.header('Cache-Control', 'no-store');
    return vault.revealCredentialField(ctx, id, body, req.srRequestId);
  });

  app.post('/api/credentials/:id/reveal-bundle', async (req, reply) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(RevealCredentialBundleRequestSchema, req.body);
    reply.header('Cache-Control', 'no-store');
    return vault.revealCredentialBundle(ctx, id, body, req.srRequestId);
  });

  app.put('/api/credentials/:id/value', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(UpdateCredentialValueRequestSchema, req.body);
    return vault.updateCredentialValue(ctx, id, body, req.srRequestId);
  });

  app.post('/api/credentials/:id/bindings', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(CredentialBindingInputSchema, req.body);
    return vault.addBinding(ctx, id, body, req.srRequestId);
  });

  app.post('/api/credentials/:id/bindings/batch', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(BatchCredentialBindingsInputSchema, req.body);
    return vault.addBindingsBatch(ctx, id, body, req.srRequestId);
  });

  app.delete('/api/credentials/:id/bindings/:bindingId', async (req) => {
    const ctx = requireAuth(req);
    const { id, bindingId } = req.params as { id: string; bindingId: string };
    return vault.removeBinding(ctx, id, bindingId, req.srRequestId);
  });

  app.get('/api/teams/:teamId/grants', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const q = req.query as { membershipId?: string };
    return { grants: vault.listGrants(ctx, teamId, q.membershipId) };
  });

  app.post('/api/credentials/:id/grants', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(CreateGrantRequestSchema, req.body);
    return vault.createGrant(ctx, id, body, req.srRequestId);
  });

  app.post('/api/teams/:teamId/grants/batch', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(BatchCreateGrantsRequestSchema, req.body);
    return vault.batchGrantCredentials(ctx, teamId, body, req.srRequestId);
  });

  app.post('/api/teams/:teamId/favicons/fetch', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    identity.requireTeamRole(ctx, teamId, ['directory_maintainer', 'grant_manager']);
    const body = parseBody(FetchFaviconRequestSchema, req.body);
    return fetchAndCacheSiteFavicon(body.url, config);
  });

  app.get('/api/favicons/:fileName', async (req, reply) => {
    requireAuth(req);
    const { fileName } = req.params as { fileName: string };
    const cached = readCachedFavicon(fileName, config);
    if (!cached) {
      return reply.status(404).send({ error: '图标不存在', code: 'NOT_FOUND' });
    }
    reply.removeHeader('Pragma');
    reply.header('Cache-Control', 'private, max-age=604800, immutable');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (cached.isSvg) {
      reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    return reply.type(cached.mime).send(cached.bytes);
  });

  app.delete('/api/grants/:grantId', async (req) => {
    const ctx = requireAuth(req);
    const { grantId } = req.params as { grantId: string };
    vault.revokeGrant(ctx, grantId, req.srRequestId);
    return { ok: true };
  });

  app.get('/api/credentials/:id/rotations', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    return { rotations: vault.listRotations(ctx, id) };
  });

  app.post('/api/credentials/:id/rotations', async (req) => {
    const ctx = requireAuth(req);
    const { id } = req.params as { id: string };
    const body = parseBody(CreateRotationRequestSchema, req.body ?? {});
    return vault.createRotation(ctx, id, body, req.srRequestId);
  });

  app.patch('/api/rotations/:rotationId/targets/:targetId', async (req) => {
    const ctx = requireAuth(req);
    const { rotationId, targetId } = req.params as { rotationId: string; targetId: string };
    const body = parseBody(UpdateRotationTargetRequestSchema, req.body);
    return vault.updateRotationTarget(ctx, rotationId, targetId, body, req.srRequestId);
  });

  app.post('/api/rotations/:rotationId/sync-bindings', async (req) => {
    const ctx = requireAuth(req);
    const { rotationId } = req.params as { rotationId: string };
    return vault.syncRotationBindings(ctx, rotationId, req.srRequestId);
  });

  app.post('/api/rotations/:rotationId/complete', async (req) => {
    const ctx = requireAuth(req);
    const { rotationId } = req.params as { rotationId: string };
    parseBody(CompleteRotationRequestSchema, req.body);
    return vault.completeRotation(ctx, rotationId, req.srRequestId);
  });

  // --- MCP Management + Streamable HTTP ---
  app.get('/api/teams/:teamId/mcp/connections', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { connections: mcp.listConnections(ctx, teamId) };
  });

  app.post('/api/teams/:teamId/mcp/connections', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(CreateMcpConnectionRequestSchema, req.body);
    return mcp.createConnection(ctx, teamId, body, req.srRequestId);
  });

  app.patch('/api/mcp/connections/:connectionId/tools', async (req) => {
    const ctx = requireAuth(req);
    const { connectionId } = req.params as { connectionId: string };
    const body = parseBody(UpdateMcpConnectionToolsRequestSchema, req.body);
    return mcp.updateConnectionTools(ctx, connectionId, body.allowedTools, req.srRequestId);
  });

  app.delete('/api/mcp/connections/:connectionId', async (req) => {
    const ctx = requireAuth(req);
    const { connectionId } = req.params as { connectionId: string };
    mcp.revokeConnection(ctx, connectionId, req.srRequestId);
    return { ok: true };
  });

  app.post('/api/teams/:teamId/mcp/test', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const body = parseBody(
      TestMcpToolRequestSchema.extend({
        allowedTools: z
          .array(McpToolNameSchema)
          .default([
            'search_services',
            'get_service',
            'check_service_status',
            'list_service_groups',
            'get_proposal_status',
          ]),
      }),
      req.body,
    );
    return mcp.testToolFromWeb(
      ctx,
      teamId,
      body.tool,
      body.args,
      body.allowedTools,
      req.srRequestId,
    );
  });

  app.get('/api/teams/:teamId/mcp/proposals', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { proposals: mcp.listProposals(ctx, teamId) };
  });

  app.post('/api/mcp/proposals/:proposalId/review', async (req) => {
    const ctx = requireAuth(req);
    const { proposalId } = req.params as { proposalId: string };
    const body = parseBody(ReviewMcpProposalRequestSchema, req.body);
    return mcp.reviewProposal(ctx, proposalId, body, req.srRequestId);
  });

  app.get('/api/teams/:teamId/mcp/logs', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    return { logs: mcp.listMcpLogs(ctx, teamId) };
  });

  app.post('/mcp', async (req, reply) => {
    const caller = mcp.authenticateBearerToken(req.headers.authorization);
    reply.hijack();
    await mcp.handleStreamableHttpRequest(caller, req.raw, reply.raw, req.body, req.srRequestId);
  });

  // --- Audit ---
  app.get('/api/teams/:teamId/audit', async (req) => {
    const ctx = requireAuth(req);
    const { teamId } = req.params as { teamId: string };
    const team = identity.getTeamMembership(ctx, teamId);
    const query = parseBody(AuditQuerySchema, req.query ?? {});
    const canViewAll = team.roles.includes('auditor') || team.roles.includes('grant_manager');
    const actorFilter = canViewAll ? undefined : ctx.user.id;
    return {
      events: audit.queryTeamEvents(teamId, query, actorFilter),
      total: audit.countTeamEvents(teamId, query, actorFilter),
      actions: audit.listTeamActionNames(teamId, actorFilter),
      limit: query.limit,
      offset: query.offset,
      scope: canViewAll ? 'team' : 'self',
    };
  });

  app.get('/api/admin/audit', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看系统级审计');
    const query = parseBody(AuditQuerySchema, req.query ?? {});
    return {
      events: audit.querySystemEvents(query),
      total: audit.countSystemEvents(query),
      actions: audit.listSystemActionNames(),
      limit: query.limit,
      offset: query.offset,
    };
  });

  // --- Platform Admin & Ops ---
  app.get('/api/admin/status', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看系统状态');
    return ops.getSystemStatus();
  });

  app.get('/api/admin/users', async (req) => {
    const ctx = requireAuth(req);
    return { users: identity.listPlatformUsers(ctx) };
  });

  app.post('/api/admin/users', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可创建账号');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(CreatePlatformUserRequestSchema, req.body);
    return identity.createPlatformUser(
      body,
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
  });

  app.post('/api/admin/users/:userId/freeze', async (req) => {
    const ctx = requireAuth(req);
    const { userId } = req.params as { userId: string };
    identity.freezePlatformUser(userId, ctx, req.srRequestId);
    return { ok: true };
  });

  app.post('/api/admin/users/:userId/reset', async (req) => {
    const ctx = requireAuth(req);
    const { userId } = req.params as { userId: string };
    return identity.resetPlatformUser(userId, ctx, req.srRequestId);
  });

  app.post('/api/admin/users/:userId/password', async (req) => {
    const ctx = requireAuth(req);
    const { userId } = req.params as { userId: string };
    const { newPassword } = parseBody(AdminSetPasswordRequestSchema, req.body);
    await identity.setPlatformUserPassword(userId, newPassword, ctx, req.srRequestId);
    return { ok: true };
  });

  app.delete('/api/admin/users/:userId', async (req) => {
    const ctx = requireAuth(req);
    const { userId } = req.params as { userId: string };
    const { username } = parseBody(RemovePlatformUserRequestSchema, req.body);
    identity.removePlatformUser(userId, username, ctx, req.srRequestId);
    return { ok: true };
  });

  app.get('/api/admin/teams', async (req) => {
    const ctx = requireAuth(req);
    return { teams: identity.listAllTeamsForAdmin(ctx) };
  });

  app.post('/api/admin/teams', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可初始化团队');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(CreateTeamRequestSchema, req.body);
    return identity.createTeam(
      body,
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
  });

  app.get('/api/branding', async () => {
    return {
      systemName: config.systemName,
      systemSubtitle: config.systemSubtitle,
    };
  });

  app.put('/api/admin/branding', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可修改系统名称与品牌设置');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(UpdateBrandingRequestSchema, req.body);
    const normalized: BrandingDto = {
      systemName: body.systemName.trim(),
      systemSubtitle: body.systemSubtitle.trim(),
    };

    appDb.transaction(() => {
      appDb.setPlatformSetting('branding', normalized, ctx.user.id);
      audit.record({
        requestId: req.srRequestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新系统名称',
        objectType: 'system',
        objectLabel: normalized.systemName,
        result: 'success',
      });
    });

    config.systemName = normalized.systemName;
    config.systemSubtitle = normalized.systemSubtitle;
    return normalized;
  });

  app.get('/api/admin/security-policy', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看凭据验证策略');
    return {
      requireStepUpForReveal: config.requireStepUpForReveal,
      requireTotpForSensitiveActions: config.requireTotpForSensitiveActions,
    };
  });

  app.put('/api/admin/security-policy', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可修改凭据验证策略');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(UpdateSecurityPolicyRequestSchema, req.body);
    const normalized: SecurityPolicyDto = {
      requireStepUpForReveal: body.requireStepUpForReveal,
      requireTotpForSensitiveActions: body.requireTotpForSensitiveActions,
    };

    appDb.transaction(() => {
      appDb.setPlatformSetting('security_policy', normalized, ctx.user.id);
      audit.record({
        requestId: req.srRequestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新凭据验证策略',
        objectType: 'system',
        objectLabel: `取用二次验证=${normalized.requireStepUpForReveal ? '开' : '关'} · 动态口令强制=${normalized.requireTotpForSensitiveActions ? '开' : '关'}`,
        result: 'success',
      });
    });

    config.requireStepUpForReveal = normalized.requireStepUpForReveal;
    config.requireTotpForSensitiveActions = normalized.requireTotpForSensitiveActions;
    return normalized;
  });

  app.get('/api/admin/session-policy', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看登录会话时长策略');
    return {
      sessionIdleMinutes: Math.round(config.sessionIdleMs / 60_000),
      sessionMaxHours: Math.max(1, Math.round(config.sessionMaxMs / 3_600_000)),
      stepUpWindowMinutes: Math.max(1, Math.round(config.stepUpWindowMs / 60_000)),
    };
  });

  app.put('/api/admin/session-policy', async (req, reply) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可修改登录会话时长策略');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(UpdateSessionPolicyRequestSchema, req.body);
    const normalized: SessionPolicyDto = {
      sessionIdleMinutes: body.sessionIdleMinutes,
      sessionMaxHours: body.sessionMaxHours,
      stepUpWindowMinutes: body.stepUpWindowMinutes,
    };

    const nextIdleMs = normalized.sessionIdleMinutes * 60_000;
    const nextMaxMs = normalized.sessionMaxHours * 3_600_000;
    const nextStepUpMs = normalized.stepUpWindowMinutes * 60_000;

    appDb.transaction(() => {
      appDb.setPlatformSetting('session_policy', normalized, ctx.user.id);
      identity.applySessionPolicyToActiveSessions(nextMaxMs);
      audit.record({
        requestId: req.srRequestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新登录会话时长策略',
        objectType: 'system',
        objectLabel: `空闲超时=${normalized.sessionIdleMinutes === 0 ? '不限制' : `${normalized.sessionIdleMinutes}分钟`} · 最长有效=${normalized.sessionMaxHours}小时 · 二次验证=${normalized.stepUpWindowMinutes}分钟`,
        result: 'success',
      });
    });

    config.sessionIdleMs = nextIdleMs;
    config.sessionMaxMs = nextMaxMs;
    config.stepUpWindowMs = nextStepUpMs;
    const rawToken = req.cookies[SESSION_COOKIE_NAME];
    if (rawToken) {
      setSessionCookie(reply, rawToken, config);
    }
    return normalized;
  });

  app.get('/api/admin/url-policy', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看入口地址策略');
    return {
      allowedHostPatterns: config.allowedHostPatterns,
      legacyHttpHosts: config.legacyHttpHosts,
      allowHttpForAllowedHosts: config.allowHttpForAllowedHosts,
      blockSensitiveUrlParams: config.blockSensitiveUrlParams,
      allowProbeExternalHosts: config.allowProbeExternalHosts,
    };
  });

  app.put('/api/admin/url-policy', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可修改入口地址策略');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(UpdateUrlPolicyRequestSchema, req.body);
    const normalized: UrlPolicyDto = {
      allowedHostPatterns: Array.from(new Set(body.allowedHostPatterns.map((s) => s.trim()).filter(Boolean))),
      legacyHttpHosts: Array.from(new Set(body.legacyHttpHosts.map((s) => s.trim()).filter(Boolean))),
      allowHttpForAllowedHosts: body.allowHttpForAllowedHosts,
      blockSensitiveUrlParams: body.blockSensitiveUrlParams,
      allowProbeExternalHosts: body.allowProbeExternalHosts ?? config.allowProbeExternalHosts,
    };

    appDb.transaction(() => {
      appDb.setPlatformSetting('url_policy', normalized, ctx.user.id);
      audit.record({
        requestId: req.srRequestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '更新入口地址策略',
        objectType: 'system',
        objectLabel: `允许主机 ${normalized.allowedHostPatterns.length} 条 · HTTP 白名单 ${normalized.legacyHttpHosts.length} 条 · 全白名单允许 HTTP=${normalized.allowHttpForAllowedHosts ? '开' : '关'} · 敏感参数拦截=${normalized.blockSensitiveUrlParams ? '开' : '关'} · 公网及本机测活=${normalized.allowProbeExternalHosts ? '开' : '关'}`,
        result: 'success',
      });
    });

    // Apply immediately in-memory without restarting and drop stale blocked probe cache
    config.allowedHostPatterns = normalized.allowedHostPatterns;
    config.legacyHttpHosts = normalized.legacyHttpHosts;
    config.allowHttpForAllowedHosts = normalized.allowHttpForAllowedHosts;
    config.blockSensitiveUrlParams = normalized.blockSensitiveUrlParams;
    config.allowProbeExternalHosts = normalized.allowProbeExternalHosts;
    health.invalidateTeamCache();
    catalog.monitor.reload();
    return normalized;
  });

  app.post('/api/admin/url-policy/test', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可测试入口策略');
    const body = parseBody(TestUrlPolicyRequestSchema, req.body);
    const effectiveConfig: ServerConfig = body.draftPolicy
      ? {
          ...config,
          allowedHostPatterns: body.draftPolicy.allowedHostPatterns,
          legacyHttpHosts: body.draftPolicy.legacyHttpHosts,
          allowHttpForAllowedHosts: body.draftPolicy.allowHttpForAllowedHosts,
          blockSensitiveUrlParams: body.draftPolicy.blockSensitiveUrlParams,
        }
      : config;
    try {
      const res = validateEntryUrl(body.url, effectiveConfig);
      return {
        allowed: true,
        host: res.host,
        protocol: res.protocol,
        isLegacyHttp: res.isLegacyHttp,
      };
    } catch (err) {
      return {
        allowed: false,
        error: err instanceof Error ? err.message : '地址不符合策略',
      };
    }
  });

  app.get('/api/admin/backups', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可查看备份状态');
    return { backups: ops.listBackups() };
  });

  app.post('/api/admin/backups', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可执行备份');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(
      z.object({ recipientPublicKey: z.string().trim().optional() }),
      req.body ?? {},
    );
    let recipient = body.recipientPublicKey;
    if (!recipient && fs.existsSync(config.backupRecipientPath)) {
      recipient = fs.readFileSync(config.backupRecipientPath, 'utf8').trim();
    }
    if (!recipient) {
      throw badRequestError('未配置备份接收公钥（backup-recipient.pub），请在配置目录提供 age 公钥', 'MISSING_BACKUP_RECIPIENT');
    }
    const { manifest } = await ops.createEncryptedBackup(
      recipient,
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
    return { manifest };
  });

  app.post('/api/admin/backups/:backupId/transferred', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可确认转存');
    const { backupId } = req.params as { backupId: string };
    ops.markBackupTransferred(
      backupId,
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
    return { ok: true };
  });

  app.get('/api/admin/backups/:backupId/download', async (req, reply) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可下载加密备份');
    const { backupId } = req.params as { backupId: string };
    const query = req.query as { type?: string };
    const kind = query.type === 'manifest' ? 'manifest' : 'backup';
    const file = ops.getBackupDownloadFile(
      backupId,
      kind,
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
    reply.header('Content-Type', file.contentType);
    reply.header('Content-Disposition', `attachment; filename="${file.fileName}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.send(file.content);
  });

  app.post('/api/admin/backups/generate-key', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可生成备份密钥');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(GenerateBackupKeyRequestSchema, req.body ?? {});
    return ops.generateAndStoreBackupKeyPair(
      body.savePublicKey ?? true,
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
  });

  app.post('/api/admin/migration/export', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可导出系统迁移备份');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(ExportMigrationBackupRequestSchema, req.body);
    return ops.exportMigrationBundle(
      body.passphrase,
      {
        includeAudit: body.includeAudit ?? true,
        includeFavicons: body.includeFavicons ?? true,
        probeHistoryMode: body.probeHistoryMode ?? '24h',
      },
      { userId: ctx.user.id, displayName: ctx.user.display_name },
      req.srRequestId,
    );
  });

  app.post('/api/admin/migration/preview', { bodyLimit: 32 * 1024 * 1024 }, async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可解析迁移备份');
    const body = parseBody(PreviewMigrationBackupRequestSchema, req.body);
    return ops.previewMigrationBundle(body.bundleText, body.passphrase);
  });

  app.post('/api/admin/migration/import', { bodyLimit: 32 * 1024 * 1024 }, async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可导入系统迁移备份');
    identity.ensureRecentStepUp(ctx);
    const body = parseBody(ImportMigrationBackupRequestSchema, req.body);
    const result = ops.importMigrationBundle(
      body.bundleText,
      body.passphrase,
      body.mode,
      {
        userId: ctx.user.id,
        username: ctx.user.username,
        displayName: ctx.user.display_name,
        sessionId: ctx.session.id,
      },
      req.srRequestId,
    );
    if (result.settingsRestored) {
      hydratePersistedRuntimeConfig();
    }
    health.invalidateTeamCache();
    catalog.monitor.reload();
    return result;
  });

  app.post('/api/admin/recovery/exit', async (req) => {
    const ctx = requireAuth(req);
    if (ctx.user.is_platform_admin !== 1) throw forbiddenError('仅平台管理员可退出恢复模式');
    identity.ensureRecentStepUp(ctx);
    appDb.transaction(() => {
      appDb.setRecoveryMode(false);
      audit.record({
        requestId: req.srRequestId,
        actorUserId: ctx.user.id,
        actorDisplayName: ctx.user.display_name,
        action: '退出恢复模式',
        objectType: 'system',
        objectLabel: '恢复核验完成，重新开放服务',
        result: 'success',
      });
    });
    return { recoveryMode: false };
  });

  // --- Serve built Vue 3 frontend offline ---
  if (fs.existsSync(config.webDistDir)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split('?')[0] ?? req.url;
      const isPageMethod = req.method === 'GET' || req.method === 'HEAD';
      const accept = String(req.headers.accept ?? '');
      const isMcpProtocolProbe =
        pathname === '/mcp' &&
        (!isPageMethod || Boolean(req.headers.authorization) || !accept.includes('text/html'));

      if (isMcpProtocolProbe) {
        reply.header('Allow', 'POST');
        return reply.status(405).send({
          error: 'MCP Streamable HTTP 仅支持 POST 请求',
          code: 'METHOD_NOT_ALLOWED',
          requestId: req.srRequestId,
        });
      }

      if (!isPageMethod || pathname.startsWith('/api/') || pathname.startsWith('/assets/')) {
        return reply.status(404).send({
          error: '接口不存在',
          code: 'NOT_FOUND',
          requestId: req.srRequestId,
        });
      }

      const indexHtml = path.join(config.webDistDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        return reply.type('text/html; charset=utf-8').send(fs.readFileSync(indexHtml));
      }
      return reply.status(404).send({ error: 'Not Found' });
    });
  }

  return { app, services };
}
