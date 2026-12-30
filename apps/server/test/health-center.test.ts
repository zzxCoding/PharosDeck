import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  generateId,
  generateMasterKeyMaterial,
  hashPassword,
  MasterKeyRing,
} from '../src/crypto/index.js';
import { AppDatabase, backfillProbeRollups } from '../src/db/database.js';
import { EntryMonitor } from '../src/modules/catalog/entry-monitor.js';
import { OpsService } from '../src/modules/ops/backup.service.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const arr = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const item of arr) {
    const part = item.split(';')[0];
    if (part?.startsWith('sr_session=')) return part;
  }
  return '';
}

async function setupEnv(t: test.TestContext) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-health-center-'));
  const dbPath = path.join(tmpDir, 'sr.db');
  const mk = generateMasterKeyMaterial('mk_health');
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
  const { appDb } = AppDatabase.initializeNew(dbPath, keyRing);
  const config = loadConfig({
    dbPath,
    backupDir: path.join(tmpDir, 'backups'),
    faviconDir: path.join(tmpDir, 'favicons'),
    allowedHostPatterns: ['*.intra.example', '10.0.0.*'],
    allowHttpForAllowedHosts: true,
    allowProbeExternalHosts: false,
    fastKdfForTests: true,
    requireStepUpForReveal: false,
    requireTotpForSensitiveActions: false,
  });

  const { app, services } = await createApp({ config, appDb, keyRing });
  t.after(async () => {
    await app.close();
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const admin = services.identity.createPlatformUser(
    { username: 'admin', displayName: '系统管理员', jobTitle: 'SRE', isPlatformAdmin: true },
    { userId: null, displayName: 'init' },
    generateId('req'),
  );
  const passHash = await hashPassword('AdminPass#2026!', true);
  appDb.db
    .prepare("UPDATE users SET password_hash = ?, status = 'active' WHERE id = ?")
    .run(passHash, admin.user.id);

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'AdminPass#2026!' },
  });
  assert.equal(loginRes.statusCode, 200);
  let adminCookie = extractCookie(loginRes.headers['set-cookie']);
  let adminCsrf = loginRes.json().csrfToken as string;
  const stepUpRes = await app.inject({
    method: 'POST',
    url: '/api/session/verify',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { password: 'AdminPass#2026!' },
  });
  assert.equal(stepUpRes.statusCode, 200, stepUpRes.body);
  adminCookie = extractCookie(stepUpRes.headers['set-cookie']) || adminCookie;
  adminCsrf = (stepUpRes.json().csrfToken as string) || adminCsrf;

  // 创建团队与两个服务
  const teamRes = await app.inject({
    method: 'POST',
    url: '/api/admin/teams',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { name: '核心交易组', slug: 'core-trade', initialManagerUserId: admin.user.id },
  });
  assert.equal(teamRes.statusCode, 200, teamRes.body);
  const teamId = (teamRes.json().teamId ?? teamRes.json().id) as string;

  const envRes = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/environments`,
    headers: { cookie: adminCookie },
  });
  const envs = envRes.json().environments as Array<{ id: string; name: string; isProduction: boolean }>;
  const prodEnv = envs.find((e) => e.isProduction) ?? envs[0]!;

  const svcARes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/services`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      name: '订单中心',
      groupName: '业务系统',
      envId: prodEnv.id,
      entryLabel: '管理后台',
      entryUrl: 'https://orders.intra.example/',
    },
  });
  assert.equal(svcARes.statusCode, 200, svcARes.body);
  const svcA = svcARes.json();
  const entryAId = svcA.environments[0].entries[0].id as string;

  const svcBRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/services`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      name: '清结算引擎',
      groupName: '业务系统',
      envId: prodEnv.id,
      entryLabel: '控制台',
      entryUrl: 'https://clearing.intra.example/',
    },
  });
  assert.equal(svcBRes.statusCode, 200, svcBRes.body);
  const svcB = svcBRes.json();
  const entryBId = svcB.environments[0].entries[0].id as string;

  // 创建受限成员（仅可看服务 A，不可看服务 B）
  const createUserRes = await app.inject({
    method: 'POST',
    url: '/api/admin/users',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { username: 'dev_only_a', displayName: '受限研发', jobTitle: '研发工程师' },
  });
  const limitedUserId = createUserRes.json().user.id as string;
  const limitedCode = createUserRes.json().activationCode as string;
  await app.inject({
    method: 'POST',
    url: '/api/auth/activate',
    payload: { username: 'dev_only_a', activationCode: limitedCode, password: 'MemberPass#2026!' },
  });
  const addMemRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/members`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      userId: limitedUserId,
      roles: ['member'],
      serviceAccessMode: 'selected',
      serviceIds: [svcA.id],
    },
  });
  assert.equal(addMemRes.statusCode, 200, addMemRes.body);

  const memLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'dev_only_a', password: 'MemberPass#2026!' },
  });
  const memberCookie = extractCookie(memLogin.headers['set-cookie']);
  const memberCsrf = memLogin.json().csrfToken as string;

  return {
    app,
    services,
    appDb,
    config,
    keyRing,
    mk,
    teamId,
    prodEnvId: prodEnv.id,
    envs,
    svcAId: svcA.id as string,
    entryAId,
    svcBId: svcB.id as string,
    entryBId,
    limitedUserId,
    limitedMembershipId: addMemRes.json().membershipId as string,
    adminCookie,
    adminCsrf,
    memberCookie,
    memberCsrf,
  };
}

test('智能故障状态机：连续失败防抖动、持续故障合并、连续恢复自动结单与通知', async (t) => {
  const env = await setupEnv(t);
  const { app, services, teamId, svcAId, entryAId, adminCookie } = env;
  const base = Date.now() - 600_000;

  // 先记 2 次正常探测建立基准
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'reachable',
    httpStatus: 200,
    latencyMs: 32,
    checkedAt: base,
  });
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'reachable',
    httpStatus: 200,
    latencyMs: 40,
    checkedAt: base + 60_000,
  });

  // 第 1 次、第 2 次失败：仅进入复测观察中（degraded），不创建故障、不发告警通知
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'timeout',
    httpStatus: null,
    latencyMs: 5000,
    checkedAt: base + 120_000,
    errorMessage: '请求超时（5 秒内未收到响应）',
  });
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'http_error',
    httpStatus: 503,
    latencyMs: 120,
    checkedAt: base + 180_000,
    errorMessage: 'HTTP 503 响应异常',
  });

  const detailMid = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/services/${svcAId}/health?entryId=${entryAId}&window=24h`,
    headers: { cookie: adminCookie },
  });
  assert.equal(detailMid.statusCode, 200);
  assert.equal(detailMid.json().summary.phase, 'degraded');
  assert.equal(detailMid.json().summary.consecutiveFailures, 2);
  assert.equal(detailMid.json().activeIncident, null);

  const notifsMid = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/notifications`,
    headers: { cookie: adminCookie },
  });
  assert.equal(notifsMid.json().notifications.length, 0);

  // 第 3 次失败：达到默认阈值 3，创建故障事件并发送 1 条站内告警通知
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'http_error',
    httpStatus: 503,
    latencyMs: 95,
    checkedAt: base + 240_000,
    errorMessage: 'HTTP 503 响应异常',
  });
  // 第 4、5 次持续失败：合并进同一故障，不重复建单、不刷屏通知
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'unreachable',
    httpStatus: null,
    latencyMs: 80,
    checkedAt: base + 300_000,
    errorMessage: '无法连接目标主机（ECONNREFUSED）',
  });
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'unreachable',
    httpStatus: null,
    latencyMs: 70,
    checkedAt: base + 360_000,
    errorMessage: '无法连接目标主机（ECONNREFUSED）',
  });

  const incListRes = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?status=active`,
    headers: { cookie: adminCookie },
  });
  const activeIncidents = incListRes.json().incidents;
  assert.equal(activeIncidents.length, 1);
  assert.equal(activeIncidents[0].status, 'open');
  assert.equal(activeIncidents[0].failureCount, 5);
  assert.equal(activeIncidents[0].startedAt, base + 120_000);
  assert.match(activeIncidents[0].lastError, /ECONNREFUSED/);

  const notifsAfterOpen = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/notifications`,
    headers: { cookie: adminCookie },
  });
  assert.equal(notifsAfterOpen.json().notifications.length, 1);
  assert.equal(notifsAfterOpen.json().notifications[0].kind, 'incident_opened');

  // 第 1 次恢复探测：尚未达到连续 2 次恢复阈值，故障保持打开
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'reachable',
    httpStatus: 200,
    latencyMs: 36,
    checkedAt: base + 420_000,
  });
  const detailHalfRecover = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/services/${svcAId}/health?entryId=${entryAId}&window=24h`,
    headers: { cookie: adminCookie },
  });
  assert.equal(detailHalfRecover.json().summary.phase, 'degraded');
  assert.ok(detailHalfRecover.json().activeIncident);

  // 第 2 次连续恢复探测：自动结单并发送恢复通知
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'reachable',
    httpStatus: 200,
    latencyMs: 34,
    checkedAt: base + 480_000,
  });
  const detailRecovered = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/services/${svcAId}/health?entryId=${entryAId}&window=24h`,
    headers: { cookie: adminCookie },
  });
  assert.equal(detailRecovered.json().summary.phase, 'healthy');
  assert.equal(detailRecovered.json().activeIncident, null);
  assert.equal(detailRecovered.json().recentIncidents[0].status, 'resolved');
  assert.equal(detailRecovered.json().recentIncidents[0].durationMs, 360_000);
  assert.ok(detailRecovered.json().summary.uptime24h > 0 && detailRecovered.json().summary.uptime24h < 100);
  assert.equal(detailRecovered.json().heartbeatSlots.length, 30);
  assert.ok(detailRecovered.json().latencySeries.length >= 9);

  const notifsAfterRecover = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/notifications`,
    headers: { cookie: adminCookie },
  });
  assert.equal(notifsAfterRecover.json().notifications.length, 2);
  assert.equal(notifsAfterRecover.json().notifications[0].kind, 'incident_recovered');
});

test('计划维护窗口：维护期间显示维护中、暂停故障通知且不惩罚可用率，提前结束后恢复告警', async (t) => {
  const env = await setupEnv(t);
  const { app, services, teamId, prodEnvId, svcAId, entryAId, adminCookie, adminCsrf } = env;
  const now = Date.now();

  const createMw = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/maintenances`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      title: '订单中心夜间发版',
      scopeType: 'services',
      serviceIds: [svcAId],
      envId: prodEnvId,
      startAt: now - 60_000,
      endAt: now + 3_600_000,
      pauseNotifications: true,
    },
  });
  assert.equal(createMw.statusCode, 200, createMw.body);
  const mwId = createMw.json().id as string;
  assert.equal(createMw.json().status, 'active');

  // 维护期间连续 4 次失败 -> 不建新故障、不发告警通知、状态为 maintenance
  for (let i = 0; i < 4; i++) {
    services.health.recordProbeResult(teamId, entryAId, {
      state: 'unreachable',
      httpStatus: null,
      latencyMs: 20,
      checkedAt: now + i * 1000,
      errorMessage: '维护重启中',
    });
  }

  const detailMaint = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/services/${svcAId}/health?entryId=${entryAId}&window=24h`,
    headers: { cookie: adminCookie },
  });
  assert.equal(detailMaint.json().summary.phase, 'maintenance');
  assert.equal(detailMaint.json().activeIncident, null);
  assert.equal(detailMaint.json().summary.uptime24h, null); // 维护期探测不惩罚可用率

  const notifsMaint = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/notifications`,
    headers: { cookie: adminCookie },
  });
  assert.equal(notifsMaint.json().notifications.length, 0);

  // 提前结束维护窗口后，继续故障即正常建单告警
  const finishRes = await app.inject({
    method: 'PATCH',
    url: `/api/teams/${teamId}/maintenances/${mwId}`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { action: 'finish_now' },
  });
  assert.equal(finishRes.statusCode, 200);
  assert.equal(finishRes.json().status, 'completed');

  services.health.recordProbeResult(teamId, entryAId, {
    state: 'http_error',
    httpStatus: 502,
    latencyMs: 50,
    checkedAt: Date.now() + 2000,
    errorMessage: 'HTTP 502 响应异常',
  });

  const activeInc = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?status=active`,
    headers: { cookie: adminCookie },
  });
  assert.equal(activeInc.json().incidents.length, 1);
});

test('故障认领/处理记录、成员服务隔离、证书到期去重提醒与 Webhook SSRF 安全策略', async (t) => {
  const env = await setupEnv(t);
  const {
    app,
    services,
    appDb,
    teamId,
    svcAId,
    entryAId,
    svcBId,
    entryBId,
    adminCookie,
    adminCsrf,
    memberCookie,
    memberCsrf,
  } = env;
  const now = Date.now();

  // 服务 A 与服务 B 均触发故障，服务 A 附带 5 天到期证书
  for (let i = 0; i < 3; i++) {
    services.health.recordProbeResult(teamId, entryAId, {
      state: 'http_error',
      httpStatus: 500,
      latencyMs: 45,
      checkedAt: now - 10_000 + i * 1000,
      certExpiresAt: now + 5 * 86_400_000,
      certDaysRemaining: 5,
      errorMessage: 'HTTP 500 响应异常',
    });
    services.health.recordProbeResult(teamId, entryBId, {
      state: 'timeout',
      httpStatus: null,
      latencyMs: 5000,
      checkedAt: now - 10_000 + i * 1000,
      errorMessage: '请求超时（5 秒内未收到响应）',
    });
  }

  // 证书提醒每日去重：3 次探测内最多产生 1 条 cert_expiring 通知
  const adminNotifs = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/notifications`,
    headers: { cookie: adminCookie },
  });
  const certNotifs = adminNotifs
    .json()
    .notifications.filter((n: { kind: string }) => n.kind === 'cert_expiring');
  assert.equal(certNotifs.length, 1);

  // 受限成员仅能看到服务 A 的故障和健康数据，无法看到或访问服务 B
  const memIncList = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents`,
    headers: { cookie: memberCookie },
  });
  assert.equal(memIncList.statusCode, 200);
  const memIncs = memIncList.json().incidents as Array<{ id: string; serviceId: string }>;
  assert.equal(memIncs.length, 1);
  assert.equal(memIncs[0]!.serviceId, svcAId);

  const allAdminIncs = (
    await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/incidents`,
      headers: { cookie: adminCookie },
    })
  ).json().incidents as Array<{ id: string; serviceId: string }>;
  const incB = allAdminIncs.find((x) => x.serviceId === svcBId)!;
  const incA = allAdminIncs.find((x) => x.serviceId === svcAId)!;

  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamId}/incidents/${incB.id}`,
        headers: { cookie: memberCookie },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamId}/services/${svcBId}/health`,
        headers: { cookie: memberCookie },
      })
    ).statusCode,
    404,
  );

  // 受限成员可认领自己可见的服务 A 故障、添加排查进展并作为认领人手动恢复
  const claimRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/incidents/${incA.id}/claim`,
    headers: { cookie: memberCookie, 'x-csrf-token': memberCsrf },
    payload: { note: '正在检查网关日志' },
  });
  assert.equal(claimRes.statusCode, 200, claimRes.body);
  assert.equal(claimRes.json().status, 'acknowledged');
  assert.equal(claimRes.json().claimedByName, '受限研发');

  const noteRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/incidents/${incA.id}/notes`,
    headers: { cookie: memberCookie, 'x-csrf-token': memberCsrf },
    payload: { message: '已定位到上游连接池耗尽，正在重启实例' },
  });
  assert.equal(noteRes.statusCode, 200);
  assert.equal(noteRes.json().updates.length, 3); // detected + claimed + note

  const resolveRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/incidents/${incA.id}/resolve`,
    headers: { cookie: memberCookie, 'x-csrf-token': memberCsrf },
    payload: { resolutionSummary: '实例重启完成，验证恢复' },
  });
  assert.equal(resolveRes.statusCode, 200);
  assert.equal(resolveRes.json().status, 'resolved');
  assert.equal(resolveRes.json().resolutionSummary, '实例重启完成，验证恢复');

  // Webhook SSRF 防护与签名密钥加密落盘验证
  const metaWebhook = await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      enabled: false,
      intervalMinutes: 5,
      failureThreshold: 3,
      recoveryThreshold: 2,
      certExpiryWarnDays: 14,
      webhookEnabled: true,
      webhookUrl: 'http://169.254.169.254/latest/meta-data/',
      webhookFormat: 'generic',
    },
  });
  assert.equal(metaWebhook.statusCode, 400);
  assert.equal(metaWebhook.json().code, 'WEBHOOK_HOST_FORBIDDEN');

  const credWebhook = await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      enabled: false,
      intervalMinutes: 5,
      failureThreshold: 3,
      recoveryThreshold: 2,
      certExpiryWarnDays: 14,
      webhookEnabled: true,
      webhookUrl: 'https://user:pass@10.0.0.10/hook',
      webhookFormat: 'generic',
    },
  });
  assert.equal(credWebhook.statusCode, 400);
  assert.equal(credWebhook.json().code, 'WEBHOOK_CREDENTIALS_FORBIDDEN');

  const saveWebhook = await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      enabled: false,
      intervalMinutes: 5,
      failureThreshold: 4,
      recoveryThreshold: 2,
      certExpiryWarnDays: 21,
      webhookEnabled: true,
      webhookUrl: 'https://10.0.0.10/alert-hook',
      webhookFormat: 'wecom',
      webhookSecret: 'SUPER-SECRET-HOOK-KEY-99',
    },
  });
  assert.equal(saveWebhook.statusCode, 200, saveWebhook.body);
  assert.equal(saveWebhook.json().policy.hasWebhookSecret, true);
  assert.equal(saveWebhook.json().policy.webhookSecret, undefined);
  assert.equal(saveWebhook.body.includes('SUPER-SECRET-HOOK-KEY-99'), false);

  // 数据库中的 platform_settings 也必须加密保存，不落盘明文密钥
  const rawSetting = appDb.db
    .prepare('SELECT value_json FROM platform_settings WHERE key = ?')
    .get(`entry_monitor:${teamId}`) as { value_json: string };
  assert.equal(rawSetting.value_json.includes('SUPER-SECRET-HOOK-KEY-99'), false);
  assert.ok(rawSetting.value_json.includes('webhookSecretEnvelope'));
});

test('审查回归：探测去重、停用拦旧任务、改址结单、维护窗口权限剥离、SQL分页、二次验证、主密钥换代、工作空间环境约束与MCP重检', async (t) => {
  const env = await setupEnv(t);
  const {
    app,
    services,
    appDb,
    config,
    mk,
    teamId,
    prodEnvId,
    envs,
    svcAId,
    entryAId,
    svcBId,
    entryBId,
    limitedMembershipId,
    adminCookie,
    adminCsrf,
    memberCookie,
  } = env;

  // --- 1. P1-03：成员服务授权必须通过近期二次验证（428 -> verify -> 200） ---
  appDb.db.prepare('UPDATE sessions SET verified_until = NULL').run();
  const noStepUpRes = await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/members/${limitedMembershipId}/service-access`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { mode: 'selected', serviceIds: [svcAId] },
  });
  assert.equal(noStepUpRes.statusCode, 428);
  assert.equal(noStepUpRes.json().code, 'STEP_UP_REQUIRED');

  const reVerify = await app.inject({
    method: 'POST',
    url: '/api/session/verify',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { password: 'AdminPass#2026!' },
  });
  assert.equal(reVerify.statusCode, 200);
  const freshAdminCookie = extractCookie(reVerify.headers['set-cookie']) || adminCookie;
  const freshAdminCsrf = (reVerify.json().csrfToken as string) || adminCsrf;

  const withStepUpRes = await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/members/${limitedMembershipId}/service-access`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: { mode: 'selected', serviceIds: [svcAId] },
  });
  assert.equal(withStepUpRes.statusCode, 200);

  // --- 2. P1-05 & P2-04：并发探测共享一次物理结果不重复计数；停用监控后旧计划结果不落库 ---
  let resolveSlowProbe!: () => void;
  let probeCalls = 0;
  const controlledChecker = {
    async check() {
      probeCalls++;
      await new Promise<void>((r) => {
        resolveSlowProbe = r;
      });
      return {
        state: 'http_error' as const,
        httpStatus: 503,
        latencyMs: 60,
        checkedAt: Date.now(),
        errorMessage: 'HTTP 503 响应异常',
      };
    },
  };
  const dedupMonitor = new EntryMonitor(appDb, config, controlledChecker, services.health);
  const targetA = { id: entryAId, url: 'https://orders.intra.example/' };
  const p1 = dedupMonitor.check(teamId, targetA);
  const p2 = dedupMonitor.check(teamId, targetA);
  const p3 = dedupMonitor.check(teamId, targetA);
  resolveSlowProbe();
  await Promise.all([p1, p2, p3]);
  assert.equal(probeCalls, 1, '并发 3 次对同一入口检测仅应执行 1 次物理探测');
  const stAfterConcurrent = appDb.db
    .prepare('SELECT consecutive_failures, active_incident_id FROM entry_health_states WHERE entry_id = ?')
    .get(entryAId) as { consecutive_failures: number; active_incident_id: string | null };
  assert.equal(stAfterConcurrent.consecutive_failures, 1, '3 个并发调用只记 1 次失败，不应误触 3 次告警');
  assert.equal(stAfterConcurrent.active_incident_id, null);

  // P2-04：后台定时任务执行中若被管理员停用监控，晚返回的探测结果不得写入健康历史
  dedupMonitor.configure(teamId, { enabled: true, intervalMinutes: 5 });
  const beforeHistCount = (
    appDb.db.prepare('SELECT COUNT(*) AS c FROM entry_probe_history WHERE entry_id = ?').get(entryAId) as { c: number }
  ).c;
  const activeScheduleRef = (dedupMonitor as unknown as { teams: Map<string, unknown> }).teams.get(teamId);
  const staleTask = dedupMonitor.check(teamId, targetA, activeScheduleRef as never, true);
  dedupMonitor.configure(teamId, { enabled: false, intervalMinutes: 5 });
  resolveSlowProbe();
  await staleTask;
  const afterHistCount = (
    appDb.db.prepare('SELECT COUNT(*) AS c FROM entry_probe_history WHERE entry_id = ?').get(entryAId) as { c: number }
  ).c;
  assert.equal(afterHistCount, beforeHistCount, '停用监控后旧调度返回的结果不得写入健康历史');
  dedupMonitor.stop();

  // --- 3. 分层小时/日聚合表增量更新校验 ---
  const hourlyCount = (
    appDb.db.prepare('SELECT total_checks, failed_checks FROM entry_probe_hourly WHERE entry_id = ?').get(entryAId) as
      | { total_checks: number; failed_checks: number }
      | undefined
  );
  assert.ok(hourlyCount && hourlyCount.total_checks === 1 && hourlyCount.failed_checks === 1);
  const dailyCount = (
    appDb.db.prepare('SELECT total_checks, failed_checks FROM entry_probe_daily WHERE entry_id = ?').get(entryAId) as
      | { total_checks: number; failed_checks: number }
      | undefined
  );
  assert.ok(dailyCount && dailyCount.total_checks === 1 && dailyCount.failed_checks === 1);

  // --- 4. P2-03：入口改址自动关闭进行中的旧故障 ---
  for (let i = 0; i < 2; i++) {
    services.health.recordProbeResult(teamId, entryAId, {
      state: 'http_error',
      httpStatus: 503,
      latencyMs: 50,
      checkedAt: Date.now() + i * 10,
      errorMessage: 'HTTP 503 响应异常',
    });
  }
  const openBeforeUrlChange = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?status=active&serviceId=${svcAId}`,
    headers: { cookie: freshAdminCookie },
  });
  assert.equal(openBeforeUrlChange.json().incidents.length, 1);

  const changeUrlRes = await app.inject({
    method: 'PATCH',
    url: `/api/entries/${entryAId}`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: { url: 'https://orders-v2.intra.example/' },
  });
  assert.equal(changeUrlRes.statusCode, 200, changeUrlRes.body);
  const openAfterUrlChange = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?status=active&serviceId=${svcAId}`,
    headers: { cookie: freshAdminCookie },
  });
  assert.equal(openAfterUrlChange.json().incidents.length, 0, '入口改址后旧故障应自动结单');
  const allIncA = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?serviceId=${svcAId}`,
    headers: { cookie: freshAdminCookie },
  });
  assert.match(allIncA.json().incidents[0].resolutionSummary, /入口地址变更/);

  // --- 5. P2-01：维护窗口服务范围权限过滤（详情与概览一致剥离不可见服务） ---
  const now = Date.now();
  // 维护窗口 1：同时包含可见服务 A 和隐藏服务 B
  const mwMixed = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/maintenances`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: {
      title: '跨服务联合维护',
      scopeType: 'services',
      serviceIds: [svcAId, svcBId],
      startAt: now - 60_000,
      endAt: now + 3_600_000,
    },
  });
  assert.equal(mwMixed.statusCode, 200);
  // 维护窗口 2：仅包含隐藏服务 B
  const mwHiddenOnly = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/maintenances`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: {
      title: '清结算专有维护',
      scopeType: 'services',
      serviceIds: [svcBId],
      startAt: now - 60_000,
      endAt: now + 3_600_000,
    },
  });
  assert.equal(mwHiddenOnly.statusCode, 200);

  const memDetailA = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/services/${svcAId}/health?entryId=${entryAId}&window=24h`,
    headers: { cookie: memberCookie },
  });
  assert.equal(memDetailA.statusCode, 200);
  assert.equal(memDetailA.json().activeMaintenances.length, 1);
  assert.deepEqual(
    memDetailA.json().activeMaintenances[0].serviceIds,
    [svcAId],
    '详情页维护窗口不得泄露成员无权访问的其他服务 ID',
  );
  const memOverview = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/health/overview`,
    headers: { cookie: memberCookie },
  });
  assert.equal(memOverview.json().activeMaintenances, 1, '概览只统计成员可见的维护窗口');
  const memMonitorSnap = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: memberCookie },
  });
  assert.equal(memMonitorSnap.json().activeMaintenanceCount, 1);

  // --- 6. P2-06：SQL 分页前过滤权限，25 条更新的隐藏故障不得挤掉 1 条较早的可见故障 ---
  const baseTs = Date.now() - 100_000;
  for (let i = 0; i < 25; i++) {
    appDb.db
      .prepare(
        `INSERT INTO health_incidents (
           id, team_id, service_id, service_env_id, entry_id, service_name_snapshot,
           env_name_snapshot, is_production_snapshot, entry_label_snapshot, entry_url_snapshot,
           status, trigger_state, last_error, failure_count, started_at, last_failed_at,
           resolved_at, duration_ms, resolution_summary, created_at, updated_at
         ) VALUES (?, ?, ?, 'se_dummy', ?, '清结算引擎', '生产', 1, '控制台', 'https://clearing.intra.example/',
                   'resolved', 'timeout', 'timeout', 3, ?, ?, ?, 1000, '', ?, ?)`,
      )
      .run(
        generateId('inc'),
        teamId,
        svcBId,
        entryBId,
        baseTs + 50_000 + i * 100,
        baseTs + 50_000 + i * 100,
        baseTs + 51_000 + i * 100,
        baseTs + 50_000 + i * 100,
        baseTs + 51_000 + i * 100,
      );
  }
  const memIncPaged = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?limit=10`,
    headers: { cookie: memberCookie },
  });
  assert.equal(memIncPaged.statusCode, 200);
  assert.ok(
    memIncPaged.json().incidents.some((inc: { serviceId: string }) => inc.serviceId === svcAId),
    '限制分页为 10 时，可见服务 A 的历史故障不得被 25 条更新的隐藏故障挤掉',
  );

  // --- 7. P2-05：工作空间绑定环境强约束（禁止绑定测试环境却混入生产入口，允许通用入口与混合模式） ---
  const testEnv = envs.find((e) => !e.isProduction && e.name === '测试') ?? envs.find((e) => !e.isProduction)!;
  const badBoundWs = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/workspaces`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: {
      scope: 'team',
      name: '测试排查空间',
      envId: testEnv.id,
      entries: [{ entryId: entryAId, note: '' }], // entryAId 属于生产环境！
    },
  });
  assert.equal(badBoundWs.statusCode, 400);
  assert.equal(badBoundWs.json().code, 'WORKSPACE_ENV_MISMATCH');

  const mixedWs = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/workspaces`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: {
      scope: 'team',
      name: '混合环境巡检',
      envId: null,
      entries: [{ entryId: entryAId, note: '' }],
    },
  });
  assert.equal(mixedWs.statusCode, 200, mixedWs.body);
  // 将已有含生产入口的混合工作空间直接改为绑定测试环境也必须被拒绝
  const badSwitchEnv = await app.inject({
    method: 'PATCH',
    url: `/api/teams/${teamId}/workspaces/${mixedWs.json().id}`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: { envId: testEnv.id },
  });
  assert.equal(badSwitchEnv.statusCode, 400);
  assert.equal(badSwitchEnv.json().code, 'WORKSPACE_ENV_MISMATCH');

  // --- 8. P1-02：主密钥换代必须校验并换代 Webhook 密钥，损坏时中止且不推进 master_key_id ---
  const saveWh = await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: {
      enabled: false,
      intervalMinutes: 5,
      failureThreshold: 3,
      recoveryThreshold: 2,
      certExpiryWarnDays: 14,
      webhookEnabled: true,
      webhookUrl: 'https://10.0.0.12/hook',
      webhookFormat: 'generic',
      webhookSecret: 'ROTATE-HOOK-SECRET-777',
    },
  });
  assert.equal(saveWh.statusCode, 200);

  const mkV2 = generateMasterKeyMaterial('mk_health_v2');
  const ringV2 = new MasterKeyRing(
    { id: mkV2.id, key: mkV2.key },
    [{ id: mk.id, key: mk.key }],
  );
  const rotOk = OpsService.rotateMasterKey(appDb, ringV2);
  assert.equal(rotOk.webhookSecretsRewrapped, 1);
  assert.equal(appDb.getInstallMeta()?.masterKeyId, 'mk_health_v2');

  // 篡改 Webhook 密文后尝试换代到 v3，必须失败且 install_meta 保持 mk_health_v2
  const rawWhRow = appDb.db
    .prepare('SELECT value_json FROM platform_settings WHERE key = ?')
    .get(`entry_monitor:${teamId}`) as { value_json: string };
  const tamperedObj = JSON.parse(rawWhRow.value_json);
  tamperedObj.webhookSecretEnvelope.ct = 'AAAA';
  appDb.db
    .prepare('UPDATE platform_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify(tamperedObj), `entry_monitor:${teamId}`);

  const mkV3 = generateMasterKeyMaterial('mk_health_v3');
  const ringV3 = new MasterKeyRing(
    { id: mkV3.id, key: mkV3.key },
    [{ id: mkV2.id, key: mkV2.key }],
  );
  assert.throws(
    () => OpsService.rotateMasterKey(appDb, ringV3),
    /Webhook 密钥换代失败.*尚有 1 条未完成/,
  );
  assert.equal(appDb.getInstallMeta()?.masterKeyId, 'mk_health_v2', '失败时绝不能把主密钥版本推进到 v3');

  // --- 9. P2-02：MCP 实时检测返回前重新核验成员服务权限，检测期间收紧权限后不泄露已撤销服务 ---
  // 先赋予 member 对 svcA 和 svcB 的访问权并签发 MCP 令牌
  await app.inject({
    method: 'PUT',
    url: `/api/teams/${teamId}/members/${limitedMembershipId}/service-access`,
    headers: { cookie: freshAdminCookie, 'x-csrf-token': freshAdminCsrf },
    payload: { mode: 'selected', serviceIds: [svcAId, svcBId] },
  });
  const mcpConn = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/mcp/connections`,
    headers: { cookie: memberCookie, 'x-csrf-token': (await app.inject({ method: 'GET', url: '/api/session', headers: { cookie: memberCookie } })).json().csrfToken },
    payload: {
      clientName: '状态重检测试客户端',
      allowedTools: ['check_service_status'],
      ttlHours: 4,
    },
  });
  assert.equal(mcpConn.statusCode, 200, mcpConn.body);
  const mcpToken = mcpConn.json().accessToken as string;

  // 在 checkEntryStatus 执行期间模拟管理员将 member 权限收窄回仅 svcA
  const origCheck = services.catalog.checkEntryStatus.bind(services.catalog);
  let narrowed = false;
  services.catalog.checkEntryStatus = async (ctxArg, tArg, eArg) => {
    const res = await origCheck(ctxArg, tArg, eArg);
    if (!narrowed) {
      narrowed = true;
      appDb.db
        .prepare('DELETE FROM member_service_access WHERE membership_id = ? AND team_id = ? AND service_id = ?')
        .run(limitedMembershipId, teamId, svcBId);
    }
    return res;
  };
  try {
    const mcpRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${mcpToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'check_service_status', arguments: { refresh: true } },
      },
    });
    assert.equal(mcpRes.statusCode, 200, mcpRes.body);
    const rawText = mcpRes.body.includes('data: ')
      ? mcpRes.body
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .join('')
      : mcpRes.body;
    const rpcBody = JSON.parse(rawText) as { result: { content: Array<{ text: string }> } };
    const parsedMcp = JSON.parse(rpcBody.result.content[0]!.text) as {
      entries: Array<{ serviceId: string }>;
    };
    assert.equal(parsedMcp.entries.length, 1);
    assert.ok(
      parsedMcp.entries.every((it) => it.serviceId === svcAId),
      'MCP 检测期间权限被收窄的 svcB 不得出现在最终返回结果中',
    );
  } finally {
    services.catalog.checkEntryStatus = origCheck;
  }
});

test('二轮复验回归：入口与联查环境漂移拦截、按桶幂等聚合回填、单入口健康缓存增量刷新', async (t) => {
  const env = await setupEnv(t);
  const {
    app,
    services,
    appDb,
    teamId,
    prodEnvId,
    envs,
    svcAId,
    entryAId,
    svcBId,
    entryBId,
    adminCookie,
    adminCsrf,
  } = env;

  const testEnv = envs.find((e) => !e.isProduction && e.name === '测试') ?? envs.find((e) => !e.isProduction)!;
  const generalEnv = envs.find((e) => e.name === '通用')!;

  // --- 1. P1：绑定测试环境的工作空间在入口/联查模板后续移入生产环境后，加载标记 envMismatch 且一键打开严禁放行 ---
  const testEntryRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/services/${svcAId}/entries`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      envId: testEnv.id,
      label: '测试后台',
      url: 'https://test-orders.intra.example/',
    },
  });
  assert.equal(testEntryRes.statusCode, 200, testEntryRes.body);
  const movedEntryId = (
    testEntryRes.json().environments as Array<{ envId: string; entries: Array<{ id: string }> }>
  ).find((e) => e.envId === testEnv.id)!.entries[0]!.id;

  const genEntryRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/services/${svcAId}/entries`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      envId: generalEnv.id,
      label: '通用文档',
      url: 'https://docs-orders.intra.example/',
    },
  });
  assert.equal(genEntryRes.statusCode, 200, genEntryRes.body);
  const generalEntryId = (
    genEntryRes.json().environments as Array<{ envId: string; entries: Array<{ id: string }> }>
  ).find((e) => e.envId === generalEnv.id)!.entries[0]!.id;

  const qlRes = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/services/${svcAId}/quick-links`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      envId: testEnv.id,
      label: '测试订单查询',
      urlTemplate: 'https://test-orders.intra.example/detail/{orderNo}',
      params: [{ name: 'orderNo', label: '订单号', placeholder: 'ORD001' }],
    },
  });
  assert.equal(qlRes.statusCode, 200, qlRes.body);
  const movedQlId = qlRes.json().id as string;

  const wsCreate = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/workspaces`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      scope: 'team',
      name: '测试环境联调空间',
      envId: testEnv.id,
      entries: [
        { entryId: movedEntryId, note: '' },
        { entryId: generalEntryId, note: '' },
      ],
      quickLinkIds: [movedQlId],
    },
  });
  assert.equal(wsCreate.statusCode, 200, wsCreate.body);
  const testWsId = wsCreate.json().id as string;

  const openSingle = () => app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/workspaces/${testWsId}/entries/${movedEntryId}/open`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
  });
  assert.equal((await openSingle()).statusCode, 200);

  // 后续把原本属于测试环境的入口与联查模板都移动到生产环境
  const moveEntry = await app.inject({
    method: 'PATCH',
    url: `/api/entries/${movedEntryId}`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { envId: prodEnvId },
  });
  assert.equal(moveEntry.statusCode, 200, moveEntry.body);

  const moveQl = await app.inject({
    method: 'PATCH',
    url: `/api/teams/${teamId}/quick-links/${movedQlId}`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { envId: prodEnvId },
  });
  assert.equal(moveQl.statusCode, 200, moveQl.body);

  // 模拟页面没有刷新，继续点击原来可用的单项。
  const stale = await openSingle();
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'WORKSPACE_ENV_MISMATCH');
  assert.equal(stale.json().url, undefined);

  // 加载工作空间时必须重新检查所属环境：标记 envMismatch 并准确统计 envMismatchCount
  const listWs = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/workspaces`,
    headers: { cookie: adminCookie },
  });
  assert.equal(listWs.statusCode, 200);
  const wsDto = (listWs.json().workspaces as Array<{
    id: string;
    envMismatchCount: number;
    health: { total: number };
    entries: Array<{ entryId: string; envMismatch: boolean; entry: { envName: string } }>;
    quickLinks: Array<{ id: string; envMismatch?: boolean }>;
  }>).find((w) => w.id === testWsId)!;
  assert.equal(wsDto.envMismatchCount, 2, '移入生产的 1 个入口 + 1 个联查模板应共标记 2 项环境变更');
  assert.equal(wsDto.health.total, 1, '健康统计只计入仍兼容的通用入口');
  assert.equal(wsDto.entries.find((e) => e.entryId === movedEntryId)?.envMismatch, true);
  assert.equal(wsDto.entries.find((e) => e.entryId === generalEntryId)?.envMismatch, false);
  assert.equal(wsDto.quickLinks.find((q) => q.id === movedQlId)?.envMismatch, true);

  // 一键打开工作空间：严格拦截已移入生产的入口，仅返回仍兼容的通用入口并回报跳过数量
  const openWs = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/workspaces/${testWsId}/open`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
  });
  assert.equal(openWs.statusCode, 200, openWs.body);
  assert.deepEqual(
    (openWs.json().entries as Array<{ entryId: string; envName: string }>).map((e) => e.entryId),
    [generalEntryId],
    '测试工作空间严禁返回后来移入生产的入口',
  );
  assert.equal(openWs.json().envMismatchSkippedCount, 1);

  // 一键联查快捷模板：同样拦截已移入生产的联查模板
  const openWsQls = await app.inject({
    method: 'POST',
    url: `/api/teams/${teamId}/workspaces/${testWsId}/open-quick-links`,
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: { quickLinkIds: [movedQlId], params: { orderNo: 'ORD-2026-001' } },
  });
  assert.equal(openWsQls.statusCode, 200, openWsQls.body);
  assert.equal(openWsQls.json().items.length, 0, '测试工作空间严禁打开已移入生产的联查模板');
  assert.equal(openWsQls.json().envMismatchSkippedCount, 1);

  // --- 2. P2：按 (entry_id, bucket) 幂等聚合回填（覆盖小时已有但日缺失、部分桶缺失、跨入口缺失与重复执行幂等） ---
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  const baseDay1 = Math.floor((Date.now() - 2 * dayMs) / dayMs) * dayMs;
  const bucket1 = baseDay1 + 2 * hourMs;
  const bucket2 = baseDay1 + 3 * hourMs;
  const baseDay2 = baseDay1 + dayMs;
  const bucket3 = baseDay2 + 1 * hourMs;

  const insertRaw = appDb.db.prepare(
    `INSERT INTO entry_probe_history (
       id, team_id, service_id, service_env_id, entry_id,
       state, http_status, latency_ms, error_message, in_maintenance, checked_at
     ) VALUES (?, ?, ?, 'se_bf', ?, ?, ?, ?, '', 0, ?)`,
  );
  // entryA 在 bucket1 有 2 条，在 bucket2 有 1 条失败；entryB 在 bucket3 有 2 条成功
  insertRaw.run(generateId('prb'), teamId, svcAId, entryAId, 'reachable', 200, 20, bucket1 + 1000);
  insertRaw.run(generateId('prb'), teamId, svcAId, entryAId, 'reachable', 200, 40, bucket1 + 2000);
  insertRaw.run(generateId('prb'), teamId, svcAId, entryAId, 'timeout', null, 5000, bucket2 + 1000);
  insertRaw.run(generateId('prb'), teamId, svcBId, entryBId, 'reachable', 200, 30, bucket3 + 1000);
  insertRaw.run(generateId('prb'), teamId, svcBId, entryBId, 'reachable', 200, 50, bucket3 + 2000);

  // 预先仅写入 entryA 的 bucket1 小时聚合（模拟部分聚合已存在、其余小时与每日聚合均缺失）
  appDb.db
    .prepare(
      `INSERT INTO entry_probe_hourly (
         entry_id, bucket_start, team_id, service_id,
         total_checks, up_checks, failed_checks, maint_checks, latency_sum, latency_count
       ) VALUES (?, ?, ?, ?, 9, 9, 0, 0, 180, 9)`,
    )
    .run(entryAId, bucket1, teamId, svcAId);

  const bf1 = backfillProbeRollups(appDb);
  assert.equal(bf1.hourlyInserted, 2, '应只补齐缺失的 entryA/bucket2 与 entryB/bucket3');
  assert.equal(bf1.dailyInserted, 2, '应补齐缺失的 entryA/day1 与 entryB/day2 每日聚合');

  // 原有 entryA/bucket1 不得被覆盖或翻倍
  const preservedHr = appDb.db
    .prepare('SELECT total_checks FROM entry_probe_hourly WHERE entry_id = ? AND bucket_start = ?')
    .get(entryAId, bucket1) as { total_checks: number };
  assert.equal(preservedHr.total_checks, 9);

  // 缺失桶与每日聚合数值精确一致
  const filledDayA = appDb.db
    .prepare('SELECT total_checks, up_checks, failed_checks, latency_sum, latency_count FROM entry_probe_daily WHERE entry_id = ? AND day_start = ?')
    .get(entryAId, baseDay1) as {
    total_checks: number;
    up_checks: number;
    failed_checks: number;
    latency_sum: number;
    latency_count: number;
  };
  assert.deepEqual(
    { ...filledDayA },
    {
      total_checks: 3,
      up_checks: 2,
      failed_checks: 1,
      latency_sum: 60,
      latency_count: 2,
    },
  );

  // 再次执行必须完全幂等（0 新增）
  const bf2 = backfillProbeRollups(appDb);
  assert.equal(bf2.hourlyInserted, 0);
  assert.equal(bf2.dailyInserted, 0);

  // --- 3. 性能优化回归：单条探测更新仅增量刷新对应入口缓存，不清空整个团队热缓存 ---
  const warmSnap1 = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: adminCookie },
  });
  assert.equal(warmSnap1.statusCode, 200);
  const cacheMap = (services.health as unknown as { teamCardsCache: Map<string, object> }).teamCardsCache;
  const cacheRefBefore = cacheMap.get(teamId);
  assert.ok(cacheRefBefore, '查询监控快照后团队健康缓存应已预热');

  const probeTs = Date.now();
  services.health.recordProbeResult(teamId, entryAId, {
    state: 'reachable',
    httpStatus: 200,
    latencyMs: 18,
    checkedAt: probeTs,
    errorMessage: '',
  });
  const cacheRefAfter = cacheMap.get(teamId);
  assert.strictEqual(
    cacheRefAfter,
    cacheRefBefore,
    '单条探测落库不应整队失效缓存，应原地增量刷新对应入口卡片',
  );
  const warmSnap2 = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/monitor`,
    headers: { cookie: adminCookie },
  });
  assert.equal(warmSnap2.statusCode, 200);
  assert.equal(warmSnap2.json().healthByEntry[entryAId].lastCheckedAt, probeTs);
  assert.equal(warmSnap2.json().healthByEntry[entryAId].phase, 'healthy');
});

test('可配置登录会话超时策略（含 0 禁用空闲注销、即时生效与持久化）与审计/故障真分页', async (t) => {
  const env = await setupEnv(t);
  const {
    app,
    appDb,
    teamId,
    svcAId,
    entryAId,
    svcBId,
    entryBId,
    adminCookie,
    adminCsrf,
    memberCookie,
  } = env;

  // 1. 默认会话策略应为 480 分钟空闲 / 168 小时最长 / 15 分钟二次验证窗口
  const initPolicy = await app.inject({
    method: 'GET',
    url: '/api/admin/session-policy',
    headers: { cookie: adminCookie },
  });
  assert.equal(initPolicy.statusCode, 200, initPolicy.body);
  assert.deepEqual(initPolicy.json(), {
    sessionIdleMinutes: 480,
    sessionMaxHours: 168,
    stepUpWindowMinutes: 15,
  });

  // 2. 非法数值校验（空闲 3 分钟既非 0 也低于 5 分钟，应拒绝）
  const badPolicy = await app.inject({
    method: 'PUT',
    url: '/api/admin/session-policy',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      sessionIdleMinutes: 3,
      sessionMaxHours: 168,
      stepUpWindowMinutes: 15,
    },
  });
  assert.equal(badPolicy.statusCode, 400);

  // 3. 修改会话策略设为不因空闲自动注销（sessionIdleMinutes = 0）+ 最长 30 天（720 小时）
  const updateNoIdle = await app.inject({
    method: 'PUT',
    url: '/api/admin/session-policy',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      sessionIdleMinutes: 0,
      sessionMaxHours: 720,
      stepUpWindowMinutes: 30,
    },
  });
  assert.equal(updateNoIdle.statusCode, 200, updateNoIdle.body);
  assert.equal(updateNoIdle.json().sessionIdleMinutes, 0);
  assert.equal(updateNoIdle.json().sessionMaxHours, 720);

  // 将 member 的 last_seen_at 拨回 20 小时前：空闲不限时会话仍应保持有效
  const twentyHoursAgo = Date.now() - 20 * 3_600_000;
  appDb.db
    .prepare('UPDATE sessions SET last_seen_at = ? WHERE revoked_at IS NULL')
    .run(twentyHoursAgo);
  const stillValid = await app.inject({
    method: 'GET',
    url: '/api/session',
    headers: { cookie: memberCookie },
  });
  assert.equal(stillValid.statusCode, 200);
  assert.equal(stillValid.json().authenticated, true, 'sessionIdleMinutes=0 时长时间空闲不应自动注销');

  // 切回 10 分钟空闲超时并把 last_seen_at 拨回 20 分钟前：应立即触发空闲注销
  const updateShortIdle = await app.inject({
    method: 'PUT',
    url: '/api/admin/session-policy',
    headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
    payload: {
      sessionIdleMinutes: 10,
      sessionMaxHours: 24,
      stepUpWindowMinutes: 10,
    },
  });
  assert.equal(updateShortIdle.statusCode, 200, updateShortIdle.body);
  const twentyMinAgo = Date.now() - 20 * 60_000;
  const memberUserId = stillValid.json().user.id as string;
  appDb.db
    .prepare('UPDATE sessions SET last_seen_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(twentyMinAgo, memberUserId);
  const idleExpired = await app.inject({
    method: 'GET',
    url: '/api/session',
    headers: { cookie: memberCookie },
  });
  assert.equal(idleExpired.statusCode, 200);
  assert.equal(idleExpired.json().authenticated, false, '超过配置的 10 分钟空闲上限应自动注销');

  // 4. 服务端审计与故障真分页：验证 limit/offset/total 无重叠且尊重权限过滤
  const baseTs = Date.now() - 50_000;
  for (let i = 0; i < 5; i++) {
    appDb.db
      .prepare(
        `INSERT INTO health_incidents (
           id, team_id, service_id, service_env_id, entry_id, service_name_snapshot,
           env_name_snapshot, is_production_snapshot, entry_label_snapshot, entry_url_snapshot,
           status, trigger_state, last_error, failure_count, started_at, last_failed_at,
           resolved_at, duration_ms, resolution_summary, created_at, updated_at
         ) VALUES (?, ?, ?, 'se_pg', ?, '订单中心', '生产', 1, '主入口', 'https://orders.intra.example/',
                   'resolved', 'timeout', 'timeout', 3, ?, ?, ?, 1000, '', ?, ?)`,
      )
      .run(
        generateId('inc'),
        teamId,
        svcAId,
        entryAId,
        baseTs + i * 1000,
        baseTs + i * 1000,
        baseTs + i * 1000 + 500,
        baseTs + i * 1000,
        baseTs + i * 1000 + 500,
      );
  }
  // 额外插入 2 条 svcB 的故障，管理员可见共 7 条
  for (let i = 0; i < 2; i++) {
    appDb.db
      .prepare(
        `INSERT INTO health_incidents (
           id, team_id, service_id, service_env_id, entry_id, service_name_snapshot,
           env_name_snapshot, is_production_snapshot, entry_label_snapshot, entry_url_snapshot,
           status, trigger_state, last_error, failure_count, started_at, last_failed_at,
           resolved_at, duration_ms, resolution_summary, created_at, updated_at
         ) VALUES (?, ?, ?, 'se_pg2', ?, '清结算引擎', '生产', 1, '控制台', 'https://clearing.intra.example/',
                   'resolved', 'timeout', 'timeout', 3, ?, ?, ?, 1000, '', ?, ?)`,
      )
      .run(
        generateId('inc'),
        teamId,
        svcBId,
        entryBId,
        baseTs + 10_000 + i * 1000,
        baseTs + 10_000 + i * 1000,
        baseTs + 10_000 + i * 1000 + 500,
        baseTs + 10_000 + i * 1000,
        baseTs + 10_000 + i * 1000 + 500,
      );
  }

  const incP1 = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?limit=3&offset=0`,
    headers: { cookie: adminCookie },
  });
  const incP2 = await app.inject({
    method: 'GET',
    url: `/api/teams/${teamId}/incidents?limit=3&offset=3`,
    headers: { cookie: adminCookie },
  });
  assert.equal(incP1.statusCode, 200);
  assert.equal(incP1.json().total, 7);
  assert.equal(incP1.json().incidents.length, 3);
  assert.equal(incP2.json().total, 7);
  assert.equal(incP2.json().incidents.length, 3);
  const p1Ids = new Set((incP1.json().incidents as Array<{ id: string }>).map((x) => x.id));
  for (const row of incP2.json().incidents as Array<{ id: string }>) {
    assert.equal(p1Ids.has(row.id), false, '故障分页第 1 页与第 2 页不得出现重复记录');
  }

  // 系统审计分页校验
  const sysAudP1 = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=1&offset=0',
    headers: { cookie: adminCookie },
  });
  const sysAudP2 = await app.inject({
    method: 'GET',
    url: '/api/admin/audit?limit=1&offset=1',
    headers: { cookie: adminCookie },
  });
  assert.equal(sysAudP1.statusCode, 200);
  assert.ok(sysAudP1.json().total >= 2, '系统审计总数应包含会话策略变更等事件');
  assert.equal(sysAudP1.json().events.length, 1);
  assert.equal(sysAudP2.json().events.length, 1);
  assert.notEqual(sysAudP1.json().events[0].id, sysAudP2.json().events[0].id);
});
