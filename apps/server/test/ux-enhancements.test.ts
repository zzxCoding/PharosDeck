import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, SESSION_COOKIE_NAME } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  generateCurrentTotp,
  generateId,
  generateMasterKeyMaterial,
  MasterKeyRing,
} from '../src/crypto/index.js';
import { AppDatabase } from '../src/db/database.js';
import { OpsService } from '../src/modules/ops/backup.service.js';

function extractCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const hit = list.find((s) => String(s).startsWith(`${SESSION_COOKIE_NAME}=`));
  return hit ? String(hit).split(';')[0]! : '';
}

test('服务个人拖拽排序、自主修改密码、非生产凭据灵活关联与服务环境更改', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-ux-test-'));
  const mk = generateMasterKeyMaterial('mk_ux_1');
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
  const config = loadConfig({
    dataDir: path.join(tmpDir, 'data'),
    backupDir: path.join(tmpDir, 'backup'),
    secretsDir: path.join(tmpDir, 'secrets'),
    dbPath: path.join(tmpDir, 'data', 'service-router.db'),
    webDistDir: path.join(tmpDir, 'no-web'),
    cookieSecure: false,
    fastKdfForTests: true,
    allowedHostPatterns: ['127.0.0.1', '*.intra.example'],
    legacyHttpHosts: ['127.0.0.1'],
  });

  const { appDb } = AppDatabase.initializeNew(config.dbPath, keyRing);
  const { app, services } = await createApp({ config, appDb, keyRing });

  try {
    const createUser = async (
      username: string,
      displayName: string,
      isAdmin: boolean,
      withTotp: boolean,
    ) => {
      const password = 'Init#Password2026';
      const created = services.identity.createPlatformUser(
        { username, displayName, jobTitle: '研发', isPlatformAdmin: isAdmin },
        { userId: null, displayName: 'setup' },
        generateId('req'),
      );
      await services.identity.activateAccount(
        { username, activationCode: created.activationCode, password },
        generateId('req'),
      );
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username, password },
      });
      assert.equal(loginRes.statusCode, 200);
      let cookie = extractCookie(loginRes);
      let csrf = loginRes.json().csrfToken as string;
      let totpSecret: string | undefined;

      if (withTotp) {
        const enroll = await app.inject({
          method: 'POST',
          url: '/api/auth/totp/enroll',
          headers: { cookie, 'x-csrf-token': csrf },
          payload: { password },
        });
        assert.equal(enroll.statusCode, 200);
        totpSecret = enroll.json().secretBase32;
        const confirm = await app.inject({
          method: 'POST',
          url: '/api/auth/totp/confirm',
          headers: { cookie, 'x-csrf-token': csrf },
          payload: { password, totpCode: generateCurrentTotp(totpSecret!) },
        });
        assert.equal(confirm.statusCode, 200);
        cookie = extractCookie(confirm);
        csrf = confirm.json().session.csrfToken;
      }

      return { userId: created.user.id, username, password, cookie, csrf, totpSecret };
    };

    const headers = (u: { cookie: string; csrf: string }) => ({
      cookie: u.cookie,
      'x-csrf-token': u.csrf,
    });

    const mgr = await createUser('mgr_ux', '负责人', true, true);
    const member = await createUser('mem_ux', '普通成员', false, false);

    // 创建团队并添加普通成员
    const teamRes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: headers(mgr),
      payload: { name: '核心业务团队', slug: 'core-ux', initialManagerUserId: mgr.userId },
    });
    assert.equal(teamRes.statusCode, 200);
    const teamId = teamRes.json().teamId as string;

    const addMemRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/members`,
      headers: headers(mgr),
      payload: { userId: member.userId, roles: ['member'] },
    });
    assert.equal(addMemRes.statusCode, 200);
    const memberMembershipId = addMemRes.json().membershipId as string;

    // 查询默认环境（通用、开发、测试、生产）
    const envRes = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/environments`,
      headers: headers(mgr),
    });
    assert.equal(envRes.statusCode, 200);
    const envs = envRes.json().environments as Array<{
      id: string;
      name: string;
      isProduction: boolean;
      isGeneral: boolean;
    }>;
    const generalEnv = envs.find((e) => e.isGeneral)!;
    const devEnv = envs.find((e) => e.name === '开发')!;
    const testEnv = envs.find((e) => e.name === '测试')!;
    const prodEnv = envs.find((e) => e.isProduction)!;
    assert.ok(generalEnv && devEnv && testEnv && prodEnv);

    // 登记 3 个服务
    const createSvc = async (name: string, envId: string, url: string) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/teams/${teamId}/services`,
        headers: headers(mgr),
        payload: { name, envId, entryUrl: url, groupName: '业务系统' },
      });
      assert.equal(res.statusCode, 200);
      return res.json() as {
        id: string;
        environments: Array<{ serviceEnvId: string; envId: string; entries: Array<{ id: string }> }>;
      };
    };

    const svc1 = await createSvc('业务系统 Alpha', generalEnv.id, 'https://alpha.intra.example');
    const svc2 = await createSvc('业务系统 Beta', devEnv.id, 'https://beta.intra.example');
    const svc3 = await createSvc('业务系统 Gamma', testEnv.id, 'https://gamma.intra.example');
    const svcProd = await createSvc('核心生产系统', prodEnv.id, 'https://prod.intra.example');

    // === 1. 个人拖拽排序：互不干扰且可恢复默认 ===
    const saveOrderMgr = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamId}/service-order`,
      headers: headers(mgr),
      payload: { serviceIds: [svc3.id, svc1.id, svcProd.id, svc2.id] },
    });
    assert.equal(saveOrderMgr.statusCode, 200);
    assert.equal(saveOrderMgr.json().hasCustomOrder, true);

    const mgrList = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services`,
      headers: headers(mgr),
    });
    assert.equal(mgrList.statusCode, 200);
    assert.equal(mgrList.json().hasCustomOrder, true);
    assert.deepEqual(
      mgrList.json().services.map((s: { id: string }) => s.id),
      [svc3.id, svc1.id, svcProd.id, svc2.id],
    );

    // 普通成员未自定义顺序，仍为默认顺序，且自己也可以独立排序
    const memListDefault = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services`,
      headers: headers(member),
    });
    assert.equal(memListDefault.json().hasCustomOrder, false);
    assert.deepEqual(
      memListDefault.json().services.map((s: { id: string }) => s.id),
      [svc1.id, svc2.id, svc3.id, svcProd.id],
    );

    const saveOrderMember = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamId}/service-order`,
      headers: headers(member),
      payload: { serviceIds: [svc2.id, svc3.id] },
    });
    assert.equal(saveOrderMember.statusCode, 200);
    const memListCustom = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services`,
      headers: headers(member),
    });
    assert.deepEqual(
      memListCustom.json().services.map((s: { id: string }) => s.id),
      [svc2.id, svc3.id, svc1.id, svcProd.id],
    );

    // 恢复默认顺序
    const resetOrderMgr = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamId}/service-order`,
      headers: headers(mgr),
      payload: { serviceIds: [] },
    });
    assert.equal(resetOrderMgr.statusCode, 200);
    assert.equal(resetOrderMgr.json().hasCustomOrder, false);

    // === 2. 凭据灵活关联范围 + 归属环境可修改 + 生产严格隔离 ===
    const alphaSeId = svc1.environments[0]!.serviceEnvId;
    const betaSeId = svc2.environments[0]!.serviceEnvId;
    const gammaSeId = svc3.environments[0]!.serviceEnvId;
    const prodSeId = svcProd.environments[0]!.serviceEnvId;

    // 登记一条「通用」环境凭据，初始直接关联「开发」环境服务
    const credRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/credentials`,
      headers: headers(mgr),
      payload: {
        envId: generalEnv.id,
        name: '非生产统一测试账号',
        kind: 'password',
        purpose: '开发与测试环境通用后台登录',
        serviceEnvIds: [betaSeId],
        payload: { username: 'qa_admin', password: 'QA#SecretValue123' },
      },
    });
    assert.equal(credRes.statusCode, 200);
    const credId = credRes.json().id as string;
    assert.equal(credRes.json().bindings.length, 1);
    assert.equal(credRes.json().myPermissions.canReveal, true);
    assert.equal(credRes.json().myPermissions.canUpdate, true);

    // 登记人可直接取用自己创建的凭据（支持单字段和组合一次取用全部字段）
    const creatorReveal = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/reveal`,
      headers: headers(mgr),
      payload: { field: 'password', intent: 'view' },
    });
    assert.equal(creatorReveal.statusCode, 200);
    assert.equal(creatorReveal.json().value, 'QA#SecretValue123');

    const creatorBundle = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/reveal-bundle`,
      headers: headers(mgr),
      payload: { intent: 'view' },
    });
    assert.equal(creatorBundle.statusCode, 200);
    assert.match(String(creatorBundle.headers['cache-control']), /no-store/);
    assert.deepEqual(creatorBundle.json().fields, {
      username: 'qa_admin',
      password: 'QA#SecretValue123',
    });

    // 若登记时显式取消勾选 grantSelfOnCreate，则登记人无取用权且仍无法自授
    const blindCredRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/credentials`,
      headers: headers(mgr),
      payload: {
        envId: generalEnv.id,
        name: '盲录凭据',
        kind: 'token',
        grantSelfOnCreate: false,
        payload: { secret: 'BLIND-TOKEN-999' },
      },
    });
    assert.equal(blindCredRes.statusCode, 200);
    assert.equal(blindCredRes.json().myPermissions.canReveal, false);
    assert.equal(blindCredRes.json().myPermissions.canUpdate, false);

    // 批量再关联「通用」和「测试」环境服务（带使用说明）
    const batchBindRes = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/bindings/batch`,
      headers: headers(mgr),
      payload: {
        serviceEnvIds: [alphaSeId, gammaSeId, betaSeId],
        usageNote: '后台运维登录',
      },
    });
    assert.equal(batchBindRes.statusCode, 200);
    assert.equal(batchBindRes.json().addedCount, 2);
    assert.equal(batchBindRes.json().skippedCount, 1);
    assert.equal(batchBindRes.json().summary.bindings.length, 3);

    // 禁止将非生产凭据关联到生产服务
    const prodBindBlocked = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/bindings`,
      headers: headers(mgr),
      payload: { serviceEnvId: prodSeId },
    });
    assert.equal(prodBindBlocked.statusCode, 400);
    assert.equal(prodBindBlocked.json().code, 'CROSS_ENV_BINDING_FORBIDDEN');

    // 授权普通成员取用该凭据，并验证在「测试」服务详情上下文取用成功（先放宽全局二次验证，模拟已关闭验证码）
    await app.inject({
      method: 'PUT',
      url: '/api/admin/security-policy',
      headers: headers(mgr),
      payload: { requireStepUpForReveal: false, requireTotpForSensitiveActions: false },
    });
    const grantRes = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/grants`,
      headers: headers(mgr),
      payload: { membershipId: memberMembershipId, action: 'reveal' },
    });
    assert.equal(grantRes.statusCode, 200);

    const revealFromTestSvc = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/reveal`,
      headers: headers(member),
      payload: { field: 'password', intent: 'view', serviceEnvId: gammaSeId },
    });
    assert.equal(revealFromTestSvc.statusCode, 200);
    assert.equal(revealFromTestSvc.json().value, 'QA#SecretValue123');

    // 凭据归属环境可在非生产间自由修改（通用 -> 测试），但存在非生产关联时禁止直接改为生产
    const credChangeNonProd = await app.inject({
      method: 'PATCH',
      url: `/api/credentials/${credId}`,
      headers: headers(mgr),
      payload: { envId: testEnv.id, purpose: '更新后的用途说明' },
    });
    assert.equal(credChangeNonProd.statusCode, 200);
    assert.equal(credChangeNonProd.json().envId, testEnv.id);
    assert.equal(credChangeNonProd.json().bindings.length, 3);

    const credChangeProdBlocked = await app.inject({
      method: 'PATCH',
      url: `/api/credentials/${credId}`,
      headers: headers(mgr),
      payload: { envId: prodEnv.id },
    });
    assert.equal(credChangeProdBlocked.statusCode, 400);
    assert.equal(credChangeProdBlocked.json().code, 'CROSS_ENV_BINDING_FORBIDDEN');

    // === 3. 服务更改所属环境、入口变更环境与轮换历史保护 ===
    // 先完成一次历史轮换并再开启一条进行中轮换，验证环境变更绝不篡改已完成历史，并把进行中轮换标为需重确认
    const histRotRes = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/rotations`,
      headers: headers(mgr),
      payload: { note: '已完成的历史轮换' },
    });
    assert.equal(histRotRes.statusCode, 200);
    const histRot = histRotRes.json();
    for (const t of histRot.targets as Array<{ id: string }>) {
      const mkv = await app.inject({
        method: 'PATCH',
        url: `/api/rotations/${histRot.id}/targets/${t.id}`,
        headers: headers(mgr),
        payload: { status: 'verified' },
      });
      assert.equal(mkv.statusCode, 200);
    }
    const histComplete = await app.inject({
      method: 'POST',
      url: `/api/rotations/${histRot.id}/complete`,
      headers: headers(mgr),
      payload: { oldValueRevokedConfirmed: true },
    });
    assert.equal(histComplete.statusCode, 200);

    const activeRotRes = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/rotations`,
      headers: headers(mgr),
      payload: { note: '进行中的轮换任务' },
    });
    assert.equal(activeRotRes.statusCode, 200);
    const activeRot = activeRotRes.json();
    const alphaTarget = (activeRot.targets as Array<{ id: string; serviceEnvId: string }>).find(
      (t) => t.serviceEnvId === alphaSeId,
    )!;
    assert.ok(alphaTarget);
    // 先将所有目标都标为已验证，随后变更 svc1 的环境
    for (const t of activeRot.targets as Array<{ id: string }>) {
      const mkv = await app.inject({
        method: 'PATCH',
        url: `/api/rotations/${activeRot.id}/targets/${t.id}`,
        headers: headers(mgr),
        payload: { status: 'verified' },
      });
      assert.equal(mkv.statusCode, 200);
    }

    // 将 svc1（当前在通用环境，且关联了非生产凭据）修改到测试环境 -> 允许且保留关联
    const moveSvcNonProd = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${teamId}/services/${svc1.id}/environments/${alphaSeId}`,
      headers: headers(mgr),
      payload: { targetEnvId: testEnv.id },
    });
    assert.equal(moveSvcNonProd.statusCode, 200);
    assert.equal(moveSvcNonProd.json().environments.length, 1);
    assert.equal(moveSvcNonProd.json().environments[0].envId, testEnv.id);

    // 验证轮换记录：已完成的历史轮换保持原环境快照「通用」和 verified 不被篡改；进行中轮换目标自动变为 reconfirm_required 且禁止直接完成
    const rotsAfterMove = await app.inject({
      method: 'GET',
      url: `/api/credentials/${credId}/rotations`,
      headers: headers(mgr),
    });
    assert.equal(rotsAfterMove.statusCode, 200);
    const rotListAfterMove = rotsAfterMove.json().rotations as Array<{
      id: string;
      status: string;
      targets: Array<{ serviceEnvId: string; envName: string; status: string }>;
    }>;
    const histAfter = rotListAfterMove.find((r) => r.id === histRot.id)!;
    assert.equal(histAfter.status, 'completed');
    assert.equal(
      histAfter.targets.find((t) => t.serviceEnvId === alphaSeId)?.envName,
      '通用',
    );
    assert.equal(
      histAfter.targets.find((t) => t.serviceEnvId === alphaSeId)?.status,
      'verified',
    );

    const activeAfter = rotListAfterMove.find((r) => r.id === activeRot.id)!;
    const activeAlphaAfter = activeAfter.targets.find((t) => t.serviceEnvId === alphaSeId)!;
    assert.equal(activeAlphaAfter.envName, '通用');
    assert.equal(activeAlphaAfter.status, 'reconfirm_required');

    const blockedComplete = await app.inject({
      method: 'POST',
      url: `/api/rotations/${activeRot.id}/complete`,
      headers: headers(mgr),
      payload: { oldValueRevokedConfirmed: true },
    });
    assert.equal(blockedComplete.statusCode, 400);
    assert.equal(blockedComplete.json().code, 'ROTATION_TARGETS_UNVERIFIED');

    // 重新同步轮换范围后，目标快照刷新为「测试」并回到 pending 待核验
    const syncedRot = await app.inject({
      method: 'POST',
      url: `/api/rotations/${activeRot.id}/sync-bindings`,
      headers: headers(mgr),
    });
    assert.equal(syncedRot.statusCode, 200);
    const syncedAlpha = (
      syncedRot.json().targets as Array<{ serviceEnvId: string; envName: string; status: string }>
    ).find((t) => t.serviceEnvId === alphaSeId)!;
    assert.equal(syncedAlpha.envName, '测试');
    assert.equal(syncedAlpha.status, 'pending');

    // 将仍关联着非生产凭据的 svc1 改到生产环境 -> 被安全拦截，且错误文案不泄露凭据名
    const moveSvcProdBlocked = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${teamId}/services/${svc1.id}/environments/${alphaSeId}`,
      headers: headers(mgr),
      payload: { targetEnvId: prodEnv.id },
    });
    assert.equal(moveSvcProdBlocked.statusCode, 400);
    assert.equal(moveSvcProdBlocked.json().code, 'CROSS_ENV_BINDING_FORBIDDEN');
    assert.equal(moveSvcProdBlocked.body.includes('联调共享密码'), false);

    // 给 svc2 新增第二个入口后，把单个入口迁移到测试环境，再把测试环境合并回开发环境
    const addEntryRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/services/${svc2.id}/entries`,
      headers: headers(mgr),
      payload: { envId: devEnv.id, label: '管理后台', url: 'https://beta-admin.intra.example' },
    });
    assert.equal(addEntryRes.statusCode, 200);
    const secondEntryId = addEntryRes.json().environments[0].entries[1].id as string;

    const moveEntryRes = await app.inject({
      method: 'PATCH',
      url: `/api/entries/${secondEntryId}`,
      headers: headers(mgr),
      payload: { envId: testEnv.id, label: '测试管理后台' },
    });
    assert.equal(moveEntryRes.statusCode, 200);

    const svc2AfterEntryMove = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services/${svc2.id}`,
      headers: headers(mgr),
    });
    const svc2Envs = svc2AfterEntryMove.json().environments as Array<{
      serviceEnvId: string;
      envId: string;
      entries: Array<{ id: string }>;
    }>;
    assert.equal(svc2Envs.length, 2);
    const svc2TestSe = svc2Envs.find((e) => e.envId === testEnv.id)!;
    assert.equal(svc2TestSe.entries.length, 1);

    // 合并测试环境回开发环境：入口应合并且不留空环境
    const mergeEnvRes = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${teamId}/services/${svc2.id}/environments/${svc2TestSe.serviceEnvId}`,
      headers: headers(mgr),
      payload: { targetEnvId: devEnv.id },
    });
    assert.equal(mergeEnvRes.statusCode, 200);
    assert.equal(mergeEnvRes.json().environments.length, 1);
    assert.equal(mergeEnvRes.json().environments[0].envId, devEnv.id);
    assert.equal(mergeEnvRes.json().environments[0].entries.length, 2);

    // === 4. 用户自主修改个人密码 + 会话轮换下线其他设备 ===
    // 成员在另一台设备登录第二个会话
    const otherLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: member.username, password: member.password },
    });
    assert.equal(otherLogin.statusCode, 200);
    const otherCookie = extractCookie(otherLogin);

    // 当前密码错误 -> 401
    const wrongCurrent = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: headers(member),
      payload: { currentPassword: 'WrongPassword123', newPassword: 'New#Password2026' },
    });
    assert.equal(wrongCurrent.statusCode, 401);

    // 新旧密码相同 -> 400
    const samePass = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: headers(member),
      payload: { currentPassword: member.password, newPassword: member.password },
    });
    assert.equal(samePass.statusCode, 400);

    // 正确修改密码 -> 成功且下发新会话，另一台设备会话失效
    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: headers(member),
      payload: { currentPassword: member.password, newPassword: 'New#Password2026' },
    });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json().authenticated, true);
    const rotatedCookie = extractCookie(changed);
    assert.ok(rotatedCookie && rotatedCookie !== member.cookie);

    const otherDeviceSession = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: otherCookie },
    });
    assert.equal(otherDeviceSession.json().authenticated, false);

    // 新会话继续保持有效，旧密码无法登录，新密码可正常登录且凭据授权保留
    const currentDeviceSession = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: rotatedCookie },
    });
    assert.equal(currentDeviceSession.json().authenticated, true);

    const oldPwLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: member.username, password: member.password },
    });
    assert.equal(oldPwLogin.statusCode, 401);

    const newPwLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: member.username, password: 'New#Password2026' },
    });
    assert.equal(newPwLogin.statusCode, 200);
    const reloginReveal = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credId}/reveal`,
      headers: {
        cookie: extractCookie(newPwLogin),
        'x-csrf-token': newPwLogin.json().csrfToken,
      },
      payload: { field: 'username', intent: 'view', serviceEnvId: gammaSeId },
    });
    assert.equal(reloginReveal.statusCode, 200);
    assert.equal(reloginReveal.json().value, 'qa_admin');

    // === 5. 删除凭据：统一 404 响应、清除密文并保留历史授权/轮换与审计记录 ===
    // 普通成员无权删除与访问不存在凭据返回一致 404，防止探测凭据编号
    const memberDeleteBlocked = await app.inject({
      method: 'DELETE',
      url: `/api/credentials/${credId}`,
      headers: {
        cookie: extractCookie(newPwLogin),
        'x-csrf-token': newPwLogin.json().csrfToken,
      },
    });
    const nonexistentDelete = await app.inject({
      method: 'DELETE',
      url: '/api/credentials/crd_does_not_exist',
      headers: {
        cookie: extractCookie(newPwLogin),
        'x-csrf-token': newPwLogin.json().csrfToken,
      },
    });
    assert.equal(memberDeleteBlocked.statusCode, 404);
    assert.equal(nonexistentDelete.statusCode, 404);
    assert.equal(memberDeleteBlocked.json().error, nonexistentDelete.json().error);

    // 授权负责人执行删除 -> 200，返回清理计数
    const delCredRes = await app.inject({
      method: 'DELETE',
      url: `/api/credentials/${credId}`,
      headers: headers(mgr),
    });
    assert.equal(delCredRes.statusCode, 200, delCredRes.body);
    assert.equal(delCredRes.json().ok, true);
    assert.equal(delCredRes.json().deletedBindingCount, 3);
    assert.ok(delCredRes.json().deletedGrantCount >= 1);

    // 删除后凭据不可再查询/取用，密文已彻底清空，但历史授权（已全部撤销）、历史轮换（已完成保留、进行中中止）与审计留痕均保留
    const getDeleted = await app.inject({
      method: 'GET',
      url: `/api/credentials/${credId}`,
      headers: headers(mgr),
    });
    assert.equal(getDeleted.statusCode, 404);

    const credRowAfterDelete = appDb.db
      .prepare(
        'SELECT status, deleted_at, payload_envelope_json, available_fields_json, master_key_id FROM credentials WHERE id = ?',
      )
      .get(credId) as {
      status: string;
      deleted_at: number | null;
      payload_envelope_json: string;
      available_fields_json: string;
      master_key_id: string;
    };
    assert.equal(credRowAfterDelete.status, 'disabled');
    assert.ok(credRowAfterDelete.deleted_at !== null);
    assert.equal(credRowAfterDelete.payload_envelope_json, '');
    assert.equal(credRowAfterDelete.available_fields_json, '[]');
    assert.equal(credRowAfterDelete.master_key_id, '');

    assert.equal(
      (appDb.db.prepare('SELECT COUNT(*) AS c FROM credential_bindings WHERE credential_id = ?').get(credId) as { c: number }).c,
      0,
    );
    assert.ok(
      (appDb.db.prepare('SELECT COUNT(*) AS c FROM credential_grants WHERE credential_id = ?').get(credId) as { c: number }).c >= 1,
      '历史授权记录应保留',
    );
    assert.equal(
      (appDb.db.prepare('SELECT COUNT(*) AS c FROM credential_grants WHERE credential_id = ? AND revoked_at IS NULL').get(credId) as { c: number }).c,
      0,
      '全部有效授权应已撤销',
    );
    assert.equal(
      (appDb.db.prepare("SELECT COUNT(*) AS c FROM credential_rotations WHERE credential_id = ? AND status = 'completed'").get(credId) as { c: number }).c,
      1,
      '已完成轮换历史应保留',
    );
    assert.equal(
      (appDb.db.prepare("SELECT COUNT(*) AS c FROM credential_rotations WHERE credential_id = ? AND status = 'cancelled'").get(credId) as { c: number }).c,
      1,
      '进行中轮换应标记为 cancelled 并保留',
    );
    const delAudit = appDb.db
      .prepare("SELECT action, object_id FROM audit_events WHERE object_id = ? AND action = '删除凭据'")
      .get(credId) as { action: string; object_id: string } | undefined;
    assert.ok(delAudit, '删除凭据应保留审计留痕');
    assert.equal(appDb.runIntegrityChecks().foreignKeysOk, true);

    // 存在已清除密文的凭据时，主密钥换代仍可正常完成且跳过空密文记录
    const mk2 = generateMasterKeyMaterial('mk_ux_2');
    const rotatedKeyRing = new MasterKeyRing(
      { id: mk2.id, key: mk2.key },
      [{ id: mk.id, key: mk.key }],
    );
    const keyRotRes = OpsService.rotateMasterKey(appDb, rotatedKeyRing);
    assert.equal(keyRotRes.completed, true);
    assert.equal(keyRotRes.targetMasterKeyId, 'mk_ux_2');

    // === 6. 服务操作说明文档（Markdown）：创建时选填、详情返回、单独更新并记录审计 ===
    const initialMd = '## 运维步骤\n\n- 执行 `kubectl get pods`\n- 检查健康端口';
    const docSvcRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/services`,
      headers: headers(mgr),
      payload: {
        name: '文档示例服务',
        groupName: '业务系统',
        envId: testEnv.id,
        entryLabel: '控制台',
        entryUrl: 'https://doc-svc.intra.example',
        description: '卡片一句话摘要',
        runbookMd: initialMd,
      },
    });
    assert.equal(docSvcRes.statusCode, 200, docSvcRes.body);
    const docSvcId = docSvcRes.json().id as string;
    assert.equal(docSvcRes.json().runbookMd, initialMd);

    const updatedMd = '## 新版操作说明\n\n| 步骤 | 命令 |\n| --- | --- |\n| 重启 | `systemctl restart app` |';
    const patchDocRes = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${teamId}/services/${docSvcId}`,
      headers: headers(mgr),
      payload: { runbookMd: updatedMd },
    });
    assert.equal(patchDocRes.statusCode, 200, patchDocRes.body);
    assert.equal(patchDocRes.json().runbookMd, updatedMd);
    assert.equal(patchDocRes.json().description, '卡片一句话摘要');

    const docAudit = appDb.db
      .prepare("SELECT action FROM audit_events WHERE object_id = ? AND action = '更新服务操作文档'")
      .get(docSvcId) as { action: string } | undefined;
    assert.ok(docAudit, '单独更新文档应记录「更新服务操作文档」审计');

    // === 7. 自定义服务分组增删改：权限校验、重命名级联同步、非空删除迁移 ===
    const listGrp1 = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/service-groups`,
      headers: headers(mgr),
    });
    assert.equal(listGrp1.statusCode, 200);
    assert.equal(listGrp1.json().groups.length, 4);

    // 普通成员无权新增分组 -> 403
    const memAddGrpDenied = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/service-groups`,
      headers: {
        cookie: extractCookie(newPwLogin),
        'x-csrf-token': newPwLogin.json().csrfToken,
      },
      payload: { name: 'AI 平台', color: '#e15b75' },
    });
    assert.equal(memAddGrpDenied.statusCode, 403);

    // 新增自定义分组 -> 200，重复名称 -> 409
    const addGrpRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/service-groups`,
      headers: headers(mgr),
      payload: { name: 'AI 平台', color: '#e15b75' },
    });
    assert.equal(addGrpRes.statusCode, 200, addGrpRes.body);
    const aiGroupId = addGrpRes.json().id as string;

    const dupGrpRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/service-groups`,
      headers: headers(mgr),
      payload: { name: 'AI 平台', color: '#7b61ff' },
    });
    assert.equal(dupGrpRes.statusCode, 409);

    // 将文档示例服务归入新分组「AI 平台」
    const assignAiGrp = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${teamId}/services/${docSvcId}`,
      headers: headers(mgr),
      payload: { groupName: 'AI 平台' },
    });
    assert.equal(assignAiGrp.statusCode, 200);
    assert.equal(assignAiGrp.json().groupName, 'AI 平台');

    // 重命名分组「AI 平台」->「智能体平台」：所属服务同步变更
    const renameGrpRes = await app.inject({
      method: 'PATCH',
      url: `/api/teams/${teamId}/service-groups/${aiGroupId}`,
      headers: headers(mgr),
      payload: { name: '智能体平台', color: '#0ea5e9' },
    });
    assert.equal(renameGrpRes.statusCode, 200, renameGrpRes.body);
    assert.equal(renameGrpRes.json().serviceCount, 1);

    const svcAfterRename = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services/${docSvcId}`,
      headers: headers(mgr),
    });
    assert.equal(svcAfterRename.json().groupName, '智能体平台');

    // 非空分组不传 targetGroupId 拒绝删除 -> 400
    const delNonEmptyBlocked = await app.inject({
      method: 'DELETE',
      url: `/api/teams/${teamId}/service-groups/${aiGroupId}`,
      headers: headers(mgr),
      payload: {},
    });
    assert.equal(delNonEmptyBlocked.statusCode, 400);
    assert.equal(delNonEmptyBlocked.json().code, 'GROUP_NOT_EMPTY');

    // 指定 targetGroupId 迁移并删除 -> 200，原分组下的服务迁移到目标分组
    const bizGroupId = (listGrp1.json().groups as Array<{ id: string; name: string }>).find(
      (g) => g.name === '业务系统',
    )!.id;
    const delWithMigrate = await app.inject({
      method: 'DELETE',
      url: `/api/teams/${teamId}/service-groups/${aiGroupId}`,
      headers: headers(mgr),
      payload: { targetGroupId: bizGroupId },
    });
    assert.equal(delWithMigrate.statusCode, 200, delWithMigrate.body);
    assert.equal(delWithMigrate.json().migratedCount, 1);
    assert.equal(delWithMigrate.json().targetGroupName, '业务系统');

    const svcAfterMigrate = await app.inject({
      method: 'GET',
      url: `/api/teams/${teamId}/services/${docSvcId}`,
      headers: headers(mgr),
    });
    assert.equal(svcAfterMigrate.json().groupName, '业务系统');

    // === 7b. 分组单请求原子重排（即使同为 sort_order=0 也不产生负数）& 空分组含待审建议删除防护 ===
    const groupsNow = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamId}/service-groups`,
        headers: headers(mgr),
      })
    ).json().groups as Array<{ id: string; name: string; sortOrder: number }>;
    // 人为将前两个分组的 sort_order 设为 0，验证原子重排可稳定交换且生成正序步长
    appDb.db
      .prepare('UPDATE service_groups SET sort_order = 0 WHERE id IN (?, ?)')
      .run(groupsNow[0]!.id, groupsNow[1]!.id);
    const reorderedIds = [
      groupsNow[1]!.id,
      groupsNow[0]!.id,
      ...groupsNow.slice(2).map((g) => g.id),
    ];
    const reorderRes = await app.inject({
      method: 'PUT',
      url: `/api/teams/${teamId}/service-groups/order`,
      headers: headers(mgr),
      payload: { groupIds: reorderedIds },
    });
    assert.equal(reorderRes.statusCode, 200, reorderRes.body);
    const reorderedGroups = reorderRes.json().groups as Array<{ id: string; sortOrder: number }>;
    assert.deepEqual(
      reorderedGroups.map((g) => g.id),
      reorderedIds,
    );
    assert.ok(reorderedGroups.every((g) => g.sortOrder > 0));

    // 新建空分组并提交一条指向它的待审批 MCP 服务建议 -> 禁止无迁移删除；指定迁移目标后建议同步迁移
    const emptyGrpRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/service-groups`,
      headers: headers(mgr),
      payload: { name: '待审分组', color: '#f97316' },
    });
    assert.equal(emptyGrpRes.statusCode, 200);
    const emptyGrpId = emptyGrpRes.json().id as string;

    const propTestRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamId}/mcp/test`,
      headers: headers(mgr),
      payload: {
        tool: 'propose_service',
        args: {
          name: '待审分组示例服务',
          url: 'https://pending-grp.intra.example',
          env: '测试',
          group: '待审分组',
        },
        allowedTools: ['propose_service'],
      },
    });
    assert.equal(propTestRes.statusCode, 200);
    assert.equal(propTestRes.json().isError, false);

    const groupsWithPending = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamId}/service-groups`,
        headers: headers(mgr),
      })
    ).json().groups as Array<{ id: string; serviceCount: number; pendingProposalCount: number }>;
    const pendingGrpDto = groupsWithPending.find((g) => g.id === emptyGrpId)!;
    assert.equal(pendingGrpDto.serviceCount, 0);
    assert.equal(pendingGrpDto.pendingProposalCount, 1);

    const delPendingNoTarget = await app.inject({
      method: 'DELETE',
      url: `/api/teams/${teamId}/service-groups/${emptyGrpId}`,
      headers: headers(mgr),
      payload: {},
    });
    assert.equal(delPendingNoTarget.statusCode, 400);
    assert.equal(delPendingNoTarget.json().code, 'GROUP_NOT_EMPTY');

    const delPendingWithTarget = await app.inject({
      method: 'DELETE',
      url: `/api/teams/${teamId}/service-groups/${emptyGrpId}`,
      headers: headers(mgr),
      payload: { targetGroupId: bizGroupId },
    });
    assert.equal(delPendingWithTarget.statusCode, 200, delPendingWithTarget.body);
    assert.equal(delPendingWithTarget.json().migratedProposalCount, 1);

    const propsAfterGroupDel = (
      await app.inject({
        method: 'GET',
        url: `/api/teams/${teamId}/mcp/proposals`,
        headers: headers(mgr),
      })
    ).json().proposals as Array<{ serviceName: string; groupName: string }>;
    assert.equal(
      propsAfterGroupDel.find((p) => p.serviceName === '待审分组示例服务')?.groupName,
      '业务系统',
    );
  } finally {
    await app.close();
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('兼容旧版数据库在线升级：自动迁移 credential_bindings 外键并创建 user_service_orders', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-migrate-test-'));
  const dbPath = path.join(tmpDir, 'legacy.db');
  const mk = generateMasterKeyMaterial('mk_mig_1');
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });

  try {
    const { appDb: initial } = AppDatabase.initializeNew(dbPath, keyRing);
    // 将数据库回退到旧版结构（3 列外键 + 无 user_service_orders）
    initial.db.exec('PRAGMA foreign_keys = OFF;');
    initial.db.exec(`
      DROP TABLE IF EXISTS user_service_orders;
      DROP TABLE credential_bindings;
      CREATE TABLE credential_bindings (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        env_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        service_env_id TEXT NOT NULL,
        usage_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE(credential_id, service_env_id),
        FOREIGN KEY (credential_id, team_id, env_id) REFERENCES credentials(id, team_id, env_id) ON DELETE CASCADE,
        FOREIGN KEY (service_env_id, team_id, env_id) REFERENCES service_environments(id, team_id, env_id) ON DELETE CASCADE
      );
    `);
    initial.db.exec('PRAGMA foreign_keys = ON;');
    initial.close();

    // 重新以 openAndVerify 打开，应自动无损迁移并通过完整性校验
    const migrated = AppDatabase.openAndVerify(dbPath, keyRing);
    try {
      const checks = migrated.runIntegrityChecks();
      assert.equal(checks.integrityOk, true);
      assert.equal(checks.foreignKeysOk, true);
      const bindingSql = (
        migrated.db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'credential_bindings'")
          .get() as { sql: string }
      ).sql;
      assert.ok(bindingSql.includes('REFERENCES credentials(id, team_id)'));
      assert.ok(!bindingSql.includes('REFERENCES credentials(id, team_id, env_id)'));

      const orderTable = migrated.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_service_orders'")
        .get();
      assert.ok(orderTable);
    } finally {
      migrated.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
