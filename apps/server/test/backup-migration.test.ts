import { MIGRATION_FILE_BYTES, MIGRATION_PAYLOAD_BYTES } from '@service-router/contracts';
import { checkMigrationSize } from '../src/modules/ops/migration-bundle.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { createApp, SESSION_COOKIE_NAME } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  generateCurrentTotp,
  generateId,
  generateMasterKeyMaterial,
  hashPassword,
  MasterKeyRing,
} from '../src/crypto/index.js';
import { AppDatabase } from '../src/db/database.js';

interface TestInstance {
  app: FastifyInstance;
  services: Awaited<ReturnType<typeof createApp>>['services'];
  db: AppDatabase;
  dataDir: string;
  faviconDir: string;
  backupDir: string;
  secretsDir: string;
  adminCookie: string;
  adminCsrf: string;
  adminUserId: string;
}

async function loginAndStepUp(
  app: FastifyInstance,
  username: string,
  password: string,
  totpCode?: string,
): Promise<{ cookie: string; csrf: string; userId: string }> {
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: totpCode ? { username, password, totpCode } : { username, password },
  });
  assert.equal(loginRes.statusCode, 200, `login failed for ${username}: ${loginRes.body}`);
  let cookieVal = loginRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;
  let cookie = `${SESSION_COOKIE_NAME}=${cookieVal}`;
  const loginBody = loginRes.json();
  let csrf = loginBody.csrfToken as string;
  const userId = loginBody.user.id as string;

  if (!loginBody.session?.verifiedUntil) {
    const stepRes = await app.inject({
      method: 'POST',
      url: '/api/session/verify',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: totpCode ? { password, totpCode } : { password },
    });
    assert.equal(stepRes.statusCode, 200, `step-up failed: ${stepRes.body}`);
    const rotatedCookie = stepRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)?.value;
    if (rotatedCookie) {
      cookieVal = rotatedCookie;
      cookie = `${SESSION_COOKIE_NAME}=${cookieVal}`;
    }
    csrf = (stepRes.json().csrfToken as string) ?? csrf;
  }
  return { cookie, csrf, userId };
}

async function spinUpInstance(
  rootDir: string,
  name: string,
  masterKeyId: string,
  adminUsername: string,
  adminPassword: string,
): Promise<TestInstance> {
  const dir = path.join(rootDir, name);
  const dataDir = path.join(dir, 'data');
  const backupDir = path.join(dir, 'backup');
  const secretsDir = path.join(dir, 'secrets');
  const dbPath = path.join(dataDir, 'service-router.db');
  const mk = generateMasterKeyMaterial(masterKeyId);
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
  const { appDb } = AppDatabase.initializeNew(dbPath, keyRing);

  const config = loadConfig({
    dataDir,
    backupDir,
    secretsDir,
    dbPath,
    webDistDir: path.join(dir, 'no-web'),
    cookieSecure: false,
    fastKdfForTests: true,
    requireTotpForSensitiveActions: false,
  });

  const { app, services } = await createApp({ config, appDb, keyRing });
  const admin = services.identity.createPlatformUser(
    { username: adminUsername, displayName: `管理员 ${adminUsername}`, isPlatformAdmin: true },
    { userId: null, displayName: 'init' },
    generateId('req'),
  );
  const passHash = await hashPassword(adminPassword, true);
  appDb.db
    .prepare("UPDATE users SET password_hash = ?, status = 'active' WHERE id = ?")
    .run(passHash, admin.user.id);

  const auth = await loginAndStepUp(app, adminUsername, adminPassword);
  return {
    app,
    services,
    db: appDb,
    dataDir,
    faviconDir: config.faviconDir,
    backupDir,
    secretsDir,
    adminCookie: auth.cookie,
    adminCsrf: auth.csrf,
    adminUserId: auth.userId,
  };
}

test('Cross-instance encrypted migration export/import re-wraps credentials & TOTP under target master key, supports replace & merge, and enables age backup download', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-migration-test-'));
  const instances: TestInstance[] = [];

  try {
    // 1. Source Instance A with master key mk_source_a
    const instA = await spinUpInstance(tmpDir, 'inst-a', 'mk_source_a', 'admin_a', 'SourcePass#2026!');
    instances.push(instA);

    // Customize branding & URL policy on Instance A
    const brandRes = await instA.app.inject({
      method: 'PUT',
      url: '/api/admin/branding',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { systemName: '星图内网门户', systemSubtitle: '研发统一入口' },
    });
    assert.equal(brandRes.statusCode, 200);

    const urlPolRes = await instA.app.inject({
      method: 'PUT',
      url: '/api/admin/url-policy',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        allowedHostPatterns: ['*.intra.example', '127.0.0.1'],
        legacyHttpHosts: ['127.0.0.1'],
        allowHttpForAllowedHosts: true,
        blockSensitiveUrlParams: true,
      },
    });
    assert.equal(urlPolRes.statusCode, 200);

    // Create member dev_a with password + real TOTP enrollment
    const devCreate = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { username: 'dev_a', displayName: '张明', jobTitle: '后端研发', isPlatformAdmin: false },
    });
    assert.equal(devCreate.statusCode, 200);
    const devUserId = devCreate.json().user.id as string;
    const devActCode = devCreate.json().activationCode as string;

    const devActRes = await instA.app.inject({
      method: 'POST',
      url: '/api/auth/activate',
      payload: { username: 'dev_a', activationCode: devActCode, password: 'DevUser#2026!' },
    });
    assert.equal(devActRes.statusCode, 200);

    const devAuth = await loginAndStepUp(instA.app, 'dev_a', 'DevUser#2026!');
    const totpStart = await instA.app.inject({
      method: 'POST',
      url: '/api/auth/totp/enroll',
      headers: { cookie: devAuth.cookie, 'x-csrf-token': devAuth.csrf },
      payload: { password: 'DevUser#2026!' },
    });
    assert.equal(totpStart.statusCode, 200, totpStart.body);
    const devTotpSecret = totpStart.json().secretBase32 as string;
    const totpConfirm = await instA.app.inject({
      method: 'POST',
      url: '/api/auth/totp/confirm',
      headers: { cookie: devAuth.cookie, 'x-csrf-token': devAuth.csrf },
      payload: { password: 'DevUser#2026!', totpCode: generateCurrentTotp(devTotpSecret, Date.now()) },
    });
    assert.equal(totpConfirm.statusCode, 200, totpConfirm.body);
    const devRotatedCookie = totpConfirm.cookies.find((c) => c.name === SESSION_COOKIE_NAME)?.value;
    if (devRotatedCookie) {
      devAuth.cookie = `${SESSION_COOKIE_NAME}=${devRotatedCookie}`;
      devAuth.csrf = totpConfirm.json().session.csrfToken as string;
    }

    // Create team, services, entries, custom order, cached favicon, credential & grant
    const teamRes = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        name: '交易核心组',
        slug: 'trading-core',
        initialManagerUserId: instA.adminUserId,
        mcpEnabled: true,
      },
    });
    assert.equal(teamRes.statusCode, 200);
    const teamId = teamRes.json().teamId as string;
    const envs = teamRes.json().environments as Array<{ id: string; name: string }>;
    const prodEnvId = envs.find((e) => e.name === '生产')!.id;

    const addMemRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/members`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { userId: devUserId, roles: ['member'] },
    });
    assert.equal(addMemRes.statusCode, 200);
    const devMemId = addMemRes.json().membershipId as string;

    // Seed a custom service group on Instance A to verify migration export/import preserves it
    const customGrpRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/service-groups`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { name: '数据中台', color: '#0ea5e9' },
    });
    assert.equal(customGrpRes.statusCode, 200);

    // Seed a cached favicon file on Instance A
    const fakeFaviconName = '0123456789abcdef01234567.png';
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    fs.mkdirSync(instA.faviconDir, { recursive: true });
    fs.writeFileSync(path.join(instA.faviconDir, fakeFaviconName), fakePng);

    const svc1Res = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/services`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        name: '订单网关',
        groupName: '业务系统',
        icon: `favicon:${fakeFaviconName}`,
        envId: prodEnvId,
        entryLabel: '主控制台',
        entryUrl: 'https://orders.intra.example',
        runbookMd: '## 订单网关操作手册\n\n```bash\ncurl -i https://orders.intra.example/healthz\n```',
      },
    });
    assert.equal(svc1Res.statusCode, 200, svc1Res.body);
    const svc1Id = svc1Res.json().id as string;
    const svc1SeId = svc1Res.json().environments[0].serviceEnvId as string;
    const svc1EntryId = svc1Res.json().environments[0].entries[0].id as string;

    const svc2Res = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/services`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        name: '风控引擎',
        groupName: '业务系统',
        envId: prodEnvId,
        entryLabel: '管理端',
        entryUrl: 'https://risk.intra.example',
      },
    });
    assert.equal(svc2Res.statusCode, 200, svc2Res.body);
    const svc2Id = svc2Res.json().id as string;
    const svc2EntryId = svc2Res.json().environments[0].entries[0].id as string;

    // 创建参数化快捷入口并挂接到团队工作空间，验证迁移备份完整保留模板与工作空间联查关联
    const createQlRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/services/${svc1Id}/quick-links`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        envId: prodEnvId,
        label: '订单详情',
        urlTemplate: 'https://orders.intra.example/detail/{orderNo}',
      },
    });
    assert.equal(createQlRes.statusCode, 200, createQlRes.body);
    const ql1Id = createQlRes.json().id as string;

    // 创建团队共享场景工作空间，验证迁移导出与 replace/merge 导入完整保留顺序、检查清单、操作步骤与联查模板
    const createWsRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/workspaces`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        scope: 'team',
        name: '生产巡检工作空间',
        envId: prodEnvId,
        checklist: [{ id: 'chk_1', text: '核对风控与订单状态' }],
        runbookMd: '## 巡检指引\n\n- 先看风控再看订单',
        entries: [
          { entryId: svc2EntryId, note: '第1步' },
          { entryId: svc1EntryId, note: '第2步' },
        ],
        quickLinkIds: [ql1Id],
      },
    });
    assert.equal(createWsRes.statusCode, 200, createWsRes.body);

    // Save custom service order for dev_a: [svc2, svc1]
    const orderRes = await instA.app.inject({
      method: 'PUT',
      url: `/api/teams/${teamId}/service-order`,
      headers: { cookie: devAuth.cookie, 'x-csrf-token': devAuth.csrf },
      payload: { serviceIds: [svc2Id, svc1Id] },
    });
    assert.equal(orderRes.statusCode, 200);

    const credRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/credentials`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        envId: prodEnvId,
        name: '订单网关管理账号',
        kind: 'password',
        purpose: '生产巡检',
        serviceEnvIds: [svc1SeId],
        payload: { username: 'ops_orders', password: 'MIGRATE-SECRET-998877!' },
      },
    });
    assert.equal(credRes.statusCode, 200, credRes.body);
    const credId = credRes.json().id as string;

    const grantRes = await instA.app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/grants`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { membershipId: devMemId, action: 'reveal', expiresAt: null },
    });
    assert.equal(grantRes.statusCode, 200);

    // 创建一名受限于仅访问 svc1 的成员，验证迁移备份在 replace 与 merge 模式均完整保留服务访问白名单
    const limitedCreateRes = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { username: 'limited_a', displayName: '受限研发', jobTitle: '外协' },
    });
    assert.equal(limitedCreateRes.statusCode, 200);
    const limitedUserId = limitedCreateRes.json().user.id as string;
    const limitedActCode = limitedCreateRes.json().activationCode as string;
    assert.equal(
      (
        await instA.app.inject({
          method: 'POST',
          url: '/api/auth/activate',
          payload: {
            username: 'limited_a',
            activationCode: limitedActCode,
            password: 'LimitedUser#2026!',
          },
        })
      ).statusCode,
      200,
    );
    const addLimitedRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/members`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        userId: limitedUserId,
        roles: ['member'],
        serviceAccessMode: 'selected',
        serviceIds: [svc1Id],
      },
    });
    assert.equal(addLimitedRes.statusCode, 200, addLimitedRes.body);

    // 新增计划维护窗口与加密 Webhook 策略，验证跨主密钥迁移完整保留且不泄露密文
    const mwNow = Date.now();
    const mwCreateRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/maintenances`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        title: '例行发版窗口',
        scopeType: 'services',
        serviceIds: [svc1Id],
        envId: prodEnvId,
        startAt: mwNow + 3_600_000,
        endAt: mwNow + 7_200_000,
        pauseNotifications: true,
      },
    });
    assert.equal(mwCreateRes.statusCode, 200, mwCreateRes.body);
    const monPolicyRes = await instA.app.inject({
      method: 'PUT',
      url: `/api/teams/${teamId}/monitor`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        enabled: false,
        intervalMinutes: 10,
        failureThreshold: 3,
        recoveryThreshold: 2,
        certExpiryWarnDays: 14,
        webhookEnabled: true,
        webhookUrl: 'https://10.0.0.8/hook',
        webhookFormat: 'wecom',
        webhookSecret: 'WEBHOOK-MIGRATE-SECRET-88!',
      },
    });
    assert.equal(monPolicyRes.statusCode, 200, monPolicyRes.body);

    // 2. Export encrypted migration bundle from Instance A
    const exportPass = 'MigratePassphrase#2026';
    const exportRes = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { passphrase: exportPass, includeAudit: true, includeFavicons: true },
    });
    assert.equal(exportRes.statusCode, 200);
    assert.match(String(exportRes.headers['cache-control']), /no-store/);
    const exported = exportRes.json();
    assert.ok(exported.fileName.endsWith('.srbak'));
    assert.equal(exported.counts.teams, 1);
    assert.equal(exported.counts.services, 2);
    assert.equal(exported.counts.credentials, 1);
    assert.equal(exported.counts.favicons, 1);
    // Ciphertext must NEVER leak plaintext secret or TOTP seed!
    assert.equal(exported.bundleText.includes('MIGRATE-SECRET-998877!'), false);
    assert.equal(exported.bundleText.includes(devTotpSecret), false);
    assert.equal(exported.bundleText.includes('WEBHOOK-MIGRATE-SECRET-88!'), false);

    // 3. Spin up Brand-New Target Instance B with DIFFERENT master key (mk_target_b) & different admin username (admin_b)
    const instB = await spinUpInstance(tmpDir, 'inst-b', 'mk_target_b', 'admin_b', 'TargetPass#2026!');
    instances.push(instB);

    // Preview with WRONG passphrase fails cleanly (400)
    const badPreview = await instB.app.inject({
      method: 'POST',
      url: '/api/admin/migration/preview',
      headers: { cookie: instB.adminCookie, 'x-csrf-token': instB.adminCsrf },
      payload: { bundleText: exported.bundleText, passphrase: 'wrong-passphrase' },
    });
    assert.equal(badPreview.statusCode, 400);
    assert.equal(badPreview.json().code, 'INVALID_MIGRATION_PASSPHRASE');

    // Preview with correct passphrase returns exact counts without mutating DB
    const goodPreview = await instB.app.inject({
      method: 'POST',
      url: '/api/admin/migration/preview',
      headers: { cookie: instB.adminCookie, 'x-csrf-token': instB.adminCsrf },
      payload: { bundleText: exported.bundleText, passphrase: exportPass },
    });
    assert.equal(goodPreview.statusCode, 200);
    assert.equal(goodPreview.json().sourceSystemName, '星图内网门户');
    assert.equal(goodPreview.json().counts.services, 2);
    assert.equal(goodPreview.json().counts.credentials, 1);
    assert.equal(goodPreview.json().teams[0].slug, 'trading-core');

    // Execute REPLACE import on Instance B
    const replaceRes = await instB.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instB.adminCookie, 'x-csrf-token': instB.adminCsrf },
      payload: { bundleText: exported.bundleText, passphrase: exportPass, mode: 'replace' },
    });
    assert.equal(replaceRes.statusCode, 200, replaceRes.body);
    const replaceBody = replaceRes.json();
    assert.equal(replaceBody.ok, true);
    assert.equal(replaceBody.mode, 'replace');
    assert.equal(replaceBody.currentAdminStrategy, 'preserved_local_admin');
    assert.equal(replaceBody.imported.favicons, 1);

    // Verify admin_b stays logged in (not locked out!)
    const adminBSession = await instB.app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: instB.adminCookie },
    });
    assert.equal(adminBSession.json().authenticated, true);
    assert.equal(adminBSession.json().user.username, 'admin_b');

    // Verify branding & URL policy hydrated immediately on Instance B
    const bBrand = await instB.app.inject({ method: 'GET', url: '/api/branding' });
    assert.equal(bBrand.json().systemName, '星图内网门户');
    const bUrlPol = await instB.app.inject({
      method: 'GET',
      url: '/api/admin/url-policy',
      headers: { cookie: instB.adminCookie },
    });
    assert.equal(bUrlPol.json().blockSensitiveUrlParams, true);

    // Verify cached favicon migrated & served by Instance B
    const bFavRes = await instB.app.inject({
      method: 'GET',
      url: `/api/favicons/${fakeFaviconName}`,
      headers: { cookie: instB.adminCookie },
    });
    assert.equal(bFavRes.statusCode, 200);
    assert.deepEqual(bFavRes.rawPayload, fakePng);

    // Verify migrated dev_a can log in on Instance B, verify TOTP under mk_target_b, keep custom service order, and reveal credential!
    const devBAuth = await loginAndStepUp(
      instB.app,
      'dev_a',
      'DevUser#2026!',
      generateCurrentTotp(devTotpSecret, Date.now() + 30_000),
    );
    const bServices = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services`,
      headers: { cookie: devBAuth.cookie },
    });
    assert.equal(bServices.statusCode, 200);
    assert.equal(bServices.json().hasCustomOrder, true);
    assert.deepEqual(
      bServices.json().services.map((s: { id: string }) => s.id),
      [svc2Id, svc1Id],
    );
    const bSvc1Detail = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services/${svc1Id}`,
      headers: { cookie: devBAuth.cookie },
    });
    assert.equal(bSvc1Detail.statusCode, 200);
    assert.match(String(bSvc1Detail.json().runbookMd), /订单网关操作手册/);

    const bGroups = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/service-groups`,
      headers: { cookie: devBAuth.cookie },
    });
    assert.equal(bGroups.statusCode, 200);
    assert.ok(
      (bGroups.json().groups as Array<{ name: string; color: string }>).some(
        (g) => g.name === '数据中台' && g.color === '#0ea5e9',
      ),
    );

    const revealOnB = await instB.app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/reveal-bundle`,
      headers: { cookie: devBAuth.cookie, 'x-csrf-token': devBAuth.csrf },
      payload: { intent: 'view' },
    });
    assert.equal(revealOnB.statusCode, 200, revealOnB.body);
    assert.equal(revealOnB.json().fields.username, 'ops_orders');
    assert.equal(revealOnB.json().fields.password, 'MIGRATE-SECRET-998877!');

    // Verify credentials on Instance B are now wrapped with mk_target_b, NOT mk_source_a!
    const credMkRow = instB.db.db
      .prepare('SELECT master_key_id FROM credentials WHERE id = ?')
      .get(credId) as { master_key_id: string };
    assert.equal(credMkRow.master_key_id, 'mk_target_b');
    const checksB = instB.db.runIntegrityChecks();
    assert.equal(checksB.integrityOk, true);
    assert.equal(checksB.foreignKeysOk, true);

    // 验证受限成员 limited_a 在 replace 迁移后仍仅可访问 svc1，无法访问 svc2
    const limitedBLogin = await instB.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'limited_a', password: 'LimitedUser#2026!' },
    });
    assert.equal(limitedBLogin.statusCode, 200);
    const limitedBCookie = `${SESSION_COOKIE_NAME}=${limitedBLogin.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value}`;
    const limitedBServices = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services`,
      headers: { cookie: limitedBCookie },
    });
    assert.equal(limitedBServices.statusCode, 200);
    assert.deepEqual(
      limitedBServices.json().services.map((s: { id: string }) => s.id),
      [svc1Id],
    );
    const limitedBSvc2 = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services/${svc2Id}`,
      headers: { cookie: limitedBCookie },
    });
    assert.equal(limitedBSvc2.statusCode, 404);

    // 验证 replace 迁移后工作空间顺序、检查清单完整恢复，且受限成员 limited_a 自动过滤无权入口
    const devBWorkspaces = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/workspaces`,
      headers: { cookie: devBAuth.cookie },
    });
    assert.equal(devBWorkspaces.statusCode, 200);
    assert.equal(devBWorkspaces.json().workspaces.length, 1);
    assert.equal(devBWorkspaces.json().workspaces[0].name, '生产巡检工作空间');
    assert.deepEqual(
      devBWorkspaces.json().workspaces[0].entries.map((e: { entryId: string }) => e.entryId),
      [svc2EntryId, svc1EntryId],
    );
    const limitedBWorkspaces = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/workspaces`,
      headers: { cookie: limitedBCookie },
    });
    assert.deepEqual(
      limitedBWorkspaces.json().workspaces[0].entries.map((e: { entryId: string }) => e.entryId),
      [svc1EntryId],
    );
    assert.equal(limitedBWorkspaces.json().workspaces[0].quickLinks.length, 1);
    const bLookup = await instB.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/workspaces/${limitedBWorkspaces.json().workspaces[0].id}/open-quick-links`,
      headers: { cookie: limitedBCookie, 'x-csrf-token': limitedBLogin.json().csrfToken },
      payload: { params: { orderNo: '202612250001' } },
    });
    assert.equal(bLookup.statusCode, 200, bLookup.body);
    assert.equal(bLookup.json().items[0].url, 'https://orders.intra.example/detail/202612250001');

    // 验证 replace 迁移后维护窗口与加密 Webhook 配置均已使用新主密钥恢复
    const bMaints = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/maintenances`,
      headers: { cookie: devBAuth.cookie },
    });
    assert.equal(bMaints.statusCode, 200);
    assert.equal(bMaints.json().maintenances.length, 1);
    assert.equal(bMaints.json().maintenances[0].title, '例行发版窗口');
    const bMonitor = await instB.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/monitor`,
      headers: { cookie: devBAuth.cookie },
    });
    assert.equal(bMonitor.statusCode, 200);
    assert.equal(bMonitor.json().policy.webhookEnabled, true);
    assert.equal(bMonitor.json().policy.hasWebhookSecret, true);
    const bRawMonitor = instB.db.db
      .prepare('SELECT value_json FROM platform_settings WHERE key = ?')
      .get(`entry_monitor:${teamId}`) as { value_json: string };
    assert.equal(bRawMonitor.value_json.includes('WEBHOOK-MIGRATE-SECRET-88!'), false);
    assert.ok(bRawMonitor.value_json.includes('"mk":"mk_target_b"'));

    // P1-01 回归验证：迁移包中若 Webhook 明文密钥字段非法或重新加密失败，导入必须中止并整库回滚，严禁明文落库
    const badMonitorSetting = instA.db.db
      .prepare('SELECT value_json FROM platform_settings WHERE key = ?')
      .get(`entry_monitor:${teamId}`) as { value_json: string };
    // 构造一份含非法非字符串 webhookSecretPlaintext 的迁移包（触发强制校验失败）
    instA.db.db
      .prepare('UPDATE platform_settings SET value_json = ? WHERE key = ?')
      .run(JSON.stringify({ enabled: false, intervalMinutes: 5, webhookSecretPlaintext: { bad: true } }), `entry_monitor:${teamId}`);
    const corruptExport = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { passphrase: exportPass, includeAudit: false, includeFavicons: false },
    });
    assert.equal(corruptExport.statusCode, 200);
    // 立即恢复 instA 的合法监控配置，避免影响后续测试断言
    instA.db.db
      .prepare('UPDATE platform_settings SET value_json = ? WHERE key = ?')
      .run(badMonitorSetting.value_json, `entry_monitor:${teamId}`);

    const instFail = await spinUpInstance(tmpDir, 'inst-fail-wh', 'mk_fail_wh', 'admin_fw', 'FailWh#2026!');
    instances.push(instFail);
    const failedImport = await instFail.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instFail.adminCookie, 'x-csrf-token': instFail.adminCsrf },
      payload: { bundleText: corruptExport.json().bundleText, passphrase: exportPass, mode: 'replace' },
    });
    assert.equal(failedImport.statusCode, 400);
    assert.equal(failedImport.json().code, 'MIGRATION_WEBHOOK_SECRET_INVALID');
    const leakedRows = instFail.db.db
      .prepare("SELECT value_json FROM platform_settings WHERE value_json LIKE '%webhookSecretPlaintext%'")
      .all();
    assert.equal(leakedRows.length, 0, '失败回滚后数据库中绝不允许残留明文 Webhook 密钥');

    // 3b. Same-username replace import on Instance C links session to imported admin seamlessly
    const instC = await spinUpInstance(tmpDir, 'inst-c', 'mk_target_c', 'admin_a', 'TempPass#2026!');
    instances.push(instC);
    const replaceSameRes = await instC.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instC.adminCookie, 'x-csrf-token': instC.adminCsrf },
      payload: { bundleText: exported.bundleText, passphrase: exportPass, mode: 'replace' },
    });
    assert.equal(replaceSameRes.statusCode, 200, replaceSameRes.body);
    assert.equal(replaceSameRes.json().currentAdminStrategy, 'linked_same_username');
    const cSession = await instC.app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: instC.adminCookie },
    });
    assert.equal(cSession.json().authenticated, true);
    assert.equal(cSession.json().user.username, 'admin_a');

    // 4. Test MERGE mode on Instance D (preserving existing local data & settings, idempotent on re-import)
    const instD = await spinUpInstance(tmpDir, 'inst-d', 'mk_target_d', 'admin_d', 'DeltaPass#2026!');
    instances.push(instD);

    await instD.app.inject({
      method: 'PUT',
      url: '/api/admin/branding',
      headers: { cookie: instD.adminCookie, 'x-csrf-token': instD.adminCsrf },
      payload: { systemName: '保留本机品牌', systemSubtitle: '' },
    });
    const localTeamRes = await instD.app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: { cookie: instD.adminCookie, 'x-csrf-token': instD.adminCsrf },
      payload: { name: '本地团队', slug: 'local-team', initialManagerUserId: instD.adminUserId },
    });
    assert.equal(localTeamRes.statusCode, 200);

    const merge1 = await instD.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instD.adminCookie, 'x-csrf-token': instD.adminCsrf },
      payload: { bundleText: exported.bundleText, passphrase: exportPass, mode: 'merge' },
    });
    assert.equal(merge1.statusCode, 200, merge1.body);
    assert.equal(merge1.json().mode, 'merge');
    assert.equal(merge1.json().imported.teams, 1);
    assert.equal(merge1.json().imported.services, 2);
    assert.equal(merge1.json().imported.credentials, 1);
    assert.equal(merge1.json().settingsRestored, false);

    // 验证 merge 模式下受限成员 limited_a 同样完整保留白名单（仅可见 svc1，不可见 svc2）
    const limitedDLogin = await instD.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'limited_a', password: 'LimitedUser#2026!' },
    });
    assert.equal(limitedDLogin.statusCode, 200);
    const limitedDCookie = `${SESSION_COOKIE_NAME}=${limitedDLogin.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value}`;
    const limitedDServices = await instD.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services`,
      headers: { cookie: limitedDCookie },
    });
    assert.equal(limitedDServices.statusCode, 200);
    assert.deepEqual(
      limitedDServices.json().services.map((s: { id: string }) => s.id),
      [svc1Id],
    );
    const limitedDSvc2 = await instD.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services/${svc2Id}`,
      headers: { cookie: limitedDCookie },
    });
    assert.equal(limitedDSvc2.statusCode, 404);
    const limitedDWorkspaces = await instD.app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/workspaces`,
      headers: { cookie: limitedDCookie },
    });
    assert.equal(limitedDWorkspaces.statusCode, 200);
    assert.equal(limitedDWorkspaces.json().workspaces.length, 1);
    assert.equal(limitedDWorkspaces.json().workspaces[0].entries.length, 1);
    assert.equal(limitedDWorkspaces.json().workspaces[0].entries[0].entry.serviceName, '订单网关');
    assert.equal(limitedDWorkspaces.json().workspaces[0].quickLinks.length, 1);
    assert.equal(
      limitedDWorkspaces.json().workspaces[0].quickLinks[0].urlTemplate,
      'https://orders.intra.example/detail/{orderNo}',
    );

    // Local branding and local team remain intact
    const dBrand = await instD.app.inject({ method: 'GET', url: '/api/branding' });
    assert.equal(dBrand.json().systemName, '保留本机品牌');
    const dTeams = await instD.app.inject({
      method: 'GET',
      url: '/api/admin/teams',
      headers: { cookie: instD.adminCookie },
    });
    assert.equal(dTeams.json().teams.length, 2);

    // Re-importing same bundle in merge mode skips duplicates cleanly
    const merge2 = await instD.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instD.adminCookie, 'x-csrf-token': instD.adminCsrf },
      payload: { bundleText: exported.bundleText, passphrase: exportPass, mode: 'merge' },
    });
    assert.equal(merge2.statusCode, 200, merge2.body);
    assert.equal(merge2.json().imported.teams, 0);
    assert.equal(merge2.json().imported.services, 0);
    assert.equal(merge2.json().imported.credentials, 0);
    assert.equal(merge2.json().skipped.teams, 1);
    assert.equal(merge2.json().skipped.services, 2);
    assert.equal(merge2.json().skipped.credentials, 1);

    // 5. Test age key generation + snapshot creation + browser download endpoint
    const genKeyRes = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/backups/generate-key',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { savePublicKey: true },
    });
    assert.equal(genKeyRes.statusCode, 200);
    assert.ok((genKeyRes.json().recipient as string).startsWith('age1'));
    assert.ok((genKeyRes.json().identity as string).startsWith('AGE-SECRET-KEY-'));

    const bkpRes = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/backups',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {},
    });
    assert.equal(bkpRes.statusCode, 200);
    const manifest = bkpRes.json().manifest;

    const dlAge = await instA.app.inject({
      method: 'GET',
      url: `/api/admin/backups/${manifest.backupId}/download`,
      headers: { cookie: instA.adminCookie },
    });
    assert.equal(dlAge.statusCode, 200);
    assert.match(String(dlAge.headers['content-disposition']), /attachment;/);
    assert.match(String(dlAge.headers['cache-control']), /no-store/);
    const actualSha = crypto.createHash('sha256').update(dlAge.rawPayload).digest('hex');
    assert.equal(actualSha, manifest.encryptedSha256);

    const dlManifest = await instA.app.inject({
      method: 'GET',
      url: `/api/admin/backups/${manifest.backupId}/download?type=manifest`,
      headers: { cookie: instA.adminCookie },
    });
    assert.equal(dlManifest.statusCode, 200);
    assert.equal(dlManifest.json().backupId, manifest.backupId);

    // 6. 旧版迁移包兼容（无 service_groups 记录 + 包含已清除密文的历史凭据）：replace 与 merge 均自动补齐自定义分组且不崩溃
    const deletedCredRes = await instA.app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/credentials`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        envId: prodEnvId,
        name: '即将清除的历史凭据',
        kind: 'token',
        payload: { secret: 'TEMP-TOKEN-TO-PURGE' },
      },
    });
    assert.equal(deletedCredRes.statusCode, 200);
    const purgedCredId = deletedCredRes.json().id as string;
    const delPurged = await instA.app.inject({
      method: 'DELETE',
      url: `/api/credentials/${purgedCredId}`,
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
    });
    assert.equal(delPurged.statusCode, 200);

    // 模拟旧版数据库无 service_groups 行，但服务风控引擎使用自定义分组「数据中台」
    instA.db.db.prepare("UPDATE services SET group_name = '数据中台' WHERE id = ?").run(svc2Id);
    instA.db.db.prepare('DELETE FROM service_groups').run();
    const legacyExport = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { passphrase: exportPass, includeAudit: false, includeFavicons: false },
    });
    assert.equal(legacyExport.statusCode, 200, legacyExport.body);
    assert.equal(legacyExport.json().counts.credentials, 1, '已清除密文的凭据不计入活跃凭据数');

    // replace 模式导入旧包：应自动补齐默认分组及服务引用的自定义分组「数据中台」，并保留已清除密文的历史凭据行
    const instE = await spinUpInstance(tmpDir, 'inst-e', 'mk_target_e', 'admin_e', 'TargetE#2026!');
    instances.push(instE);
    const legacyReplace = await instE.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instE.adminCookie, 'x-csrf-token': instE.adminCsrf },
      payload: { bundleText: legacyExport.json().bundleText, passphrase: exportPass, mode: 'replace' },
    });
    assert.equal(legacyReplace.statusCode, 200, legacyReplace.body);
    const eGroups = instE.db.db
      .prepare('SELECT name FROM service_groups WHERE team_id = ?')
      .all(teamId) as Array<{ name: string }>;
    assert.ok(eGroups.some((g) => g.name === '业务系统'));
    assert.ok(eGroups.some((g) => g.name === '数据中台'), 'replace 模式导入旧包应补齐自定义分组');
    const ePurged = instE.db.db
      .prepare('SELECT deleted_at, payload_envelope_json FROM credentials WHERE id = ?')
      .get(purgedCredId) as { deleted_at: number | null; payload_envelope_json: string };
    assert.ok(ePurged.deleted_at !== null);
    assert.equal(ePurged.payload_envelope_json, '');

    // merge 模式导入旧包：新建团队同样应补齐默认分组与自定义分组「数据中台」
    const instF = await spinUpInstance(tmpDir, 'inst-f', 'mk_target_f', 'admin_f', 'TargetF#2026!');
    instances.push(instF);
    const legacyMerge = await instF.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instF.adminCookie, 'x-csrf-token': instF.adminCsrf },
      payload: { bundleText: legacyExport.json().bundleText, passphrase: exportPass, mode: 'merge' },
    });
    assert.equal(legacyMerge.statusCode, 200, legacyMerge.body);
    const fGroups = instF.db.db
      .prepare('SELECT name FROM service_groups WHERE team_id = ?')
      .all(teamId) as Array<{ name: string }>;
    assert.ok(fGroups.some((g) => g.name === '业务系统'));
    assert.ok(fGroups.some((g) => g.name === '数据中台'), 'merge 模式导入旧包应补齐自定义分组');

    // 7. 监控历史分级导出选项（rollups_only / 24h / 7d 截断提示）及导入仅有原始历史的旧包自动补齐聚合
    const probeNow = Date.now();
    for (let i = 0; i < 3; i++) {
      instA.services.health.recordProbeResult(teamId, svc1EntryId, {
        state: 'reachable',
        httpStatus: 200,
        latencyMs: 25 + i * 5,
        checkedAt: probeNow - (3 - i) * 1000,
        errorMessage: '',
      });
    }

    const business = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { passphrase: exportPass, probeHistoryMode: 'business_only' },
    });
    assert.equal(business.statusCode, 200);
    const businessPreview = await instA.app.inject({
      method: 'POST', url: '/api/admin/migration/preview',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { bundleText: business.json().bundleText, passphrase: exportPass },
    });
    assert.deepEqual(businessPreview.json().probeHistoryMeta, {
      mode: 'business_only', exportedRawCount: 0, totalRawCount: 0, truncated: false, hourlyCount: 0, dailyCount: 0,
    });

    // 7a. rollups_only 模式：不含原始明细，但完整保留小时与每日聚合，且不标记截断
    const expRollupsOnly = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        passphrase: exportPass,
        includeAudit: false,
        includeFavicons: false,
        probeHistoryMode: 'rollups_only',
      },
    });
    assert.equal(expRollupsOnly.statusCode, 200, expRollupsOnly.body);
    assert.equal(expRollupsOnly.json().probeHistoryMeta.mode, 'rollups_only');
    assert.equal(expRollupsOnly.json().probeHistoryMeta.exportedRawCount, 0);
    assert.equal(expRollupsOnly.json().probeHistoryMeta.truncated, false);
    assert.ok(expRollupsOnly.json().probeHistoryMeta.hourlyCount >= 1);
    assert.ok(expRollupsOnly.json().probeHistoryMeta.dailyCount >= 1);

    // 7b. 24h 模式：导出明细与元数据，并在预览接口透出一致的 probeHistoryMeta
    const exp24h = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        passphrase: exportPass,
        includeAudit: false,
        includeFavicons: false,
        probeHistoryMode: '24h',
      },
    });
    assert.equal(exp24h.statusCode, 200, exp24h.body);
    assert.equal(exp24h.json().probeHistoryMeta.mode, '24h');
    assert.equal(exp24h.json().probeHistoryMeta.exportedRawCount, 3);
    assert.equal(exp24h.json().probeHistoryMeta.truncated, false);
    const prev24h = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/preview',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: { bundleText: exp24h.json().bundleText, passphrase: exportPass },
    });
    assert.equal(prev24h.statusCode, 200);
    assert.equal(prev24h.json().probeHistoryMeta.exportedRawCount, 3);
    assert.equal(prev24h.json().probeHistoryMeta.truncated, false);

    // 7c. 原始记录超出上限时，导出与预览都必须显式标记 truncated = true
    const expTrunc = instA.services.ops.exportMigrationBundle(
      exportPass,
      {
        includeAudit: false,
        includeFavicons: false,
        probeHistoryMode: '7d',
        maxRawRowsOverride: 1,
      },
      { userId: instA.adminUserId, displayName: '管理员A' },
      'req_trunc_test',
    );
    assert.equal(expTrunc.probeHistoryMeta?.mode, '7d');
    assert.equal(expTrunc.probeHistoryMeta?.totalRawCount, 3);
    assert.equal(expTrunc.probeHistoryMeta?.exportedRawCount, 1);
    assert.equal(expTrunc.probeHistoryMeta?.truncated, true);
    const prevTrunc = instA.services.ops.previewMigrationBundle(expTrunc.bundleText, exportPass);
    assert.equal(prevTrunc.probeHistoryMeta?.truncated, true);
    assert.equal(prevTrunc.probeHistoryMeta?.exportedRawCount, 1);
    assert.equal(prevTrunc.probeHistoryMeta?.totalRawCount, 3);

    // 7d. 导入仅含原始探测历史、无聚合表的旧迁移包时，replace 与 merge 都应自动补齐小时和每日聚合
    instA.db.db.prepare('DELETE FROM entry_probe_hourly').run();
    instA.db.db.prepare('DELETE FROM entry_probe_daily').run();
    const expRawOnly = await instA.app.inject({
      method: 'POST',
      url: '/api/admin/migration/export',
      headers: { cookie: instA.adminCookie, 'x-csrf-token': instA.adminCsrf },
      payload: {
        passphrase: exportPass,
        includeAudit: false,
        includeFavicons: false,
        probeHistoryMode: '7d',
      },
    });
    assert.equal(expRawOnly.statusCode, 200);
    assert.equal(expRawOnly.json().probeHistoryMeta.hourlyCount, 0);
    assert.equal(expRawOnly.json().probeHistoryMeta.dailyCount, 0);
    assert.equal(expRawOnly.json().probeHistoryMeta.exportedRawCount, 3);

    const instG = await spinUpInstance(tmpDir, 'inst-g', 'mk_target_g', 'admin_g', 'TargetG#2026!');
    instances.push(instG);
    const rawOnlyReplace = await instG.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instG.adminCookie, 'x-csrf-token': instG.adminCsrf },
      payload: { bundleText: expRawOnly.json().bundleText, passphrase: exportPass, mode: 'replace' },
    });
    assert.equal(rawOnlyReplace.statusCode, 200, rawOnlyReplace.body);
    const gHr = instG.db.db
      .prepare('SELECT total_checks, up_checks FROM entry_probe_hourly WHERE entry_id = ?')
      .get(svc1EntryId) as { total_checks: number; up_checks: number } | undefined;
    const gDy = instG.db.db
      .prepare('SELECT total_checks, up_checks FROM entry_probe_daily WHERE entry_id = ?')
      .get(svc1EntryId) as { total_checks: number; up_checks: number } | undefined;
    assert.ok(gHr);
    assert.ok(gDy);
    assert.deepEqual({ ...gHr }, { total_checks: 3, up_checks: 3 }, 'replace 导入旧包后应自动回填小时聚合');
    assert.deepEqual({ ...gDy }, { total_checks: 3, up_checks: 3 }, 'replace 导入旧包后应自动回填每日聚合');

    const instH = await spinUpInstance(tmpDir, 'inst-h', 'mk_target_h', 'admin_h', 'TargetH#2026!');
    instances.push(instH);
    const rawOnlyMerge = await instH.app.inject({
      method: 'POST',
      url: '/api/admin/migration/import',
      headers: { cookie: instH.adminCookie, 'x-csrf-token': instH.adminCsrf },
      payload: { bundleText: expRawOnly.json().bundleText, passphrase: exportPass, mode: 'merge' },
    });
    assert.equal(rawOnlyMerge.statusCode, 200, rawOnlyMerge.body);
    const hHr = instH.db.db
      .prepare('SELECT total_checks, up_checks FROM entry_probe_hourly WHERE entry_id = ?')
      .get(svc1EntryId) as { total_checks: number; up_checks: number } | undefined;
    const hDy = instH.db.db
      .prepare('SELECT total_checks, up_checks FROM entry_probe_daily WHERE entry_id = ?')
      .get(svc1EntryId) as { total_checks: number; up_checks: number } | undefined;
    assert.ok(hHr);
    assert.ok(hDy);
    assert.deepEqual({ ...hHr }, { total_checks: 3, up_checks: 3 }, 'merge 导入旧包后应自动回填小时聚合');
    assert.deepEqual({ ...hDy }, { total_checks: 3, up_checks: 3 }, 'merge 导入旧包后应自动回填每日聚合');
  } finally {
    for (const inst of instances) {
      await inst.app.close();
      inst.db.close();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('迁移文件和解压数据分别限制容量，等于上限时允许导出', () => {
  for (const [stage, limit] of [['file', MIGRATION_FILE_BYTES], ['payload', MIGRATION_PAYLOAD_BYTES]] as const) {
    assert.doesNotThrow(() => checkMigrationSize(limit, stage));
    assert.throws(() => checkMigrationSize(limit + 1, stage), { code: 'MIGRATION_TOO_LARGE' });
  }
});
