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
import { fetchAndCacheSiteFavicon } from '../src/modules/catalog/favicon-fetcher.js';

// Real 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const DIRTY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" onload="alert(1)"><script>alert(2)</script><circle cx="8" cy="8" r="6" fill="#7b61ff"/></svg>`;

function extractCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const hit = list.find((s) => String(s).startsWith(`${SESSION_COOKIE_NAME}=`));
  return hit ? String(hit).split(';')[0]! : '';
}

test('Site favicon fetch, batch multi-select grants, and unified credential verification switches', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-feat-test-'));
  const mk = generateMasterKeyMaterial('mk_feat_1');
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
  const config = loadConfig({
    dataDir: path.join(tmpDir, 'data'),
    backupDir: path.join(tmpDir, 'backup'),
    secretsDir: path.join(tmpDir, 'secrets'),
    dbPath: path.join(tmpDir, 'data', 'service-router.db'),
    webDistDir: path.join(tmpDir, 'no-web'),
    cookieSecure: false,
    fastKdfForTests: true,
    allowedHostPatterns: ['127.0.0.1', 'localhost', '*.intra.example'],
    legacyHttpHosts: ['127.0.0.1', 'localhost'],
    allowProbeExternalHosts: false,
  });

  const { appDb } = AppDatabase.initializeNew(config.dbPath, keyRing);
  // 模拟旧版已保存入口规则，运行配置中的检测限制仍应生效。
  const legacyPolicy = {
    allowedHostPatterns: config.allowedHostPatterns,
    legacyHttpHosts: config.legacyHttpHosts,
    allowHttpForAllowedHosts: config.allowHttpForAllowedHosts,
  };
  appDb.setPlatformSetting('url_policy', legacyPolicy, null);
  const { app, services } = await createApp({ config, appDb, keyRing });

  try {
    const createUser = async (username: string, displayName: string, isAdmin: boolean, withTotp: boolean) => {
      const password = 'Strong#Password2026';
      const created = services.identity.createPlatformUser(
        { username, displayName, jobTitle: '研发', isPlatformAdmin: isAdmin },
        { userId: null, displayName: 'setup' },
        generateId('req'),
      );
      await services.identity.activateAccount(
        { username, activationCode: created.activationCode, password },
        generateId('req'),
      );
      let loginRes = await app.inject({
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

    const admin = await createUser('admin_f', '管理员', true, true);
    const memberNoTotp = await createUser('member_nototp', '无口令成员', false, false);

    const policyAfterUpgrade = await app.inject({ url: '/api/admin/url-policy', headers: headers(admin) });
    assert.equal(policyAfterUpgrade.statusCode, 200);
    assert.equal(policyAfterUpgrade.json().allowProbeExternalHosts, false);
    const legacySave = await app.inject({
      method: 'PUT', url: '/api/admin/url-policy', headers: headers(admin), payload: legacyPolicy,
    });
    assert.equal(legacySave.statusCode, 200);
    assert.equal(legacySave.json().allowProbeExternalHosts, false);

    // Create Team A & Team B
    const teamARes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: headers(admin),
      payload: { name: '团队甲', slug: 'team-a', initialManagerUserId: admin.userId, mcpEnabled: true },
    });
    assert.equal(teamARes.statusCode, 200);
    const teamAId = teamARes.json().teamId as string;

    const teamBRes = await app.inject({
      method: 'POST',
      url: '/api/admin/teams',
      headers: headers(admin),
      payload: { name: '团队乙', slug: 'team-b', initialManagerUserId: admin.userId, mcpEnabled: true },
    });
    assert.equal(teamBRes.statusCode, 200);
    const teamBId = teamBRes.json().teamId as string;

    const addMemRes = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamAId}/members`,
      headers: headers(admin),
      payload: { userId: memberNoTotp.userId, roles: ['member'] },
    });
    assert.equal(addMemRes.statusCode, 200);
    const memberAMembershipId = addMemRes.json().membershipId as string;

    const envsA = (
      await app.inject({ method: 'GET', url: `/api/teams/${teamAId}/environments`, headers: headers(admin) })
    ).json().environments;
    const envsB = (
      await app.inject({ method: 'GET', url: `/api/teams/${teamBId}/environments`, headers: headers(admin) })
    ).json().environments;

    // Create 2 credentials in Team A + 1 credential in Team B
    const createCred = async (teamId: string, envId: string, name: string, secret: string) => {
      const r = await app.inject({
        method: 'POST',
        url: `/api/teams/${teamId}/credentials`,
        headers: headers(admin),
        payload: { envId, name, kind: 'api_key', payload: { secret } },
      });
      assert.equal(r.statusCode, 200);
      return r.json().id as string;
    };

    const credA1 = await createCred(teamAId, envsA[0].id, '凭据一', 'SECRET-ALPHA-1');
    const credA2 = await createCred(teamAId, envsA[0].id, '凭据二', 'SECRET-BETA-2');
    const credB1 = await createCred(teamBId, envsB[0].id, '团队乙凭据', 'SECRET-TEAM-B');

    // 1. Batch multi-select grants: cross-team credential must reject atomically
    const crossBatch = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamAId}/grants/batch`,
      headers: headers(admin),
      payload: { membershipId: memberAMembershipId, credentialIds: [credA1, credB1], action: 'reveal' },
    });
    assert.equal(crossBatch.statusCode, 404);

    // Self-grant batch must be rejected with 403
    const adminMembership = (
      await app.inject({ method: 'GET', url: `/api/teams/${teamAId}/members`, headers: headers(admin) })
    ).json().members.find((m: { userId: string }) => m.userId === admin.userId);
    const selfBatch = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamAId}/grants/batch`,
      headers: headers(admin),
      payload: { membershipId: adminMembership.membershipId, credentialIds: [credA1, credA2], action: 'reveal' },
    });
    assert.equal(selfBatch.statusCode, 403);

    // Legitimate batch grant of 2 credentials succeeds atomically
    const okBatch = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamAId}/grants/batch`,
      headers: headers(admin),
      payload: { membershipId: memberAMembershipId, credentialIds: [credA1, credA2], action: 'reveal' },
    });
    assert.equal(okBatch.statusCode, 200);
    assert.equal(okBatch.json().count, 2);

    // 2. Unified credential verification switch
    // Default policy (both ON): member without TOTP cannot reveal credA1 (blocked by TOTP_ENROLLMENT_REQUIRED)
    const blockedReveal = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credA1}/reveal`,
      headers: headers(memberNoTotp),
      payload: { field: 'secret', intent: 'view' },
    });
    assert.equal(blockedReveal.statusCode, 403);
    assert.equal(blockedReveal.json().code, 'TOTP_ENROLLMENT_REQUIRED');

    // Admin disables both step-up for reveal & TOTP requirement via unified switch
    const disablePol = await app.inject({
      method: 'PUT',
      url: '/api/admin/security-policy',
      headers: headers(admin),
      payload: { requireStepUpForReveal: false, requireTotpForSensitiveActions: false },
    });
    assert.equal(disablePol.statusCode, 200);
    assert.deepEqual(disablePol.json(), {
      requireStepUpForReveal: false,
      requireTotpForSensitiveActions: false,
    });

    // Session reflects live switch state & totpRequired=false
    const sessAfterOff = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: headers(memberNoTotp),
    });
    assert.equal(sessAfterOff.statusCode, 200);
    assert.equal(sessAfterOff.json().user.totpRequired, false);
    assert.equal(sessAfterOff.json().securityPolicy.requireStepUpForReveal, false);
    assert.equal(sessAfterOff.json().securityPolicy.requireTotpForSensitiveActions, false);

    // Non-TOTP member can now directly reveal both batch-granted credentials WITHOUT step-up or TOTP!
    const revealA1 = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credA1}/reveal`,
      headers: headers(memberNoTotp),
      payload: { field: 'secret', intent: 'view' },
    });
    assert.equal(revealA1.statusCode, 200);
    assert.equal(revealA1.json().value, 'SECRET-ALPHA-1');

    const revealA2 = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credA2}/reveal`,
      headers: headers(memberNoTotp),
      payload: { field: 'secret', intent: 'copy' },
    });
    assert.equal(revealA2.statusCode, 200);
    assert.equal(revealA2.json().value, 'SECRET-BETA-2');

    // TOTP-enabled admin can now pass step-up with password ONLY (no 6-digit TOTP code) while switch is OFF
    const pwdOnlyStepUp = await app.inject({
      method: 'POST',
      url: '/api/session/verify',
      headers: headers(admin),
      payload: { password: admin.password },
    });
    assert.equal(pwdOnlyStepUp.statusCode, 200);
    admin.cookie = extractCookie(pwdOnlyStepUp);
    admin.csrf = pwdOnlyStepUp.json().csrfToken;

    // Re-enable switches -> non-TOTP member is immediately blocked again!
    const enablePol = await app.inject({
      method: 'PUT',
      url: '/api/admin/security-policy',
      headers: headers(admin),
      payload: { requireStepUpForReveal: true, requireTotpForSensitiveActions: true },
    });
    assert.equal(enablePol.statusCode, 200);

    const blockedAgain = await app.inject({
      method: 'POST',
      url: `/api/credentials/${credA1}/reveal`,
      headers: headers(memberNoTotp),
      payload: { field: 'secret', intent: 'view' },
    });
    assert.equal(blockedAgain.statusCode, 403);

    // 3. Site favicon fetch & offline cache + SSRF & SVG sanitization
    const blockedHostFavicon = await app.inject({
      method: 'POST',
      url: `/api/teams/${teamAId}/favicons/fetch`,
      headers: headers(admin),
      payload: { url: 'https://evil.outside.test' },
    });
    assert.equal(blockedHostFavicon.statusCode, 400);

    const requestedUrls: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const urlStr = String(input);
      requestedUrls.push(urlStr);
      if (urlStr === 'https://portal.intra.example/') {
        return new Response(
          '<html><head><link rel="icon" type="image/png" href="/brand.png"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (urlStr === 'https://portal.intra.example/brand.png') {
        return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (urlStr === 'https://svg.intra.example/') {
        return new Response(
          '<html><head><link rel="icon" type="image/svg+xml" href="/dirty.svg"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (urlStr === 'https://svg.intra.example/dirty.svg') {
        return new Response(DIRTY_SVG, {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        });
      }
      if (urlStr === 'https://redir.intra.example/') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.outside.test/ssrf.png' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const pngFetch = await fetchAndCacheSiteFavicon('https://portal.intra.example/', config, mockFetch);
    assert.equal(pngFetch.ok, true);
    assert.match(pngFetch.icon!, /^favicon:[a-f0-9]{24}\.png$/);

    // Cached PNG served via HTTP route with auth + nosniff; unauthenticated blocked with 401
    const unauthIcon = await app.inject({ method: 'GET', url: pngFetch.previewUrl! });
    assert.equal(unauthIcon.statusCode, 401);

    const servedPng = await app.inject({
      method: 'GET',
      url: pngFetch.previewUrl!,
      headers: headers(memberNoTotp),
    });
    assert.equal(servedPng.statusCode, 200);
    assert.equal(servedPng.headers['content-type'], 'image/png');
    assert.equal(servedPng.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(servedPng.rawPayload, TINY_PNG);

    // SVG favicon strips <script> and onload= and serves with sandbox CSP
    const svgFetch = await fetchAndCacheSiteFavicon('https://svg.intra.example/', config, mockFetch);
    assert.equal(svgFetch.ok, true);
    assert.match(svgFetch.icon!, /^favicon:[a-f0-9]{24}\.svg$/);

    const servedSvg = await app.inject({
      method: 'GET',
      url: svgFetch.previewUrl!,
      headers: headers(memberNoTotp),
    });
    assert.equal(servedSvg.statusCode, 200);
    assert.ok(!servedSvg.body.includes('<script'));
    assert.ok(!servedSvg.body.includes('onload='));
    assert.match(String(servedSvg.headers['content-security-policy']), /sandbox/);

    // SSRF redirect to unwhitelisted host MUST be blocked before fetch is called
    const redirFetch = await fetchAndCacheSiteFavicon('https://redir.intra.example/', config, mockFetch);
    assert.equal(redirFetch.ok, false);
    assert.equal(
      requestedUrls.some((u) => u.includes('evil.outside.test')),
      false,
    );
  } finally {
    await app.close();
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Browser refresh on /mcp serves SPA HTML while MCP protocol probes receive 405', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-mcp-spa-'));
  const webDist = path.join(tmpDir, 'web-dist');
  fs.mkdirSync(webDist, { recursive: true });
  fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>SPA_OK</body></html>');

  const mk = generateMasterKeyMaterial('mk_spa_1');
  const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
  const config = loadConfig({
    dataDir: path.join(tmpDir, 'data'),
    backupDir: path.join(tmpDir, 'backup'),
    secretsDir: path.join(tmpDir, 'secrets'),
    dbPath: path.join(tmpDir, 'data', 'service-router.db'),
    webDistDir: webDist,
    cookieSecure: false,
    fastKdfForTests: true,
  });

  const { appDb } = AppDatabase.initializeNew(config.dbPath, keyRing);
  const { app } = await createApp({ config, appDb, keyRing });

  try {
    // Browser refresh across ALL frontend SPA routes (with and without query params) serves index.html
    for (const pageUrl of [
      '/',
      '/login',
      '/stars',
      '/recent',
      '/services/svc_demo?envId=env_prod',
      '/vault?credId=crd_demo',
      '/team',
      '/mcp',
      '/mcp?tab=tokens',
      '/audit',
      '/admin?tab=policy',
    ]) {
      const pageRes = await app.inject({
        method: 'GET',
        url: pageUrl,
        headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      });
      assert.equal(pageRes.statusCode, 200, `Expected 200 on browser refresh for ${pageUrl}`);
      assert.match(String(pageRes.headers['content-type']), /^text\/html/);
      assert.ok(pageRes.body.includes('SPA_OK'));
    }

    // MCP Streamable HTTP client GET SSE probe or Bearer GET or DELETE returns 405 Allow: POST
    const sseProbe = await app.inject({
      method: 'GET',
      url: '/mcp',
      headers: { accept: 'text/event-stream' },
    });
    assert.equal(sseProbe.statusCode, 405);
    assert.equal(sseProbe.headers.allow, 'POST');

    const bearerGet = await app.inject({
      method: 'GET',
      url: '/mcp',
      headers: { authorization: 'Bearer sr_mcp_dummy', accept: 'text/html' },
    });
    assert.equal(bearerGet.statusCode, 405);
    assert.equal(bearerGet.headers.allow, 'POST');

    const deleteMcp = await app.inject({ method: 'DELETE', url: '/mcp' });
    assert.equal(deleteMcp.statusCode, 405);

    // Unknown API & missing assets still return JSON 404
    const missingApi = await app.inject({ method: 'GET', url: '/api/nonexistent' });
    assert.equal(missingApi.statusCode, 404);
    assert.equal(missingApi.json().code, 'NOT_FOUND');

    const missingAsset = await app.inject({
      method: 'GET',
      url: '/assets/missing.js',
      headers: { accept: 'text/html' },
    });
    assert.equal(missingAsset.statusCode, 404);
    assert.equal(missingAsset.json().code, 'NOT_FOUND');
  } finally {
    await app.close();
    appDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
