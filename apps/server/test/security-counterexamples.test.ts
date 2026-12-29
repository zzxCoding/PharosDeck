import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { createApp, SESSION_COOKIE_NAME, type AppServices } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  generateCurrentTotp,
  generateId,
  generateMasterKeyMaterial,
  MasterKeyRing,
} from '../src/crypto/index.js';
import { AppDatabase } from '../src/db/database.js';

interface TestAgent {
  cookie: string;
  csrf: string;
  userId: string;
  username: string;
  password: string;
  totpSecret?: string;
}

async function setupEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-sec-test-'));
  const mk = generateMasterKeyMaterial('mk_sec_1');
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
  const config = loadConfig({
    dataDir: path.join(tmpDir, 'data'),
    backupDir: path.join(tmpDir, 'backup'),
    secretsDir: path.join(tmpDir, 'secrets'),
    dbPath: path.join(tmpDir, 'data', 'service-router.db'),
    webDistDir: path.join(tmpDir, 'no-web'),
    cookieSecure: false,
    fastKdfForTests: true,
    allowedHostPatterns: ['*.intra.example', '*.example'],
    legacyHttpHosts: ['legacy.intra.example'],
  });

  const { appDb } = AppDatabase.initializeNew(config.dbPath, keyRing);
  const { app, services } = await createApp({ config, appDb, keyRing });

  const createAndLoginUser = async (
    username: string,
    displayName: string,
    isAdmin = false,
    enableTotp = true,
  ): Promise<TestAgent> => {
    const created = services.identity.createPlatformUser(
      { username, displayName, isPlatformAdmin: isAdmin },
      { userId: null, displayName: 'test-bootstrap' },
      generateId('req'),
    );
    const password = `StrongPass#${username}#2026`;
    const actRes = await app.inject({
      method: 'POST',
      url: '/api/auth/activate',
      payload: { username, activationCode: created.activationCode, password },
    });
    assert.equal(actRes.statusCode, 200);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password },
    });
    assert.equal(loginRes.statusCode, 200);
    const body = loginRes.json();
    const rawCookie = loginRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!;
    const agent: TestAgent = {
      cookie: `${SESSION_COOKIE_NAME}=${rawCookie.value}`,
      csrf: body.csrfToken,
      userId: created.user.id,
      username,
      password,
    };

    if (enableTotp) {
      const enrollRes = await app.inject({
        method: 'POST',
        url: '/api/auth/totp/enroll',
        headers: { cookie: agent.cookie, 'x-csrf-token': agent.csrf },
        payload: { password },
      });
      assert.equal(enrollRes.statusCode, 200);
      const { secretBase32 } = enrollRes.json();
      agent.totpSecret = secretBase32;

      const confirmRes = await app.inject({
        method: 'POST',
        url: '/api/auth/totp/confirm',
        headers: { cookie: agent.cookie, 'x-csrf-token': agent.csrf },
        payload: { password, totpCode: generateCurrentTotp(secretBase32) },
      });
      assert.equal(confirmRes.statusCode, 200);
      const confirmBody = confirmRes.json();
      const newCookie = confirmRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!;
      agent.cookie = `${SESSION_COOKIE_NAME}=${newCookie.value}`;
      agent.csrf = confirmBody.session.csrfToken;
    }

    return agent;
  };

  const cleanup = async () => {
    await app.close();
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { app, services, appDb, keyRing, config, tmpDir, createAndLoginUser, cleanup };
}

function authedHeaders(agent: TestAgent) {
  return {
    cookie: agent.cookie,
    'x-csrf-token': agent.csrf,
  };
}

test('Security counter-examples: cross-team isolation, RBAC, anti-self-grant, concurrency, revocation, MCP, fail-closed audit', async () => {
  const { app, services, appDb, keyRing, config, createAndLoginUser, cleanup } = await setupEnv();
  try {
    const admin = await createAndLoginUser('sysadmin', '系统管理员', true, true);
    const mgrA1 = await createAndLoginUser('mgr_a1', '林知远', false, true);
    const mgrA2 = await createAndLoginUser('mgr_a2', '苏珊', false, true);
    const dirMaint = await createAndLoginUser('dir_a', '周航', false, true);
    const memberA = await createAndLoginUser('mem_a', '陈雨桐', false, true);
    const noTotpMember = await createAndLoginUser('mem_nototp', '陆远', false, false);
    const mgrB = await createAndLoginUser('mgr_b', '王伟', false, true);

    // Admin creates Team A (mgrA1) and Team B (mgrB)
    const teamARes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: authedHeaders(admin),
      payload: { name: '交易研发组', slug: 'team-a', initialManagerUserId: mgrA1.userId },
    });
    assert.equal(teamARes.statusCode, 200);
    const teamA = teamARes.json();

    const teamBRes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: authedHeaders(admin),
      payload: { name: '基础架构组', slug: 'team-b', initialManagerUserId: mgrB.userId },
    });
    assert.equal(teamBRes.statusCode, 200);
    const teamB = teamBRes.json();

    // CSRF & Origin protection check: mutation without CSRF token rejected
    const noCsrf = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: { cookie: mgrA1.cookie },
      payload: { userId: mgrA2.userId, roles: ['member', 'grant_manager'] },
    });
    assert.equal(noCsrf.statusCode, 403);

    const badOrigin = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: { ...authedHeaders(mgrA1), host: 'router.intra.example', origin: 'https://evil.example' },
      payload: { userId: mgrA2.userId, roles: ['member', 'grant_manager'] },
    });
    assert.equal(badOrigin.statusCode, 403);

    // Add members to Team A
    const addMgr2 = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA1),
      payload: { userId: mgrA2.userId, roles: ['member', 'grant_manager'] },
    });
    assert.equal(addMgr2.statusCode, 200);

    const addDir = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA1),
      payload: { userId: dirMaint.userId, roles: ['member', 'directory_maintainer'] },
    });
    assert.equal(addDir.statusCode, 200);
    const dirMembershipId = addDir.json().membershipId;

    const addMem = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA1),
      payload: { userId: memberA.userId, roles: ['member'] },
    });
    assert.equal(addMem.statusCode, 200);
    const memMembershipId = addMem.json().membershipId;

    const addNoTotp = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA1),
      payload: { userId: noTotpMember.userId, roles: ['member'] },
    });
    assert.equal(addNoTotp.statusCode, 200);
    const noTotpMembershipId = addNoTotp.json().membershipId;

    const prodEnvA = teamA.environments.find((e: { name: string }) => e.name === '生产').id;
    const testEnvA = teamA.environments.find((e: { name: string }) => e.name === '测试').id;

    // Directory maintainer creates service in Team A with prod & test envs
    const svcRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(dirMaint),
      payload: {
        name: '订单中心',
        description: '核心交易订单',
        groupName: '业务系统',
        envId: prodEnvA,
        entryLabel: '管理后台',
        entryUrl: 'https://orders.intra.example',
      },
    });
    assert.equal(svcRes.statusCode, 200);
    const svcDetail = svcRes.json();
    const ordersProdSeId = svcDetail.environments[0].serviceEnvId;

    // 只按团队内登记的入口检测。请求体无法替换目标，且检测不产生个人访问记录。
    const checkPath = `/api/teams/${teamA.teamId}/entries/${svcDetail.environments[0].entries[0].id}/status`;
    const check = await app.inject({
      method: 'POST', url: checkPath, headers: authedHeaders(noTotpMember),
      payload: { url: 'https://127.0.0.1' },
    });
    assert.equal(check.statusCode, 200);
    assert.equal(check.json().state, 'example');
    assert.equal(check.json().httpStatus, null);
    assert.equal((await app.inject({
      method: 'GET', url: `/api/teams/${teamA.teamId}/recent`, headers: authedHeaders(noTotpMember),
    })).json().entries.length, 0);
    assert.equal((await app.inject({
      method: 'POST', url: checkPath, headers: authedHeaders(mgrB),
    })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'POST', url: checkPath.replace(teamA.teamId, teamB.teamId), headers: authedHeaders(mgrB),
    })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'POST', url: checkPath, headers: { cookie: noTotpMember.cookie },
    })).statusCode, 403);

    const addTestEntry = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/services/${svcDetail.id}/entries`,
      headers: authedHeaders(dirMaint),
      payload: { envId: testEnvA, label: '测试后台', url: 'https://test.orders.intra.example' },
    });
    assert.equal(addTestEntry.statusCode, 200);
    const ordersTestSeId = addTestEntry
      .json()
      .environments.find((e: { envId: string }) => e.envId === testEnvA).serviceEnvId;

    // 监测的配置权限、会话空闲时限及团队边界均独立于浏览器实现。
    const monitorUrl = `/api/teams/${teamA.teamId}/monitor`;
    const updateMonitor = (user: TestAgent, intervalMinutes: number, enabled = true) => app.inject({
      method: 'PUT', url: monitorUrl, headers: authedHeaders(user), payload: { enabled, intervalMinutes },
    });
    assert.equal((await updateMonitor(memberA, 5)).statusCode, 403);
    assert.equal((await updateMonitor(mgrB, 5)).statusCode, 404);
    for (const invalid of [0, 1.5, 1441]) {
      assert.equal((await updateMonitor(dirMaint, invalid)).statusCode, 400);
    }
    assert.equal((await updateMonitor(dirMaint, 5)).statusCode, 200);
    const seen = Date.now() - 30_000;
    appDb.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE user_id = ?').run(seen, memberA.userId);
    const snapshot = await app.inject({ method: 'GET', url: monitorUrl, headers: authedHeaders(memberA) });
    assert.deepEqual(snapshot.json().policy, {
      enabled: true,
      intervalMinutes: 5,
      failureThreshold: 3,
      recoveryThreshold: 2,
      certExpiryWarnDays: 14,
      webhookEnabled: false,
      webhookUrl: '',
      webhookFormat: 'generic',
      hasWebhookSecret: false,
    });
    assert.equal(appDb.db.prepare('SELECT last_seen_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL')
      .get(memberA.userId)?.last_seen_at, seen);
    assert.equal((await app.inject({ method: 'GET', url: monitorUrl, headers: authedHeaders(mgrB) })).statusCode, 404);
    assert.equal((await updateMonitor(mgrA1, 5, false)).json().policy.enabled, false);

    // 1. Cross-team isolation: Team B manager cannot see Team A services or search Team A
    const crossList = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(mgrB),
    });
    assert.equal(crossList.statusCode, 404);

    // 2. Grant manager registers a PROD credential bound to orders PROD
    const credRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/credentials`,
      headers: authedHeaders(mgrA1),
      payload: {
        envId: prodEnvA,
        name: '对账生产密钥',
        kind: 'api_key',
        purpose: '夜间对账',
        serviceEnvIds: [ordersProdSeId],
        payload: { secret: 'SIMULATED-PROD-KEY-V1' },
      },
    });
    assert.equal(credRes.statusCode, 200);
    const cred = credRes.json();

    // 3. Cross-environment binding MUST be rejected (cannot bind PROD credential to TEST service-env!)
    const crossEnvBind = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/bindings`,
      headers: authedHeaders(mgrA1),
      payload: { serviceEnvId: ordersTestSeId },
    });
    assert.equal(crossEnvBind.statusCode, 400);
    assert.equal(crossEnvBind.json().code, 'CROSS_ENV_BINDING_FORBIDDEN');

    // 4. Directory maintainer CANNOT see unauthorized credential in list, counts, search, or direct GET
    const dirCreds = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/credentials`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(dirCreds.statusCode, 200);
    assert.equal(dirCreds.json().credentials.length, 0);

    const dirSearch = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/search`,
      headers: authedHeaders(dirMaint),
      payload: { query: '对账生产密钥' },
    });
    assert.equal(dirSearch.statusCode, 200);
    assert.equal(dirSearch.json().credentials.length, 0);

    const dirGetCred = await app.inject({
      method: 'GET',
      url: `/api/credentials/${cred.id}`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(dirGetCred.statusCode, 404); // Identical 404 as non-existent object

    const dirServices = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(dirMaint),
    });
    // Linked credential count MUST be 0 for unauthorized user!
    assert.equal(dirServices.json().services[0].environments[0].linkedCredentialCount, 0);

    // 5. Platform admin (not a team member) CANNOT view team credentials or reveal secrets
    const adminCredGet = await app.inject({
      method: 'GET',
      url: `/api/credentials/${cred.id}`,
      headers: authedHeaders(admin),
    });
    assert.equal(adminCredGet.statusCode, 404);

    // 6. Anti-self-grant: mgrA1 CANNOT grant reveal or update to themselves
    const mgrA1Team = services.identity.getUserTeams(mgrA1.userId).find((t) => t.id === teamA.teamId)!;
    const selfGrant = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/grants`,
      headers: authedHeaders(mgrA1),
      payload: { membershipId: mgrA1Team.membershipId, action: 'reveal' },
    });
    assert.equal(selfGrant.statusCode, 403);
    assert.equal(selfGrant.json().code, 'SELF_GRANT_FORBIDDEN');

    // 7. Separation of update vs reveal: grant update ONLY to dirMaint, reveal ONLY to memberA
    const grantUpdate = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/grants`,
      headers: authedHeaders(mgrA1),
      payload: { membershipId: dirMembershipId, action: 'update' },
    });
    assert.equal(grantUpdate.statusCode, 200);

    const grantReveal = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/grants`,
      headers: authedHeaders(mgrA1),
      payload: { membershipId: memMembershipId, action: 'reveal' },
    });
    assert.equal(grantReveal.statusCode, 200);
    const revealGrantId = grantReveal.json().id;

    // Update grantee CANNOT read old value!
    const updateGranteeReveal = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/reveal`,
      headers: authedHeaders(dirMaint),
      payload: { field: 'secret', intent: 'view' },
    });
    assert.equal(updateGranteeReveal.statusCode, 404);

    // Member with reveal grant but WITHOUT TOTP bound MUST be rejected with TOTP_ENROLLMENT_REQUIRED!
    const grantNoTotp = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/grants`,
      headers: authedHeaders(mgrA1),
      payload: { membershipId: noTotpMembershipId, action: 'reveal' },
    });
    assert.equal(grantNoTotp.statusCode, 200);
    const noTotpReveal = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/reveal`,
      headers: authedHeaders(noTotpMember),
      payload: { field: 'secret', intent: 'view' },
    });
    assert.equal(noTotpReveal.statusCode, 403);
    assert.equal(noTotpReveal.json().code, 'TOTP_ENROLLMENT_REQUIRED');

    // Reveal grantee CAN reveal single field (with Cache-Control: no-store) & audit is recorded
    const revealOk = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/reveal`,
      headers: authedHeaders(memberA),
      payload: { field: 'secret', intent: 'view', serviceEnvId: ordersProdSeId },
    });
    assert.equal(revealOk.statusCode, 200);
    assert.match(String(revealOk.headers['cache-control']), /no-store/);
    assert.equal(revealOk.json().value, 'SIMULATED-PROD-KEY-V1');

    // Reveal grantee CANNOT update credential value
    const revealGranteeUpdate = await app.inject({
      method: 'PUT',
      url: `/api/credentials/${cred.id}/value`,
      headers: authedHeaders(memberA),
      payload: { expectedVersion: 1, payload: { secret: 'ILLEGAL' } },
    });
    assert.equal(revealGranteeUpdate.statusCode, 403);

    // 8. Concurrent version conflict: update to v2 succeeds, stale expectedVersion=1 returns 409 without old value!
    const upd1 = await app.inject({
      method: 'PUT',
      url: `/api/credentials/${cred.id}/value`,
      headers: authedHeaders(dirMaint),
      payload: { expectedVersion: 1, payload: { secret: 'SIMULATED-PROD-KEY-V2' } },
    });
    assert.equal(upd1.statusCode, 200);
    assert.equal(upd1.json().currentVersion, 2);

    const updConflict = await app.inject({
      method: 'PUT',
      url: `/api/credentials/${cred.id}/value`,
      headers: authedHeaders(dirMaint),
      payload: { expectedVersion: 1, payload: { secret: 'STALE-OVERWRITE' } },
    });
    assert.equal(updConflict.statusCode, 409);
    assert.equal(updConflict.json().code, 'VERSION_CONFLICT');
    assert.ok(!updConflict.body.includes('SIMULATED-PROD-KEY'));

    // 9. Rotation checklist workflow: cannot complete before all targets verified
    const rotStart = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/rotations`,
      headers: authedHeaders(dirMaint),
      payload: { note: '季度轮换' },
    });
    assert.equal(rotStart.statusCode, 200);
    const rot = rotStart.json();
    assert.equal(rot.targets.length, 1);

    const earlyComplete = await app.inject({
      method: 'POST',
      url: `/api/rotations/${rot.id}/complete`,
      headers: authedHeaders(dirMaint),
      payload: { oldValueRevokedConfirmed: true },
    });
    assert.equal(earlyComplete.statusCode, 400);
    assert.equal(earlyComplete.json().code, 'ROTATION_TARGETS_UNVERIFIED');

    const markVerified = await app.inject({
      method: 'PATCH',
      url: `/api/rotations/${rot.id}/targets/${rot.targets[0].id}`,
      headers: authedHeaders(dirMaint),
      payload: { status: 'verified' },
    });
    assert.equal(markVerified.statusCode, 200);

    const finalComplete = await app.inject({
      method: 'POST',
      url: `/api/rotations/${rot.id}/complete`,
      headers: authedHeaders(dirMaint),
      payload: { oldValueRevokedConfirmed: true },
    });
    assert.equal(finalComplete.statusCode, 200);
    assert.equal(finalComplete.json().status, 'completed');

    // 10. Fail-closed audit test: open readonly DB instance and verify reveal returns 503 with ZERO plaintext!
    const roDb = AppDatabase.openAndVerify(config.dbPath, keyRing, true);
    const { app: roApp } = await createApp({ config, appDb: roDb, keyRing });
    try {
      const roReveal = await roApp.inject({
        method: 'POST',
        url: `/api/credentials/${cred.id}/reveal`,
        headers: authedHeaders(memberA),
        payload: { field: 'secret', intent: 'copy' },
      });
      assert.equal(roReveal.statusCode, 503);
      assert.equal(roReveal.json().code, 'AUDIT_STORAGE_UNAVAILABLE');
      assert.ok(!roReveal.body.includes('SIMULATED-PROD-KEY-V2'));
    } finally {
      await roApp.close();
      roDb.close();
    }

    // 11. Immediate grant revocation blocks subsequent reveal
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/grants/${revealGrantId}`,
      headers: authedHeaders(mgrA1),
    });
    assert.equal(revokeRes.statusCode, 200);

    const afterRevoke = await app.inject({
      method: 'POST',
      url: `/api/credentials/${cred.id}/reveal`,
      headers: authedHeaders(memberA),
      payload: { field: 'secret', intent: 'view' },
    });
    assert.equal(afterRevoke.statusCode, 404);

    // 12. Streamable HTTP /mcp end-to-end tests
    const mcpConnRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/mcp/connections`,
      headers: authedHeaders(dirMaint),
      payload: {
        clientName: '测试 AI 客户端',
        allowedTools: ['search_services', 'get_service', 'propose_service', 'get_proposal_status'],
        ttlHours: 8,
      },
    });
    assert.equal(mcpConnRes.statusCode, 200);
    const mcpToken = mcpConnRes.json().accessToken;

    // Call search_services via real MCP JSON-RPC Streamable HTTP
    const mcpSearch = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_services', arguments: { query: '订单', env: '生产' } },
      },
    });
    assert.equal(mcpSearch.statusCode, 200);
    assert.ok(mcpSearch.body.includes('订单中心'));
    assert.ok(!mcpSearch.body.includes('SIMULATED-PROD-KEY'));

    // Disabled tool (list_expiring_credentials not in connection allowedTools) must be denied
    const mcpDeniedTool = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_expiring_credentials', arguments: { days: 7 } },
      },
    });
    assert.equal(mcpDeniedTool.statusCode, 200);
    assert.ok(mcpDeniedTool.body.includes('"isError":true'));

    // propose_service creates PENDING proposal, NOT yet in catalog!
    const mcpPropose = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'propose_service',
          arguments: { name: '发布看板', url: 'https://release.intra.example', env: '测试' },
        },
      },
    });
    assert.equal(mcpPropose.statusCode, 200);
    assert.ok(mcpPropose.body.includes('SR-001'));

    const svcsBeforeApprove = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(
      svcsBeforeApprove.json().services.some((s: { name: string }) => s.name === '发布看板'),
      false,
    );

    // Approve proposal in web UI -> adds service, prevents double approval
    const propsList = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/mcp/proposals`,
      headers: authedHeaders(dirMaint),
    });
    const propId = propsList.json().proposals[0].id;

    const approve1 = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${propId}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approve1.statusCode, 200);

    const approve2 = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${propId}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approve2.statusCode, 409);

    // Permanent MCP token (ttlHours: null) works and still obeys immediate manual revocation
    const permMcpRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/mcp/connections`,
      headers: authedHeaders(dirMaint),
      payload: {
        clientName: '永久本机 AI 客户端',
        allowedTools: ['search_services'],
        ttlHours: null,
      },
    });
    assert.equal(permMcpRes.statusCode, 200);
    assert.equal(permMcpRes.json().connection.expiresAt, null);
    const permToken = permMcpRes.json().accessToken;
    const permConnId = permMcpRes.json().connection.id;

    const permSearch = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'search_services', arguments: { query: '订单' } },
      },
    });
    assert.equal(permSearch.statusCode, 200);
    assert.ok(permSearch.body.includes('订单中心'));

    // 12b. MCP update_service & check_service_status: opt-in enforcement, RBAC, editing & status query
    // Regular member CANNOT enable update_service on their MCP connection
    const memUpdateConnDenied = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/mcp/connections`,
      headers: authedHeaders(memberA),
      payload: {
        clientName: '成员尝试写权限',
        allowedTools: ['search_services', 'update_service'],
        ttlHours: 8,
      },
    });
    assert.equal(memUpdateConnDenied.statusCode, 403);

    // Calling update_service on permToken BEFORE enabling it is denied
    const updateBeforeEnable = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: { id: svcDetail.id, description: '未开权限时不应成功' },
        },
      },
    });
    assert.equal(updateBeforeEnable.statusCode, 200);
    assert.ok(updateBeforeEnable.body.includes('"isError":true'));

    // Enable update_service & check_service_status on existing permToken via PATCH /tools
    const patchPermTools = await app.inject({
      method: 'PATCH',
      url: `/api/mcp/connections/${permConnId}/tools`,
      headers: authedHeaders(dirMaint),
      payload: {
        allowedTools: ['search_services', 'get_service', 'check_service_status', 'update_service'],
      },
    });
    assert.equal(patchPermTools.statusCode, 200);

    // Now update_service edits description, runbookMd, tags, and adds a new entry via MCP
    const mcpUpdateRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: {
            id: svcDetail.id,
            description: '通过 MCP 批量更新的摘要',
            runbookMd: '## 订单中心操作说明\n\n- 监控地址：`https://orders.intra.example`',
            tags: ['核心交易', 'MCP同步'],
            upsertEntry: {
              env: '测试',
              label: 'MCP新增测试入口',
              url: 'https://orders-qa.intra.example',
            },
          },
        },
      },
    });
    assert.equal(mcpUpdateRes.statusCode, 200);
    assert.ok(!mcpUpdateRes.body.includes('"isError":true'), mcpUpdateRes.body);

    // get_service without env returns full details including runbookMd and newly added env entry
    const mcpGetAllEnvs = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 34,
        method: 'tools/call',
        params: { name: 'get_service', arguments: { id: svcDetail.id } },
      },
    });
    assert.equal(mcpGetAllEnvs.statusCode, 200);
    assert.ok(mcpGetAllEnvs.body.includes('订单中心操作说明'));
    assert.ok(mcpGetAllEnvs.body.includes('orders-qa.intra.example'));

    // update_service still rejects forbidden URLs and cross-team services
    const mcpBadUrl = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 35,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: {
            id: svcDetail.id,
            upsertEntry: { env: '测试', label: '非法', url: 'https://evil.outside.test' },
          },
        },
      },
    });
    assert.equal(mcpBadUrl.statusCode, 200);
    assert.ok(mcpBadUrl.body.includes('"isError":true'));

    // check_service_status: refresh=false 严格只读缓存，绝不静默发探测；refresh=true 才实时测活
    const mcpStatusCachedOnly = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 355,
        method: 'tools/call',
        params: {
          name: 'check_service_status',
          arguments: { serviceId: svcDetail.id, refresh: false },
        },
      },
    });
    assert.equal(mcpStatusCachedOnly.statusCode, 200);
    assert.ok(!mcpStatusCachedOnly.body.includes('"isError":true'), mcpStatusCachedOnly.body);
    assert.ok(mcpStatusCachedOnly.body.includes('unchecked'));
    assert.ok(mcpStatusCachedOnly.body.includes('"refreshed":0') || mcpStatusCachedOnly.body.includes('\\"refreshed\\":0'));

    const mcpStatusRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 36,
        method: 'tools/call',
        params: {
          name: 'check_service_status',
          arguments: { serviceId: svcDetail.id, refresh: true },
        },
      },
    });
    assert.equal(mcpStatusRes.statusCode, 200);
    assert.ok(!mcpStatusRes.body.includes('"isError":true'), mcpStatusRes.body);
    assert.ok(mcpStatusRes.body.includes('orders.intra.example'));
    assert.ok(mcpStatusRes.body.includes('example'));
    assert.ok(!mcpStatusRes.body.includes('SIMULATED-PROD-KEY'));

    // 12c. MCP 高风险分级审批、分权边界与服务分组完整闭环
    // 普通成员不可开启 manage_service_group（403）
    const memGroupConnDenied = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/mcp/connections`,
      headers: authedHeaders(memberA),
      payload: {
        clientName: '成员尝试分组管理',
        allowedTools: ['list_service_groups', 'manage_service_group'],
        ttlHours: 8,
      },
    });
    assert.equal(memGroupConnDenied.statusCode, 403);

    // 未在令牌启用 manage_service_group 前调用应被拒
    const groupManageDenied = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 37,
        method: 'tools/call',
        params: {
          name: 'manage_service_group',
          arguments: { action: 'create', name: '数据中台' },
        },
      },
    });
    assert.equal(groupManageDenied.statusCode, 200);
    assert.ok(groupManageDenied.body.includes('"isError":true'));

    // 为 permToken 动态增开分组与提案工具
    const patchPermGroupTools = await app.inject({
      method: 'PATCH',
      url: `/api/mcp/connections/${permConnId}/tools`,
      headers: authedHeaders(dirMaint),
      payload: {
        allowedTools: [
          'search_services',
          'get_service',
          'check_service_status',
          'list_service_groups',
          'update_service',
          'manage_service_group',
          'propose_service',
        ],
      },
    });
    assert.equal(patchPermGroupTools.statusCode, 200);

    // 12c-1. 权限边界与零凭据名泄露：目录维护者（非授权负责人）不能通过 MCP 移动已关联凭据的服务环境，且报错绝不暴露凭据名！
    const mcpMoveWithBindingDenied = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 371,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: { id: svcDetail.id, moveEnv: { fromEnv: '生产', toEnv: '测试' } },
        },
      },
    });
    assert.equal(mcpMoveWithBindingDenied.statusCode, 200);
    assert.ok(mcpMoveWithBindingDenied.body.includes('"isError":true'));
    assert.ok(mcpMoveWithBindingDenied.body.includes('CREDENTIAL_BINDING_PERMISSION_REQUIRED'));
    assert.ok(!mcpMoveWithBindingDenied.body.includes('对账生产密钥'));

    // 12c-2. 修改生产环境入口地址属高风险操作 -> 进网页审批，审批前生产目录不变，审批后生效！
    const mcpProdEntryProposal = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 372,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: {
            id: svcDetail.id,
            upsertEntry: {
              env: '生产',
              label: '生产备站入口',
              url: 'https://orders-dr.intra.example',
            },
          },
        },
      },
    });
    assert.equal(mcpProdEntryProposal.statusCode, 200);
    assert.ok(!mcpProdEntryProposal.body.includes('"isError":true'), mcpProdEntryProposal.body);
    assert.ok(mcpProdEntryProposal.body.includes('requiresApproval'));

    // 审批前生产入口尚未写入
    const svcBeforeProdApprove = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services/${svcDetail.id}`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(svcBeforeProdApprove.body.includes('orders-dr.intra.example'), false);

    // 网页端审批通过后生效
    const prodProposals = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamA.teamId}/mcp/proposals`,
        headers: authedHeaders(dirMaint),
      })
    ).json().proposals as Array<{ id: string; kind: string; status: string }>;
    const prodEntryProp = prodProposals.find(
      (p) => p.kind === 'update_prod_entry' && p.status === 'pending',
    )!;
    assert.ok(prodEntryProp);
    const approveProdEntry = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${prodEntryProp.id}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approveProdEntry.statusCode, 200, approveProdEntry.body);

    const svcAfterProdApprove = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services/${svcDetail.id}`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(svcAfterProdApprove.body.includes('orders-dr.intra.example'), true);

    // 12c-2b. 审批变更冲突保护：AI 提交生产入口 A -> B，期间人工将 A 改为 C，审批旧建议必须返回 409 PROPOSAL_CONFLICT 且保留 C！
    const drEntry = (
      svcAfterProdApprove.json().environments as Array<{
        envName: string;
        entries: Array<{ id: string; url: string; label: string }>;
      }>
    )
      .find((e) => e.envName === '生产')!
      .entries.find((en) => en.label === '生产备站入口')!;
    assert.ok(drEntry);

    const mcpConflictProposal = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 3721,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: {
            id: svcDetail.id,
            upsertEntry: {
              entryId: drEntry.id,
              env: '生产',
              label: '生产备站入口',
              url: 'https://orders-dr-b.intra.example',
            },
          },
        },
      },
    });
    assert.equal(mcpConflictProposal.statusCode, 200);
    assert.ok(mcpConflictProposal.body.includes('requiresApproval'));

    // 管理员先在网页将入口 A 改为 C
    const webUpdateToC = await app.inject({
      method: 'PATCH',
      url: `/api/entries/${drEntry.id}`,
      headers: authedHeaders(dirMaint),
      payload: { url: 'https://orders-dr-c.intra.example' },
    });
    assert.equal(webUpdateToC.statusCode, 200);

    // 尝试审批刚才的旧建议 A -> B：必须 409 PROPOSAL_CONFLICT 且线上地址仍为 C！
    const conflictProps = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamA.teamId}/mcp/proposals`,
        headers: authedHeaders(dirMaint),
      })
    ).json().proposals as Array<{ id: string; kind: string; status: string; entryUrl: string }>;
    const staleProdProp = conflictProps.find(
      (p) =>
        p.kind === 'update_prod_entry' &&
        p.status === 'pending' &&
        p.entryUrl.startsWith('https://orders-dr-b.intra.example'),
    )!;
    assert.ok(staleProdProp);
    const approveConflictRes = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${staleProdProp.id}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approveConflictRes.statusCode, 409);
    assert.equal(approveConflictRes.json().code, 'PROPOSAL_CONFLICT');

    const svcStillC = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services/${svcDetail.id}`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(svcStillC.body.includes('orders-dr-c.intra.example'), true);
    assert.equal(svcStillC.body.includes('orders-dr-b.intra.example'), false);

    // 拒绝过时提案清理队列
    const rejectStale = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${staleProdProp.id}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'reject' },
    });
    assert.equal(rejectStale.statusCode, 200);

    // 12c-3. 移动无凭据关联的服务环境（测试 -> 开发）同样进网页审批，审批后生效！
    const mcpMoveNoBindingProp = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 373,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: { id: svcDetail.id, moveEnv: { fromEnv: '测试', toEnv: '开发' } },
        },
      },
    });
    assert.equal(mcpMoveNoBindingProp.statusCode, 200);
    assert.ok(mcpMoveNoBindingProp.body.includes('requiresApproval'));

    const movePropList = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamA.teamId}/mcp/proposals`,
        headers: authedHeaders(dirMaint),
      })
    ).json().proposals as Array<{ id: string; kind: string; status: string }>;
    const moveEnvProp = movePropList.find(
      (p) => p.kind === 'move_service_env' && p.status === 'pending',
    )!;
    assert.ok(moveEnvProp);
    const approveMoveEnv = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${moveEnvProp.id}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approveMoveEnv.statusCode, 200, approveMoveEnv.body);
    const svcAfterMoveApprove = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services/${svcDetail.id}`,
      headers: authedHeaders(dirMaint),
    });
    assert.ok(
      (svcAfterMoveApprove.json().environments as Array<{ envName: string }>).some(
        (e) => e.envName === '开发',
      ),
    );

    // list_service_groups 返回默认分组
    const mcpListGroups = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 38,
        method: 'tools/call',
        params: { name: 'list_service_groups', arguments: {} },
      },
    });
    assert.equal(mcpListGroups.statusCode, 200);
    assert.ok(!mcpListGroups.body.includes('"isError":true'), mcpListGroups.body);
    assert.ok(mcpListGroups.body.includes('业务系统'));
    assert.ok(mcpListGroups.body.includes('研发工具'));

    // 新增自定义分组与重名拦截
    const mcpCreateGroup = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 39,
        method: 'tools/call',
        params: {
          name: 'manage_service_group',
          arguments: { action: 'create', name: '数据中台', color: '#0ea5e9', sortOrder: 25 },
        },
      },
    });
    assert.equal(mcpCreateGroup.statusCode, 200);
    assert.ok(!mcpCreateGroup.body.includes('"isError":true'), mcpCreateGroup.body);
    assert.ok(mcpCreateGroup.body.includes('数据中台'));

    const mcpDupGroup = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'manage_service_group',
          arguments: { action: 'create', name: '数据中台' },
        },
      },
    });
    assert.equal(mcpDupGroup.statusCode, 200);
    assert.ok(mcpDupGroup.body.includes('"isError":true'));

    // 归入「数据中台」后改名为「数据平台」，验证服务级联同步
    const mcpMoveToCustomGroup = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'update_service',
          arguments: { id: svcDetail.id, group: '数据中台' },
        },
      },
    });
    assert.equal(mcpMoveToCustomGroup.statusCode, 200);
    assert.ok(!mcpMoveToCustomGroup.body.includes('"isError":true'), mcpMoveToCustomGroup.body);

    const mcpRenameGroup = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'manage_service_group',
          arguments: { action: 'update', name: '数据中台', newName: '数据平台', color: '#0284c7' },
        },
      },
    });
    assert.equal(mcpRenameGroup.statusCode, 200);
    assert.ok(!mcpRenameGroup.body.includes('"isError":true'), mcpRenameGroup.body);
    assert.ok(mcpRenameGroup.body.includes('数据平台'));
    assert.ok(mcpRenameGroup.body.includes('syncedServices'));

    const svcAfterGroupRename = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: { name: 'get_service', arguments: { id: svcDetail.id } },
      },
    });
    assert.equal(svcAfterGroupRename.statusCode, 200);
    assert.ok(svcAfterGroupRename.body.includes('数据平台'));

    // 删除非空分组「数据平台」未给目标直接拒绝；指定 targetGroupName 后进入网页审批，审批后才迁移并删除
    const mcpDeleteNonEmptyFail = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 44,
        method: 'tools/call',
        params: { name: 'manage_service_group', arguments: { action: 'delete', name: '数据平台' } },
      },
    });
    assert.equal(mcpDeleteNonEmptyFail.statusCode, 200);
    assert.ok(mcpDeleteNonEmptyFail.body.includes('"isError":true'));

    const mcpDeleteWithMigration = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 45,
        method: 'tools/call',
        params: {
          name: 'manage_service_group',
          arguments: { action: 'delete', name: '数据平台', targetGroupName: '业务系统' },
        },
      },
    });
    assert.equal(mcpDeleteWithMigration.statusCode, 200);
    assert.ok(!mcpDeleteWithMigration.body.includes('"isError":true'), mcpDeleteWithMigration.body);
    assert.ok(mcpDeleteWithMigration.body.includes('requiresApproval'));

    // 审批前分组尚未删除、服务仍在「数据平台」
    const svcBeforeDelApprove = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 451,
        method: 'tools/call',
        params: { name: 'get_service', arguments: { id: svcDetail.id } },
      },
    });
    assert.ok(svcBeforeDelApprove.body.includes('数据平台'));

    const delGrpProps = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamA.teamId}/mcp/proposals`,
        headers: authedHeaders(dirMaint),
      })
    ).json().proposals as Array<{ id: string; kind: string; status: string }>;
    const delGrpProp = delGrpProps.find(
      (p) => p.kind === 'delete_service_group' && p.status === 'pending',
    )!;
    assert.ok(delGrpProp);
    const approveDelGrp = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${delGrpProp.id}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approveDelGrp.statusCode, 200, approveDelGrp.body);

    const svcAfterGroupDelete = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 46,
        method: 'tools/call',
        params: { name: 'get_service', arguments: { id: svcDetail.id } },
      },
    });
    assert.equal(svcAfterGroupDelete.statusCode, 200);
    assert.ok(svcAfterGroupDelete.body.includes('业务系统'));

    // 新分组服务建议审批通过时自动注册该自定义分组
    const mcpPropCustomGroup = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 47,
        method: 'tools/call',
        params: {
          name: 'propose_service',
          arguments: {
            name: 'AI 推理平台',
            url: 'https://ai.intra.example',
            env: '测试',
            group: 'AI 平台',
          },
        },
      },
    });
    assert.equal(mcpPropCustomGroup.statusCode, 200);
    assert.ok(!mcpPropCustomGroup.body.includes('"isError":true'), mcpPropCustomGroup.body);

    const propsAfterCustom = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/mcp/proposals`,
      headers: authedHeaders(dirMaint),
    });
    const aiProp = propsAfterCustom
      .json()
      .proposals.find((p: { serviceName: string }) => p.serviceName === 'AI 推理平台');
    assert.ok(aiProp);
    const approveAiProp = await app.inject({
      method: 'POST',
      url: `/api/mcp/proposals/${aiProp.id}/review`,
      headers: authedHeaders(dirMaint),
      payload: { decision: 'approve' },
    });
    assert.equal(approveAiProp.statusCode, 200);

    const groupsAfterApprove = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/service-groups`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(groupsAfterApprove.statusCode, 200);
    assert.ok(
      groupsAfterApprove.json().groups.some((g: { name: string }) => g.name === 'AI 平台'),
    );

    const revokePerm = await app.inject({
      method: 'DELETE',
      url: `/api/mcp/connections/${permConnId}`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(revokePerm.statusCode, 200);

    const permAfterRevoke = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${permToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'search_services', arguments: { query: '订单' } },
      },
    });
    assert.equal(permAfterRevoke.statusCode, 401);

    // 13. Removing member creates handover checklist, invalidates sessions & MCP token,
    //     and re-adding NEVER resurrects historical grants!
    const removeMember = await app.inject({
      method: 'DELETE',
      url: `/api/teams/${teamA.teamId}/members/${dirMembershipId}`,
      headers: authedHeaders(mgrA1),
    });
    assert.equal(removeMember.statusCode, 200);

    // Removed member's MCP token MUST immediately fail with 401
    const mcpAfterRemove = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'search_services', arguments: { query: '订单' } },
      },
    });
    assert.equal(mcpAfterRemove.statusCode, 401);

    // Handover checklist was automatically created for removed member
    const handovers = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/handovers`,
      headers: authedHeaders(mgrA1),
    });
    assert.equal(handovers.statusCode, 200);
    assert.ok(handovers.json().handovers.length >= 1);

    // Re-add dirMaint -> gets a brand new membershipId; old update grant MUST NOT resurrect!
    const reAdd = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA1),
      payload: { userId: dirMaint.userId, roles: ['member'] },
    });
    assert.equal(reAdd.statusCode, 200);
    assert.notEqual(reAdd.json().membershipId, dirMembershipId);

    const grantsAfterRejoin = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/grants?membershipId=${reAdd.json().membershipId}`,
      headers: authedHeaders(mgrA1),
    });
    assert.equal(grantsAfterRejoin.json().grants.length, 0);

    // Verify ZERO secrets or MCP tokens leaked into audit_events table
    const allAudits = appDb.db.prepare('SELECT object_label, reason_code FROM audit_events').all() as Array<{
      object_label: string;
      reason_code: string | null;
    }>;
    for (const row of allAudits) {
      assert.ok(!row.object_label.includes('SIMULATED-PROD-KEY'));
      assert.ok(!row.object_label.includes(mcpToken));
    }
  } finally {
    await cleanup();
  }
});

test('Member service access control: enforces whitelist across catalog, monitor, search, favorites, vault bindings, MCP, and prevents resurrection', async () => {
  const { app, appDb, createAndLoginUser, cleanup } = await setupEnv();
  try {
    const admin = await createAndLoginUser('sa_admin', '平台管理员', true, true);
    const mgrA = await createAndLoginUser('sa_mgr', '团队负责人', false, true);
    const dirMaint = await createAndLoginUser('sa_dir', '目录维护者', false, true);
    const memberA = await createAndLoginUser('sa_mem_a', '受限成员甲', false, true);
    const memberB = await createAndLoginUser('sa_mem_b', '受限成员乙', false, true);
    const mgrB = await createAndLoginUser('sa_mgr_b', '其他团队负责人', false, true);

    const teamARes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: authedHeaders(admin),
      payload: { name: '核心业务组', slug: 'sa-team-a', initialManagerUserId: mgrA.userId },
    });
    assert.equal(teamARes.statusCode, 200);
    const teamA = teamARes.json() as { teamId: string; environments: Array<{ id: string; name: string }> };
    const testEnvA = teamA.environments.find((e) => e.name === '测试')!;

    const teamBRes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: authedHeaders(admin),
      payload: { name: '外部隔离组', slug: 'sa-team-b', initialManagerUserId: mgrB.userId },
    });
    assert.equal(teamBRes.statusCode, 200);
    const teamB = teamBRes.json() as { teamId: string; environments: Array<{ id: string; name: string }> };
    const testEnvB = teamB.environments.find((e) => e.name === '测试')!;

    const addDirRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA),
      payload: { userId: dirMaint.userId, roles: ['directory_maintainer'] },
    });
    assert.equal(addDirRes.statusCode, 200);
    const dirMemId = addDirRes.json().membershipId as string;

    const addMemARes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA),
      payload: { userId: memberA.userId, roles: ['member'] },
    });
    assert.equal(addMemARes.statusCode, 200);
    const memAId = addMemARes.json().membershipId as string;

    // 创建两个同团队服务与一个跨团队服务
    const svc1Res = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(dirMaint),
      payload: {
        name: '订单网关',
        groupName: '业务系统',
        envId: testEnvA.id,
        entryLabel: '控制台',
        entryUrl: 'https://orders.intra.example',
      },
    });
    assert.equal(svc1Res.statusCode, 200, svc1Res.body);
    const svc1 = svc1Res.json();
    const svc1SeId = svc1.environments[0].serviceEnvId as string;
    const svc1EntryId = svc1.environments[0].entries[0].id as string;

    const svc2Res = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(dirMaint),
      payload: {
        name: '风控内核',
        groupName: '监控运维',
        envId: testEnvA.id,
        entryLabel: '风控后台',
        entryUrl: 'https://risk.intra.example',
      },
    });
    assert.equal(svc2Res.statusCode, 200, svc2Res.body);
    const svc2 = svc2Res.json();
    const svc2SeId = svc2.environments[0].serviceEnvId as string;
    const svc2EntryId = svc2.environments[0].entries[0].id as string;

    const svcBRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamB.teamId}/services`,
      headers: authedHeaders(mgrB),
      payload: {
        name: '跨团队系统',
        groupName: '业务系统',
        envId: testEnvB.id,
        entryLabel: '入口',
        entryUrl: 'https://teamb.intra.example',
      },
    });
    assert.equal(svcBRes.statusCode, 200);
    const svcBId = svcBRes.json().id as string;

    // 共享测试凭据同时关联 svc1 和 svc2，并授予 memberA 取用权
    const credRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/credentials`,
      headers: authedHeaders(mgrA),
      payload: {
        envId: testEnvA.id,
        name: '测试共享令牌',
        kind: 'token',
        purpose: '测试联调',
        serviceEnvIds: [svc1SeId, svc2SeId],
        payload: { secret: 'SHARED-TEST-TOKEN-123' },
      },
    });
    assert.equal(credRes.statusCode, 200, credRes.body);
    const sharedCredId = credRes.json().id as string;

    const grantRes = await app.inject({
      method: 'POST',
      url: `/api/credentials/${sharedCredId}/grants`,
      headers: authedHeaders(mgrA),
      payload: { membershipId: memAId, action: 'reveal', expiresAt: null },
    });
    assert.equal(grantRes.statusCode, 200);

    // 限制生效前，memberA 收藏、打开并触发检测 svc2，且签发只读 MCP 令牌
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/entries/${svc2EntryId}/favorite`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/entries/${svc2EntryId}/open`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${teamA.teamId}/entries/${svc2EntryId}/status`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${teamA.teamId}/entries/${svc1EntryId}/status`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      200,
    );

    const mcpConnRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/mcp/connections`,
      headers: authedHeaders(memberA),
      payload: {
        clientName: '受限成员只读助手',
        allowedTools: ['search_services', 'get_service', 'check_service_status', 'list_service_groups'],
        ttlHours: 8,
      },
    });
    assert.equal(mcpConnRes.statusCode, 200, mcpConnRes.body);
    const memberMcpToken = mcpConnRes.json().accessToken as string;

    // 1. 权限与参数边界校验
    // 普通成员不可自行修改可访问服务（403）
    const selfEditDenied = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamA.teamId}/members/${memAId}/service-access`,
      headers: authedHeaders(memberA),
      payload: { mode: 'selected', serviceIds: [svc1.id] },
    });
    assert.equal(selfEditDenied.statusCode, 403);

    // 不可限制目录维护者或授权负责人的服务范围（400）
    const restrictDirDenied = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamA.teamId}/members/${dirMemId}/service-access`,
      headers: authedHeaders(mgrA),
      payload: { mode: 'selected', serviceIds: [svc1.id] },
    });
    assert.equal(restrictDirDenied.statusCode, 400);
    assert.equal(restrictDirDenied.json().code, 'MANAGER_SERVICE_ACCESS_UNRESTRICTED');

    // 跨团队服务 ID 必须被拒绝（400）
    const crossTeamSvcDenied = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamA.teamId}/members/${memAId}/service-access`,
      headers: authedHeaders(dirMaint),
      payload: { mode: 'selected', serviceIds: [svcBId] },
    });
    assert.equal(crossTeamSvcDenied.statusCode, 400);
    assert.equal(crossTeamSvcDenied.json().code, 'INVALID_SERVICE_ACCESS');

    // 2. 目录维护者将 memberA 收窄为仅可访问 svc1
    const restrictRes = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamA.teamId}/members/${memAId}/service-access`,
      headers: authedHeaders(dirMaint),
      payload: { mode: 'selected', serviceIds: [svc1.id] },
    });
    assert.equal(restrictRes.statusCode, 200, restrictRes.body);
    assert.equal(restrictRes.json().serviceAccessMode, 'selected');
    assert.deepEqual(restrictRes.json().allowedServiceIds, [svc1.id]);

    // 3. 验证全链路隔离：目录、分组计数、详情、搜索、监控、打开、收藏、最近、凭据关联、MCP
    const memServices = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memServices.statusCode, 200);
    assert.deepEqual(
      memServices.json().services.map((s: { id: string }) => s.id),
      [svc1.id],
    );

    const memGroups = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/service-groups`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memGroups.statusCode, 200);
    const groupList = memGroups.json().groups as Array<{ name: string; serviceCount: number }>;
    assert.equal(groupList.find((g) => g.name === '业务系统')?.serviceCount, 1);
    assert.equal(groupList.find((g) => g.name === '监控运维')?.serviceCount, 0);

    const memSearch = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/search`,
      headers: authedHeaders(memberA),
      payload: { query: '风控', limit: 20 },
    });
    assert.equal(memSearch.statusCode, 200);
    assert.equal(memSearch.json().entries.length, 0);

    const memSvc2Detail = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services/${svc2.id}`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memSvc2Detail.statusCode, 404);

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/entries/${svc2EntryId}/open`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/entries/${svc2EntryId}/favorite`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${teamA.teamId}/entries/${svc2EntryId}/status`,
          headers: authedHeaders(memberA),
        })
      ).statusCode,
      404,
    );

    // 监控快照不得泄露未授权服务的入口状态或域名
    const memMonitor = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/monitor`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memMonitor.statusCode, 200);
    assert.ok(!memMonitor.body.includes(svc2EntryId));
    assert.ok(!memMonitor.body.includes('risk.intra.example'));
    assert.ok(memMonitor.body.includes(svc1EntryId));

    // 命令面板索引接口同样严格遵循服务白名单、凭据零明文与角色待办隔离
    const memCmdIndex = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/command-index`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memCmdIndex.statusCode, 200, memCmdIndex.body);
    const cmdPayload = memCmdIndex.json();
    assert.deepEqual(
      cmdPayload.entries.map((e: { serviceId: string }) => e.serviceId),
      [svc1.id],
    );
    assert.ok(!memCmdIndex.body.includes('风控内核'));
    assert.ok(!memCmdIndex.body.includes('risk.intra.example'));
    assert.ok(!memCmdIndex.body.includes('SHARED-TEST-TOKEN-123'));
    assert.equal(Object.prototype.hasOwnProperty.call(cmdPayload.statuses, svc2EntryId), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cmdPayload.statuses, svc1EntryId), true);
    assert.equal(cmdPayload.credentials.length, 1);
    assert.equal(cmdPayload.todo.pendingProposals, 0);
    assert.equal(cmdPayload.todo.openHandovers, 0);

    const dirCmdIndex = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/command-index`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(dirCmdIndex.statusCode, 200);
    assert.equal(dirCmdIndex.json().entries.length, 2);

    // 历史收藏与最近访问立即自动过滤未授权服务
    const memFavs = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/favorites`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memFavs.json().entries.length, 0);
    const memRecent = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/recent`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memRecent.json().entries.length, 0);

    // 共享凭据的 bindings 字段仅展示已授权服务，绝不侧漏未授权服务名称
    const memCreds = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/credentials`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memCreds.statusCode, 200);
    assert.equal(memCreds.json().credentials.length, 1);
    assert.deepEqual(
      memCreds.json().credentials[0].bindings.map((b: { serviceId: string }) => b.serviceId),
      [svc1.id],
    );
    assert.ok(!memCreds.body.includes('风控内核'));

    const memCredDetail = await app.inject({
      method: 'GET',
      url: `/api/credentials/${sharedCredId}`,
      headers: authedHeaders(memberA),
    });
    assert.equal(memCredDetail.statusCode, 200);
    assert.ok(!memCredDetail.body.includes('风控内核'));

    // MCP 工具同样严格遵守服务白名单隔离
    const mcpHeaders = {
      authorization: `Bearer ${memberMcpToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const mcpSearch = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'search_services', arguments: { query: '' } },
      },
    });
    assert.equal(mcpSearch.statusCode, 200);
    assert.ok(mcpSearch.body.includes('订单网关'));
    assert.ok(!mcpSearch.body.includes('风控内核'));

    const mcpGetBlocked = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'get_service', arguments: { id: svc2.id } },
      },
    });
    assert.equal(mcpGetBlocked.statusCode, 200);
    assert.ok(mcpGetBlocked.body.includes('"isError":true'));
    assert.ok(!mcpGetBlocked.body.includes('risk.intra.example'));

    const mcpStatus = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'check_service_status', arguments: { refresh: false } },
      },
    });
    assert.equal(mcpStatus.statusCode, 200);
    assert.ok(mcpStatus.body.includes('orders.intra.example'));
    assert.ok(!mcpStatus.body.includes('risk.intra.example'));

    // 4. 升级为目录维护者自动解除受限模式并清空旧白名单
    const promoteRes = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamA.teamId}/members/${memAId}/roles`,
      headers: authedHeaders(mgrA),
      payload: { roles: ['member', 'directory_maintainer'] },
    });
    assert.equal(promoteRes.statusCode, 200);
    const memARowAfterPromote = appDb.db
      .prepare('SELECT service_access_mode FROM team_memberships WHERE id = ?')
      .get(memAId) as { service_access_mode: string };
    assert.equal(memARowAfterPromote.service_access_mode, 'all');
    const leftoverRows = (
      appDb.db
        .prepare('SELECT COUNT(*) AS cnt FROM member_service_access WHERE membership_id = ?')
        .get(memAId) as { cnt: number }
    ).cnt;
    assert.equal(leftoverRows, 0);

    // 5. 添加成员时即可直接限定服务，离组清理且再加入绝不复活旧服务授权
    const addMemBRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA),
      payload: {
        userId: memberB.userId,
        roles: ['member'],
        serviceAccessMode: 'selected',
        serviceIds: [svc1.id],
      },
    });
    assert.equal(addMemBRes.statusCode, 200, addMemBRes.body);
    const oldMemBId = addMemBRes.json().membershipId as string;

    const memBServices1 = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: authedHeaders(memberB),
    });
    assert.deepEqual(
      memBServices1.json().services.map((s: { id: string }) => s.id),
      [svc1.id],
    );

    const removeBRes = await app.inject({
      method: 'DELETE',
      url: `/api/teams/${teamA.teamId}/members/${oldMemBId}`,
      headers: authedHeaders(mgrA),
    });
    assert.equal(removeBRes.statusCode, 200);
    assert.equal(
      (
        appDb.db
          .prepare('SELECT COUNT(*) AS cnt FROM member_service_access WHERE membership_id = ?')
          .get(oldMemBId) as { cnt: number }
      ).cnt,
      0,
    );

    const rejoinBRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamA.teamId}/members`,
      headers: authedHeaders(mgrA),
      payload: {
        userId: memberB.userId,
        roles: ['member'],
        serviceAccessMode: 'selected',
        serviceIds: [],
      },
    });
    assert.equal(rejoinBRes.statusCode, 200);
    assert.notEqual(rejoinBRes.json().membershipId, oldMemBId);

    // 离组后原会话已吊销，重新登录后确认未复活旧服务权限（可见 0 个服务）
    const reloginB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        username: memberB.username,
        password: memberB.password,
        totpCode: generateCurrentTotp(memberB.totpSecret!, Date.now() + 30_000),
      },
    });
    assert.equal(reloginB.statusCode, 200);
    const reloginCookie = reloginB.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!;
    const memBServicesAfterRejoin = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamA.teamId}/services`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${reloginCookie.value}` },
    });
    assert.equal(memBServicesAfterRejoin.statusCode, 200);
    assert.equal(memBServicesAfterRejoin.json().services.length, 0);
  } finally {
    await cleanup();
  }
});

test('Scenario workspaces: shared vs personal isolation, custom order, one-click open, restricted filtering, and offboarding cleanup', async () => {
  const { app, appDb, createAndLoginUser, cleanup } = await setupEnv();
  try {
    const admin = await createAndLoginUser('ws_admin', '平台管理员', true, true);
    const mgr = await createAndLoginUser('ws_mgr', '团队负责人', false, true);
    const dirMaint = await createAndLoginUser('ws_dir', '目录维护者', false, true);
    const member = await createAndLoginUser('ws_mem', '普通成员', false, true);

    const teamRes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: authedHeaders(admin),
      payload: { name: '发布演练组', slug: 'ws-team', initialManagerUserId: mgr.userId },
    });
    assert.equal(teamRes.statusCode, 200);
    const team = teamRes.json() as { teamId: string; environments: Array<{ id: string; name: string }> };
    const prodEnv = team.environments.find((e) => e.name === '生产')!;

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${team.teamId}/members`,
          headers: authedHeaders(mgr),
          payload: { userId: dirMaint.userId, roles: ['directory_maintainer'] },
        })
      ).statusCode,
      200,
    );

    const svc1 = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services`,
        headers: authedHeaders(dirMaint),
        payload: {
          name: '订单中心',
          groupName: '业务系统',
          envId: prodEnv.id,
          entryLabel: '管理后台',
          entryUrl: 'https://orders.intra.example',
        },
      })
    ).json();
    const svc1EntryId = svc1.environments[0].entries[0].id as string;

    const svc2 = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services`,
        headers: authedHeaders(dirMaint),
        payload: {
          name: '核心账务',
          groupName: '业务系统',
          envId: prodEnv.id,
          entryLabel: '账务后台',
          entryUrl: 'https://ledger.intra.example',
        },
      })
    ).json();
    const svc2EntryId = svc2.environments[0].entries[0].id as string;

    // 限制普通成员仅可访问订单中心
    const addMemRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/members`,
      headers: authedHeaders(mgr),
      payload: {
        userId: member.userId,
        roles: ['member'],
        serviceAccessMode: 'selected',
        serviceIds: [svc1.id],
      },
    });
    assert.equal(addMemRes.statusCode, 200);
    const memId = addMemRes.json().membershipId as string;

    // 1. 目录维护者创建团队共享工作空间（自定义顺序：[svc2, svc1] + 检查清单 + 操作步骤）
    const createTeamWs = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces`,
      headers: authedHeaders(dirMaint),
      payload: {
        scope: 'team',
        name: '生产发布',
        description: '发版必开系统集合',
        envId: prodEnv.id,
        checklist: [{ id: 'c1', text: '确认变更单已审批' }],
        runbookMd: '## 发布顺序\n\n1. 按列表顺序打开系统\n2. 核对关键监控指标',
        entries: [
          { entryId: svc2EntryId, note: '先检查账务' },
          { entryId: svc1EntryId, note: '再巡检订单' },
        ],
      },
    });
    assert.equal(createTeamWs.statusCode, 200, createTeamWs.body);
    const teamWs = createTeamWs.json();
    assert.deepEqual(
      teamWs.entries.map((e: { entryId: string }) => e.entryId),
      [svc2EntryId, svc1EntryId],
    );
    assert.equal(teamWs.health.total, 2);

    // 2. 受限成员查看并一键打开团队共享工作空间：自动过滤核心账务，绝不泄露名称或域名
    const memListWs = await app.inject({
      method: 'GET',
      url: `/api/teams/${team.teamId}/workspaces`,
      headers: authedHeaders(member),
    });
    assert.equal(memListWs.statusCode, 200);
    assert.equal(memListWs.json().workspaces.length, 1);
    assert.deepEqual(
      memListWs.json().workspaces[0].entries.map((e: { entryId: string }) => e.entryId),
      [svc1EntryId],
    );
    assert.equal(memListWs.json().workspaces[0].health.total, 1);
    assert.equal(memListWs.json().workspaces[0].canEdit, false);
    assert.ok(!memListWs.body.includes('核心账务'));
    assert.ok(!memListWs.body.includes('ledger.intra.example'));

    const memOpenWs = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces/${teamWs.id}/open`,
      headers: authedHeaders(member),
    });
    assert.equal(memOpenWs.statusCode, 200, memOpenWs.body);
    assert.deepEqual(
      memOpenWs.json().entries.map((e: { entryId: string }) => e.entryId),
      [svc1EntryId],
    );
    assert.ok(!memOpenWs.body.includes('ledger.intra.example'));

    // command-index 同样自动过滤工作空间中的未授权服务
    const memCmdIdx = await app.inject({
      method: 'GET',
      url: `/api/teams/${team.teamId}/command-index`,
      headers: authedHeaders(member),
    });
    assert.equal(memCmdIdx.statusCode, 200);
    assert.equal(memCmdIdx.json().workspaces.length, 1);
    assert.equal(memCmdIdx.json().workspaces[0].entryCount, 1);
    assert.deepEqual(memCmdIdx.json().workspaces[0].serviceNames, ['订单中心']);

    // 3. 普通成员权限边界：不能创建/修改/删除团队工作空间，不能往个人工作空间塞入未授权入口
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${team.teamId}/workspaces`,
          headers: authedHeaders(member),
          payload: { scope: 'team', name: '越权团队空间', entries: [{ entryId: svc1EntryId }] },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/teams/${team.teamId}/workspaces/${teamWs.id}`,
          headers: authedHeaders(member),
          payload: { name: '篡改名称' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/teams/${team.teamId}/workspaces/${teamWs.id}`,
          headers: authedHeaders(member),
        })
      ).statusCode,
      403,
    );
    const injectRestricted = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces`,
      headers: authedHeaders(member),
      payload: { scope: 'personal', name: '越权塞入口', entries: [{ entryId: svc2EntryId }] },
    });
    assert.equal(injectRestricted.statusCode, 400);
    assert.equal(injectRestricted.json().code, 'INVALID_WORKSPACE_ENTRY');

    // 4. 普通成员创建个人工作空间：仅自己可见，他人（包括管理员/目录维护者）返回 404
    const createPersonal = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces`,
      headers: authedHeaders(member),
      payload: {
        scope: 'personal',
        name: '我的日常开工',
        entries: [{ entryId: svc1EntryId, note: '每日首开' }],
      },
    });
    assert.equal(createPersonal.statusCode, 200, createPersonal.body);
    const personalWsId = createPersonal.json().id as string;

    const dirGetPersonal = await app.inject({
      method: 'GET',
      url: `/api/teams/${team.teamId}/workspaces/${personalWsId}`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(dirGetPersonal.statusCode, 404);
    const dirListWs = await app.inject({
      method: 'GET',
      url: `/api/teams/${team.teamId}/workspaces`,
      headers: authedHeaders(dirMaint),
    });
    assert.equal(
      dirListWs.json().workspaces.some((w: { id: string }) => w.id === personalWsId),
      false,
    );

    // 5. 调整团队工作空间入口顺序：[svc1, svc2]
    const reorderTeamWs = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${team.teamId}/workspaces/${teamWs.id}`,
      headers: authedHeaders(dirMaint),
      payload: {
        entries: [
          { entryId: svc1EntryId, note: '顺序1' },
          { entryId: svc2EntryId, note: '顺序2' },
        ],
      },
    });
    assert.equal(reorderTeamWs.statusCode, 200);
    assert.deepEqual(
      reorderTeamWs.json().entries.map((e: { entryId: string }) => e.entryId),
      [svc1EntryId, svc2EntryId],
    );

    // 6. 成员移出团队后，自动清理其个人工作空间，但完整保留团队共享工作空间
    assert.equal(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/teams/${team.teamId}/members/${memId}`,
          headers: authedHeaders(mgr),
        })
      ).statusCode,
      200,
    );
    const personalLeft = appDb.db
      .prepare('SELECT id FROM workspaces WHERE id = ?')
      .get(personalWsId);
    assert.equal(personalLeft, undefined);
    const teamWsStill = appDb.db.prepare('SELECT id FROM workspaces WHERE id = ?').get(teamWs.id);
    assert.ok(teamWsStill);
  } finally {
    await cleanup();
  }
});

test('Parameterized quick links: template security, registered host enforcement, encoding, cross-system workspace lookup, and permission isolation', async () => {
  const { app, appDb, createAndLoginUser, cleanup } = await setupEnv();
  try {
    const admin = await createAndLoginUser('ql_admin', '平台管理员', true, true);
    const mgr = await createAndLoginUser('ql_mgr', '团队负责人', false, true);
    const dirMaint = await createAndLoginUser('ql_dir', '目录维护者', false, true);
    const member = await createAndLoginUser('ql_mem', '受限成员', false, true);

    const team = (
      await app.inject({
        method: 'POST',
        url: '/api/admin/teams',
        headers: authedHeaders(admin),
        payload: { name: '联查研发组', slug: 'ql-team', initialManagerUserId: mgr.userId },
      })
    ).json() as { teamId: string; environments: Array<{ id: string; name: string }> };
    const prodEnv = team.environments.find((e) => e.name === '生产')!;

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${team.teamId}/members`,
          headers: authedHeaders(mgr),
          payload: { userId: dirMaint.userId, roles: ['directory_maintainer'] },
        })
      ).statusCode,
      200,
    );

    const svcOrders = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services`,
        headers: authedHeaders(dirMaint),
        payload: {
          name: '订单中心',
          groupName: '业务系统',
          envId: prodEnv.id,
          entryLabel: '主后台',
          entryUrl: 'https://orders.intra.example',
        },
      })
    ).json();
    const svcLog = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services`,
        headers: authedHeaders(dirMaint),
        payload: {
          name: '日志中心',
          groupName: '监控运维',
          envId: prodEnv.id,
          entryLabel: '日志检索',
          entryUrl: 'https://log.intra.example',
        },
      })
    ).json();
    const svcLedger = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services`,
        headers: authedHeaders(dirMaint),
        payload: {
          name: '核心账务',
          groupName: '业务系统',
          envId: prodEnv.id,
          entryLabel: '账务后台',
          entryUrl: 'https://ledger.intra.example',
        },
      })
    ).json();

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${team.teamId}/members`,
          headers: authedHeaders(mgr),
          payload: {
            userId: member.userId,
            roles: ['member'],
            serviceAccessMode: 'selected',
            serviceIds: [svcOrders.id, svcLog.id],
          },
        })
      ).statusCode,
      200,
    );

    // 1. 模板安全边界校验
    // 禁止动态主机占位符
    const dynHost = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
      headers: authedHeaders(dirMaint),
      payload: {
        label: '动态主机攻击',
        urlTemplate: 'https://{host}.intra.example/detail/{orderNo}',
      },
    });
    assert.equal(dynHost.statusCode, 400);
    assert.equal(dynHost.json().code, 'TEMPLATE_HOST_DYNAMIC_FORBIDDEN');

    // 禁止未在本团队登记的主机（即便域名符合 *.intra.example 通配符）
    const unregHost = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
      headers: authedHeaders(dirMaint),
      payload: {
        label: '未登记主机',
        urlTemplate: 'https://unknown.intra.example/detail/{orderNo}',
      },
    });
    assert.equal(unregHost.statusCode, 400);
    assert.equal(unregHost.json().code, 'TEMPLATE_HOST_NOT_REGISTERED');

    // 禁止将敏感字段（token / password / api_key）作为模板占位符或查询键
    for (const badTpl of [
      'https://orders.intra.example/auth?token={token}',
      'https://orders.intra.example/auth?x={password}',
      'https://orders.intra.example/api?api_key={orderNo}',
    ]) {
      const badRes = await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
        headers: authedHeaders(dirMaint),
        payload: { label: '敏感参数', urlTemplate: badTpl },
      });
      assert.equal(badRes.statusCode, 400, badTpl);
      assert.equal(badRes.json().code, 'TEMPLATE_SENSITIVE_PARAM_FORBIDDEN');
    }

    // 禁止无占位符静态链接
    const noPlaceholder = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
      headers: authedHeaders(dirMaint),
      payload: { label: '无参数', urlTemplate: 'https://orders.intra.example/static' },
    });
    assert.equal(noPlaceholder.statusCode, 400);
    assert.equal(noPlaceholder.json().code, 'TEMPLATE_NO_PLACEHOLDER');

    // 普通成员不可新增快捷模板（403）
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
          headers: authedHeaders(member),
          payload: {
            label: '越权新增',
            urlTemplate: 'https://orders.intra.example/detail/{orderNo}',
          },
        })
      ).statusCode,
      403,
    );

    // 2. 正常创建多个同参数快捷入口（跨本团队已登记主机）
    const qlOrderDetail = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
        headers: authedHeaders(dirMaint),
        payload: {
          envId: prodEnv.id,
          label: '订单详情',
          urlTemplate: 'https://orders.intra.example/detail/{orderNo}',
        },
      })
    ).json();
    assert.equal(qlOrderDetail.params[0].name, 'orderNo');
    assert.equal(qlOrderDetail.params[0].label, '订单号');

    const qlOrderLog = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services/${svcOrders.id}/quick-links`,
        headers: authedHeaders(dirMaint),
        payload: {
          envId: prodEnv.id,
          label: '查询日志',
          urlTemplate: 'https://log.intra.example/search?orderNo={orderNo}',
        },
      })
    ).json();

    const qlLedgerCheck = (
      await app.inject({
        method: 'POST',
        url: `/api/teams/${team.teamId}/services/${svcLedger.id}/quick-links`,
        headers: authedHeaders(dirMaint),
        payload: {
          envId: prodEnv.id,
          label: '对账核查',
          urlTemplate: 'https://ledger.intra.example/reconcile?orderNo={orderNo}',
        },
      })
    ).json();

    // 3. 安全参数编码、路径穿越防御与审计零参数明文
    const traversalRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/quick-links/${qlOrderDetail.id}/open`,
      headers: authedHeaders(member),
      payload: { params: { orderNo: '../admin' } },
    });
    assert.equal(traversalRes.statusCode, 400);
    assert.equal(traversalRes.json().code, 'INVALID_TEMPLATE_PATH_PARAM');

    const encodedOpen = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/quick-links/${qlOrderLog.id}/open`,
      headers: authedHeaders(member),
      payload: { params: { orderNo: 'ORD&admin=1#frag' } },
    });
    assert.equal(encodedOpen.statusCode, 200, encodedOpen.body);
    assert.equal(
      encodedOpen.json().url,
      'https://log.intra.example/search?orderNo=ORD%26admin%3D1%23frag',
    );
    // 审计日志仅记元数据，绝不写入用户输入的参数值
    const qlAudits = appDb.db
      .prepare("SELECT object_label FROM audit_events WHERE object_type = 'quick_link'")
      .all() as Array<{ object_label: string }>;
    for (const a of qlAudits) {
      assert.ok(!a.object_label.includes('ORD&admin=1'));
    }

    // 4. 权限隔离与工作空间跨系统联查
    // 受限成员直接打开无权服务（核心账务）的快捷入口必须返回 404
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/teams/${team.teamId}/quick-links/${qlLedgerCheck.id}/open`,
          headers: authedHeaders(member),
          payload: { params: { orderNo: '202612250001' } },
        })
      ).statusCode,
      404,
    );

    // 团队共享工作空间绑定 3 个联查模板（含受限服务核心账务的模板）
    const wsRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces`,
      headers: authedHeaders(dirMaint),
      payload: {
        scope: 'team',
        name: '交易联查工作空间',
        envId: prodEnv.id,
        entries: [{ entryId: svcOrders.environments[0].entries[0].id }],
        quickLinkIds: [qlOrderDetail.id, qlOrderLog.id, qlLedgerCheck.id],
      },
    });
    assert.equal(wsRes.statusCode, 200, wsRes.body);
    const wsId = wsRes.json().id as string;
    assert.equal(wsRes.json().quickLinks.length, 3);

    // 目录维护者联查得到全部 3 条渲染链接
    const dirLookup = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces/${wsId}/open-quick-links`,
      headers: authedHeaders(dirMaint),
      payload: { params: { orderNo: '202612250001' } },
    });
    assert.equal(dirLookup.statusCode, 200, dirLookup.body);
    assert.deepEqual(
      dirLookup.json().items.map((x: { url: string }) => x.url),
      [
        'https://orders.intra.example/detail/202612250001',
        'https://log.intra.example/search?orderNo=202612250001',
        'https://ledger.intra.example/reconcile?orderNo=202612250001',
      ],
    );

    // 受限成员联查自动过滤核心账务，仅返回有权访问的 2 条链接，绝不泄露 ledger.intra.example
    const memLookup = await app.inject({
      method: 'POST',
      url: `/api/teams/${team.teamId}/workspaces/${wsId}/open-quick-links`,
      headers: authedHeaders(member),
      payload: { params: { orderNo: '202612250001' } },
    });
    assert.equal(memLookup.statusCode, 200, memLookup.body);
    assert.deepEqual(
      memLookup.json().items.map((x: { url: string }) => x.url),
      [
        'https://orders.intra.example/detail/202612250001',
        'https://log.intra.example/search?orderNo=202612250001',
      ],
    );
    assert.ok(!memLookup.body.includes('ledger.intra.example'));
  } finally {
    await cleanup();
  }
});
