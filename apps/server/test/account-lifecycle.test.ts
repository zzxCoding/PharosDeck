import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { generateCurrentTotp, generateId, generateMasterKeyMaterial, MasterKeyRing } from '../src/crypto/index.js';
import { AppDatabase } from '../src/db/database.js';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-account-'));
  const keyRing = new MasterKeyRing(generateMasterKeyMaterial());
  const config = loadConfig({
    dataDir: root, dbPath: path.join(root, 'accounts.db'), webDistDir: path.join(root, 'no-web'),
    cookieSecure: false, fastKdfForTests: true,
  });
  const { appDb } = AppDatabase.initializeNew(config.dbPath, keyRing);
  const { app, services } = await createApp({ config, appDb, keyRing });
  t.after(async () => {
    await app.close();
    appDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const username = 'lifecycle_admin';
  const password = randomBytes(16).toString('hex');
  const admin = services.identity.createPlatformUser(
    { username, displayName: '测试管理员', isPlatformAdmin: true },
    { userId: null, displayName: '测试初始化' }, generateId('req'),
  );
  const auth = (url: string, payload: object) => app.inject({ method: 'POST', url: '/api/auth/' + url, payload });
  const verify = (res: Awaited<ReturnType<typeof auth>>) => {
    assert.equal(res.statusCode, 200, res.json().code ?? '请求失败');
    return res.json();
  };
  verify(await auth('activate', { username, password, activationCode: admin.activationCode }));
  const session = await auth('login', { username, password });
  let headers = { cookie: session.cookies[0]!.name + '=' + session.cookies[0]!.value, 'x-csrf-token': verify(session).csrfToken };
  const post = (url: string, payload?: object) => app.inject({ method: 'POST', url: '/api/' + url, headers, payload });
  const enrollment = verify(await post('auth/totp/enroll', { password }));
  const confirmed = await post('auth/totp/confirm', { password, totpCode: generateCurrentTotp(enrollment.secretBase32) });
  headers = { cookie: confirmed.cookies[0]!.name + '=' + confirmed.cookies[0]!.value, 'x-csrf-token': verify(confirmed).session.csrfToken };
  const create = async (name: string) => verify(await post('admin/users', { username: name, displayName: '新成员', isPlatformAdmin: false }));
  const bindMemberTotp = async (username: string, password: string) => {
    const login = await auth('login', { username, password });
    const member = {
      cookie: login.cookies[0]!.name + '=' + login.cookies[0]!.value, 'x-csrf-token': verify(login).csrfToken,
    };
    const asMember = (path: string, payload: object) => app.inject({
      method: 'POST', url: '/api/' + path, payload, headers: member,
    });
    const { secretBase32 } = verify(await asMember('auth/totp/enroll', { password }));
    const response = await asMember('auth/totp/confirm', { password, totpCode: generateCurrentTotp(secretBase32) });
    const { session, recoveryCodes } = verify(response);
    member.cookie = response.cookies[0]!.name + '=' + response.cookies[0]!.value;
    member['x-csrf-token'] = session.csrfToken;
    return { asMember, recoveryCodes, secretBase32 };
  };
  return { app, appDb, auth, post, verify, create, bindMemberTotp, headers, admin, identity: services.identity };
}

for (const length of [16, 8]) {
  test(`新成员重发激活码后可用新码设置 ${length} 位密码并登录`, async (t) => {
    const { auth, post, verify, create } = await fixture(t);
    const username = 'new_member';
    const created = await create(username);
    const reset = verify(await post('admin/users/' + created.user.id + '/reset'));
    const password = randomBytes(16).toString('hex').slice(0, length);
    const activate = (activationCode: string) => auth('activate', { username, activationCode, password });
    assert.notEqual((await activate(created.activationCode)).statusCode, 200);
    verify(await activate(reset.activationCode));
    assert.notEqual((await activate(reset.activationCode)).statusCode, 200);
    assert.equal(verify(await auth('login', { username, password })).authenticated, true);
  });
}

test('管理员重发的激活码即使填到恢复入口也只能使用一次', async (t) => {
  const { auth, post, verify, create } = await fixture(t);
  const username = 'reset_member';
  const { user } = await create(username);
  const { activationCode, expiresAt } = verify(await post('admin/users/' + user.id + '/reset'));
  assert(Math.abs(expiresAt - Date.now() - 86400000) < 5000);
  const newPassword = randomBytes(10).toString('hex');
  const recover = () => auth('recover', { username, recoveryCode: activationCode, newPassword });
  verify(await recover());
  assert.notEqual((await recover()).statusCode, 200);
  assert.equal(verify(await auth('login', { username, password: newPassword })).authenticated, true);
});

test('全局最短密码长度即时生效，短密码不消耗有效激活码，旧密码仍能登录', async (t) => {
  const { app, appDb, headers, auth, create, post, verify } = await fixture(t);
  const policy = (minLength: number) => app.inject({
    method: 'PUT', url: '/api/admin/password-policy', headers, payload: { minLength },
  });
  const current = async () => verify(await app.inject({ method: 'GET', url: '/api/auth/password-policy' }));
  assert.equal((await current()).minLength, 8);
  assert.equal((await policy(7)).statusCode, 400);
  assert.equal((await policy(65)).statusCode, 400);
  const username = 'policy_member';
  const { user, activationCode } = await create(username);
  const password = randomBytes(4).toString('hex');
  verify(await policy(14));
  assert.equal((await current()).minLength, 14);
  assert.deepEqual(appDb.getPlatformSetting('password_policy'), { minLength: 14 });
  const activate = () => auth('activate', { username, activationCode, password });
  assert.equal((await activate()).statusCode, 400);
  assert.equal((await post('admin/users/' + user.id + '/password', { newPassword: password })).statusCode, 400);
  verify(await policy(8));
  verify(await activate());
  verify(await policy(12));
  assert.equal(verify(await auth('login', { username, password })).authenticated, true);
});

test('管理员直接设密，旧激活码、旧密码、旧会话失效；移除后同名新用户没有旧身份', async (t) => {
  const { app, appDb, headers, auth, create, post, verify, admin } = await fixture(t);
  const username = 'reusable_member';
  const { user, activationCode } = await create(username);
  const endpoint = 'admin/users/' + user.id;
  const remove = (id: string, name: string) => app.inject({
    method: 'DELETE', url: '/api/admin/users/' + id, headers, payload: { username: name },
  });
  const password = randomBytes(4).toString('hex');
  const newPassword = randomBytes(12).toString('hex');
  assert.equal((await remove(admin.user.id, admin.user.username)).statusCode, 400);
  assert.equal((await post('admin/users/' + admin.user.id + '/password', { newPassword })).statusCode, 400);
  const team = verify(await post('admin/teams', { name: '团队甲', slug: 'team-test', initialManagerUserId: admin.user.id }));
  verify(await post('teams/' + team.teamId + '/members', { userId: user.id, roles: ['member'] }));
  verify(await post(endpoint + '/password', { newPassword: password }));
  assert.notEqual((await auth('activate', { username, activationCode, password })).statusCode, 200);
  const login = await auth('login', { username, password });
  assert.equal(verify(login).teams.length, 1);
  const member = { cookie: login.cookies[0]!.name + '=' + login.cookies[0]!.value, 'x-csrf-token': login.json().csrfToken };
  assert.equal((await app.inject({ method: 'POST', url: '/api/' + endpoint + '/password', headers: member, payload: { newPassword } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/' + endpoint, headers: member, payload: { username } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/password-policy', headers: member, payload: { minLength: 15 } })).statusCode, 403);
  verify(await post(endpoint + '/password', { newPassword }));
  const session = await app.inject({ method: 'GET', url: '/api/session', headers: member });
  assert.equal(session.json().authenticated, false);
  assert.equal((await auth('login', { username, password })).statusCode, 401);
  verify(await auth('login', { username, password: newPassword }));
  assert.equal((await remove(user.id, 'wrong_name')).statusCode, 400);
  verify(await remove(user.id, username));
  assert.equal((await post(endpoint + '/reset')).statusCode, 404);
  assert.equal((await auth('login', { username, password: newPassword })).statusCode, 401);
  const next = await create(username);
  assert.notEqual(next.user.id, user.id);
  verify(await auth('activate', { username, activationCode: next.activationCode, password }));
  assert.equal(verify(await auth('login', { username, password })).teams.length, 0);
  const users = verify(await app.inject({ method: 'GET', url: '/api/admin/users', headers })).users;
  assert(!users.some((item: { id: string }) => item.id === user.id));
  assert(appDb.db.prepare("SELECT 1 FROM team_memberships WHERE user_id = ? AND status = 'removed'").get(user.id));
  assert(appDb.db.prepare('SELECT 1 FROM audit_events WHERE actor_user_id = ?').get(user.id));
  assert(appDb.db.prepare("SELECT 1 FROM audit_events WHERE object_id = ? AND action = '移除平台账号'").get(user.id));
  // 回退到没有移除逻辑的旧程序，也不能把原身份恢复为待激活。
  assert.throws(() => appDb.db.prepare("UPDATE users SET status = 'pending_activation' WHERE id = ?").run(user.id), /CHECK/);
  assert(appDb.runIntegrityChecks().foreignKeysOk);
});

test('移除账号保留业务凭据、责任人记录和交接清单，撤销凭据授权与 MCP 连接', async (t) => {
  const { app, appDb, headers, auth, create, post, verify, admin, bindMemberTotp } = await fixture(t);
  const username = 'owner_member';
  const { user, activationCode } = await create(username);
  const password = randomBytes(8).toString('hex');
  verify(await auth('activate', { username, activationCode, password }));
  const team = verify(await post('admin/teams', {
    name: '交接团队', slug: 'handover', initialManagerUserId: admin.user.id, mcpEnabled: true,
  }));
  const prefix = 'teams/' + team.teamId;
  const { membershipId } = verify(await post(prefix + '/members', { userId: user.id, roles: ['member'] }));
  const credential = verify(await post(prefix + '/credentials', {
    envId: team.environments[0].id, name: '交接密钥', kind: 'api_key', ownerMembershipId: membershipId,
    payload: { secret: randomBytes(16).toString('hex') },
  }));
  const { asMember } = await bindMemberTotp(username, password);
  const connection = verify(await asMember(prefix + '/mcp/connections', {
    clientName: '交接客户端', allowedTools: ['search_services'],
  })).connection;
  verify(await post('credentials/' + credential.id + '/grants', { membershipId, action: 'reveal' }));
  const before = appDb.db.prepare('SELECT payload_envelope_json FROM credentials WHERE id = ?').get(credential.id);
  verify(await app.inject({ method: 'DELETE', url: '/api/admin/users/' + user.id, headers, payload: { username } }));
  const after = appDb.db.prepare('SELECT * FROM credentials WHERE id = ?').get(credential.id);
  assert(after && after.payload_envelope_json === before?.payload_envelope_json);
  assert.equal(after.owner_membership_id, membershipId);
  assert(appDb.db.prepare('SELECT revoked_at FROM credential_grants WHERE membership_id = ?').get(membershipId)?.revoked_at);
  assert(appDb.db.prepare('SELECT revoked_at FROM mcp_connections WHERE id = ?').get(connection.id)?.revoked_at);
  const checklist = appDb.db.prepare('SELECT items_json FROM handover_checklists WHERE target_user_id = ?').get(user.id);
  assert.equal(JSON.parse(String(checklist?.items_json))[0].credentialId, credential.id);
  assert(appDb.runIntegrityChecks().foreignKeysOk);
});

test('直接设密保留动态口令、注销恢复码，冻结后不能直接设密，唯一负责人不能被移除', async (t) => {
  const { app, headers, auth, create, post, verify, bindMemberTotp } = await fixture(t);
  const username = 'grant_lead';
  const { user, activationCode } = await create(username);
  const password = randomBytes(8).toString('hex');
  verify(await auth('activate', { username, activationCode, password }));
  const { secretBase32, recoveryCodes } = await bindMemberTotp(username, password);
  const newPassword = randomBytes(8).toString('hex');
  const endpoint = 'admin/users/' + user.id;
  verify(await post(endpoint + '/password', { newPassword }));
  assert.equal((await auth('login', { username, password: newPassword })).json().code, 'TOTP_REQUIRED');
  assert.equal((await auth('recover', { username, recoveryCode: recoveryCodes[0], newPassword })).statusCode, 400);
  verify(await auth('login', {
    username, password: newPassword, totpCode: generateCurrentTotp(secretBase32, Date.now() + 30_000),
  }));
  verify(await post('admin/teams', { name: '团队乙', slug: 'blocked', initialManagerUserId: user.id }));
  const result = await app.inject({ method: 'DELETE', url: '/api/' + endpoint, headers, payload: { username } });
  assert.equal(result.json().code, 'LAST_GRANT_MANAGER');
  verify(await post(endpoint + '/freeze'));
  assert.equal((await post(endpoint + '/password', { newPassword })).json().code, 'ACCOUNT_INACTIVE');
});

test('重置后不能用旧会话的验证结果创建新会话或绑定动态口令', async (t) => {
  const { auth, create, post, verify, identity } = await fixture(t);
  const username = 'session_member';
  const { user, activationCode } = await create(username);
  const password = randomBytes(8).toString('hex');
  verify(await auth('activate', { username, activationCode, password }));
  const session = await auth('login', { username, password });
  const ctx = identity.authenticateSession(session.cookies[0]!.value)!;
  verify(await post('admin/users/' + user.id + '/password', { newPassword: randomBytes(8).toString('hex') }));
  await assert.rejects(identity.stepUpVerify(ctx, { password }, '', generateId('req')), { statusCode: 401 });
  await assert.rejects(identity.startTotpEnrollment(ctx, password, generateId('req')), { statusCode: 401 });
});

test('兼容旧安装，数据表升级可重复执行且保留原账号', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-account-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keyRing = new MasterKeyRing(generateMasterKeyMaterial());
  const dbPath = path.join(root, 'accounts.db');
  const { appDb } = AppDatabase.initializeNew(dbPath, keyRing);
  appDb.db.exec(`
    ALTER TABLE users DROP COLUMN removed_at;
    INSERT INTO users (id, username, display_name, status, created_at, updated_at)
      VALUES ('usr-existing', 'existing_member', '旧成员', 'active', 1, 1);
  `);
  appDb.close();
  for (let i = 0; i < 2; i++) {
    const reopened = AppDatabase.openAndVerify(dbPath, keyRing);
    try {
      const row = reopened.db.prepare("SELECT username FROM users WHERE id = 'usr-existing' AND removed_at IS NULL").get();
      assert.equal(row?.username, 'existing_member');
      assert.throws(() => reopened.db.exec("UPDATE users SET removed_at = 1 WHERE id = 'usr-existing'"), /CHECK/);
      assert(reopened.runIntegrityChecks().foreignKeysOk);
    } finally {
      reopened.close();
    }
  }
});
