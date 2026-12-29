import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, SESSION_COOKIE_NAME } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  decryptEnvelope,
  generateId,
  generateMasterKeyMaterial,
  hashPassword,
  MasterKeyRing,
} from '../src/crypto/index.js';
import { AppDatabase, DatabaseInitError } from '../src/db/database.js';
import { AuditService } from '../src/modules/audit/audit.service.js';
import { generateBackupKeyPair, OpsService } from '../src/modules/ops/backup.service.js';

test('Startup refuses uninitialized dir or mismatched master key; backup/restore enforces recovery mode; master key rotation is resumable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-ops-test-'));
  try {
    const mk1 = generateMasterKeyMaterial('mk_v1');
    const mk2 = generateMasterKeyMaterial('mk_v2');
    const ring1 = new MasterKeyRing({ id: mk1.id, key: mk1.key });
    const ring2Only = new MasterKeyRing({ id: mk2.id, key: mk2.key });
    const dbPath = path.join(tmpDir, 'data', 'service-router.db');

    // 1. Regular open refuses empty directory (never auto-inits)
    assert.throws(() => AppDatabase.openAndVerify(dbPath, ring1), DatabaseInitError);

    // 2. Explicit initializeNew succeeds, wrong master key refuses startup
    const { appDb } = AppDatabase.initializeNew(dbPath, ring1);
    appDb.close();
    assert.throws(() => AppDatabase.openAndVerify(dbPath, ring2Only), DatabaseInitError);

    // 3. Populate credentials, active sessions, and grants
    const db = AppDatabase.openAndVerify(dbPath, ring1);
    const config = loadConfig({
      dataDir: path.join(tmpDir, 'data'),
      backupDir: path.join(tmpDir, 'backup'),
      secretsDir: path.join(tmpDir, 'secrets'),
      dbPath,
      webDistDir: path.join(tmpDir, 'no-web'),
      cookieSecure: false,
      fastKdfForTests: true,
    });
    const { app, services } = await createApp({ config, appDb: db, keyRing: ring1 });

    const admin = services.identity.createPlatformUser(
      { username: 'opsadmin', displayName: '运维管理员', isPlatformAdmin: true },
      { userId: null, displayName: 'init' },
      generateId('req'),
    );
    const member = services.identity.createPlatformUser(
      { username: 'alice', displayName: '爱丽丝' },
      { userId: admin.user.id, displayName: '运维管理员' },
      generateId('req'),
    );
    const passHash = await hashPassword('OpsPass#2026!', true);
    db.db
      .prepare("UPDATE users SET password_hash = ?, status = 'active' WHERE id IN (?, ?)")
      .run(passHash, admin.user.id, member.user.id);

    const team = services.identity.createTeam(
      { name: '演练团队', slug: 'drill-team', initialManagerUserId: admin.user.id },
      { userId: admin.user.id, displayName: '运维管理员' },
      generateId('req'),
    );

    const now = Date.now();
    const adminCtx = {
      user: db.db.prepare('SELECT * FROM users WHERE id = ?').get(admin.user.id) as any,
      session: {
        id: 'test',
        user_id: admin.user.id,
        csrf_token: 't',
        created_at: now,
        last_seen_at: now,
        expires_at: now + 3600_000,
        verified_until: now + 3600_000,
        revoked_at: null,
      },
      teams: services.identity.getUserTeams(admin.user.id),
      totpRequired: false,
    };

    const aliceMem = services.identity.addTeamMember(
      adminCtx,
      team.teamId,
      { userId: member.user.id, roles: ['member'] },
      generateId('req'),
    );
    const prodEnv = team.environments.find((e) => e.name === '生产')!.id;

    const cred1 = services.vault.createCredential(
      adminCtx,
      team.teamId,
      {
        envId: prodEnv,
        name: '演练密钥 A',
        kind: 'api_key',
        purpose: '恢复演练',
        serviceEnvIds: [],
        payload: { secret: 'DRILL-SECRET-ALPHA' },
      },
      generateId('req'),
    );
    const cred2 = services.vault.createCredential(
      adminCtx,
      team.teamId,
      {
        envId: prodEnv,
        name: '演练密钥 B',
        kind: 'token',
        purpose: '换代演练',
        serviceEnvIds: [],
        payload: { secret: 'DRILL-SECRET-BETA' },
      },
      generateId('req'),
    );
    services.vault.createGrant(
      adminCtx,
      cred1.id,
      { membershipId: aliceMem.membershipId, action: 'reveal', expiresAt: null },
      generateId('req'),
    );

    // Log in alice so there is an active session before backup
    const aliceLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'alice', password: 'OpsPass#2026!' },
    });
    assert.equal(aliceLogin.statusCode, 200);
    const aliceCookie = aliceLogin.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!.value;

    // 4. Create age-encrypted online backup
    const backupKeys = await generateBackupKeyPair();
    const bkp = await services.ops.createEncryptedBackup(
      backupKeys.recipient,
      { userId: admin.user.id, displayName: '运维管理员' },
      generateId('req'),
    );
    assert.ok(fs.existsSync(bkp.backupFilePath));
    assert.ok(fs.existsSync(bkp.manifestFilePath));

    // 5. Restore backup into a brand-new isolated directory -> verify FORCED RECOVERY MODE!
    const restoredDir = path.join(tmpDir, 'restored-machine-data');
    const restored = await OpsService.restoreEncryptedBackup({
      backupFilePath: bkp.backupFilePath,
      manifestFilePath: bkp.manifestFilePath,
      agePrivateIdentity: backupKeys.identity,
      targetDataDir: restoredDir,
      keyRing: ring1,
    });
    assert.ok(restored.revokedSessions >= 1);
    assert.ok(restored.suspendedGrants >= 1);

    const restoredDb = AppDatabase.openAndVerify(restored.restoredDbPath, ring1);
    try {
      assert.equal(restoredDb.isRecoveryMode(), true);
      // Old session cookie MUST NOT authenticate on restored machine!
      const restoredCfg = loadConfig({
        dataDir: restoredDir,
        dbPath: restored.restoredDbPath,
        webDistDir: path.join(tmpDir, 'no-web'),
        cookieSecure: false,
        fastKdfForTests: true,
      });
      const { app: restoredApp } = await createApp({
        config: restoredCfg,
        appDb: restoredDb,
        keyRing: ring1,
      });
      try {
        const oldSessCheck = await restoredApp.inject({
          method: 'GET',
          url: '/api/session',
          headers: { cookie: `${SESSION_COOKIE_NAME}=${aliceCookie}` },
        });
        assert.equal(oldSessCheck.json().authenticated, false);
        assert.equal(oldSessCheck.json().recoveryMode, true);

        // Regular user login blocked in recovery mode
        const aliceBlocked = await restoredApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'alice', password: 'OpsPass#2026!' },
        });
        assert.equal(aliceBlocked.statusCode, 403);
        assert.equal(aliceBlocked.json().code, 'RECOVERY_MODE_ACTIVE');
      } finally {
        await restoredApp.close();
      }
    } finally {
      restoredDb.close();
    }

    // 6. Resumable Master Key Rotation: simulate crash mid-way, then resume to completion!
    const transitionRing = new MasterKeyRing(
      { id: mk2.id, key: mk2.key },
      [{ id: mk1.id, key: mk1.key }],
    );

    assert.throws(
      () => OpsService.rotateMasterKey(db, transitionRing, { failAfterCount: 1 }),
      /SIMULATED_INTERRUPTION_AFTER_1/,
    );
    // Resume rotation to finish remaining records + canary
    const rotRes = OpsService.rotateMasterKey(db, transitionRing);
    assert.equal(rotRes.completed, true);
    assert.equal(rotRes.targetMasterKeyId, 'mk_v2');

    await app.close();
    db.close();

    // Verify DB now opens with ONLY ring2 (old key mk_v1 removed!) and decrypts both credentials!
    const dbAfterRot = AppDatabase.openAndVerify(dbPath, ring2Only);
    try {
      for (const [id, expected] of [
        [cred1.id, 'DRILL-SECRET-ALPHA'],
        [cred2.id, 'DRILL-SECRET-BETA'],
      ] as const) {
        const row = dbAfterRot.db
          .prepare('SELECT team_id, current_version, payload_envelope_json, master_key_id FROM credentials WHERE id = ?')
          .get(id) as {
          team_id: string;
          current_version: number;
          payload_envelope_json: string;
          master_key_id: string;
        };
        assert.equal(row.master_key_id, 'mk_v2');
        const plain = decryptEnvelope(
          ring2Only,
          {
            formatVersion: 1,
            purpose: 'credential_payload',
            scopeId: row.team_id,
            objectId: id,
            recordVersion: row.current_version,
          },
          JSON.parse(row.payload_envelope_json),
        );
        assert.equal(JSON.parse(plain).secret, expected);
      }
    } finally {
      dbAfterRot.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Load & performance target: 50 members, 1000 services, 3000 entries, 20 concurrent searches & reveals + concurrent backup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-load-test-'));
  try {
    const mk = generateMasterKeyMaterial('mk_load');
    const keyRing = new MasterKeyRing({ id: mk.id, key: mk.key });
    const dbPath = path.join(tmpDir, 'data', 'service-router.db');
    const config = loadConfig({
      dataDir: path.join(tmpDir, 'data'),
      backupDir: path.join(tmpDir, 'backup'),
      secretsDir: path.join(tmpDir, 'secrets'),
      dbPath,
      webDistDir: path.join(tmpDir, 'no-web'),
      cookieSecure: false,
      fastKdfForTests: true,
    });

    const { appDb } = AppDatabase.initializeNew(dbPath, keyRing);
    const { app, services } = await createApp({ config, appDb, keyRing });

    try {
      const now = Date.now();
      const passHash = await hashPassword('LoadPass#2026!', true);

      // Seed 50 members, 1 team, 1000 services, 3000 entries cleanly inside a single setup transaction
      const teamId = generateId('team');
      const prodEnvId = generateId('env');
      const testEnvId = generateId('env');
      const devEnvId = generateId('env');
      const memberIds: string[] = [];
      const membershipIds: string[] = [];

      appDb.transaction(() => {
        appDb.db
          .prepare(
            "INSERT INTO teams (id, name, slug, mcp_enabled, require_totp_for_all, created_at, updated_at) VALUES (?, '压测团队', 'load-team', 1, 0, ?, ?)",
          )
          .run(teamId, now, now);

        const insEnv = appDb.db.prepare(
          'INSERT INTO environments (id, team_id, name, is_production, is_general, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        insEnv.run(prodEnvId, teamId, '生产', 1, 0, 1, now);
        insEnv.run(testEnvId, teamId, '测试', 0, 0, 2, now);
        insEnv.run(devEnvId, teamId, '开发', 0, 0, 3, now);

        const insUser = appDb.db.prepare(
          `INSERT INTO users (id, username, display_name, job_title, avatar_color, password_hash, is_platform_admin, status, totp_enabled, created_at, updated_at)
           VALUES (?, ?, ?, '研发', '#187d70', ?, 0, 'active', 1, ?, ?)`,
        );
        const insMem = appDb.db.prepare(
          "INSERT INTO team_memberships (id, team_id, user_id, status, joined_at) VALUES (?, ?, ?, 'active', ?)",
        );
        const insRole = appDb.db.prepare(
          'INSERT INTO team_member_roles (membership_id, role) VALUES (?, ?)',
        );

        for (let i = 0; i < 50; i++) {
          const uid = `usr_load_${i}`;
          const mid = `mem_load_${i}`;
          memberIds.push(uid);
          membershipIds.push(mid);
          insUser.run(uid, `user_${i}`, `成员${i}`, passHash, now, now);
          insMem.run(mid, teamId, uid, now);
          insRole.run(mid, 'member');
          if (i === 0) insRole.run(mid, 'grant_manager');
        }

        const insSvc = appDb.db.prepare(
          `INSERT INTO services (id, team_id, name, aliases_json, tags_json, group_name, description, icon, color, owner_membership_id, created_at, updated_at)
           VALUES (?, ?, ?, '[]', '["压测"]', '业务系统', '负载测试服务', 'Globe', '#366be6', ?, ?, ?)`,
        );
        const insSe = appDb.db.prepare(
          'INSERT INTO service_environments (id, team_id, service_id, env_id, created_at) VALUES (?, ?, ?, ?, ?)',
        );
        const insEnt = appDb.db.prepare(
          `INSERT INTO entries (id, team_id, service_env_id, label, url, host, port, protocol, is_legacy_http, icon, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 'https:', 0, 'Globe', ?, ?, ?)`,
        );

        const envPairs: Array<[string, string]> = [
          [prodEnvId, 'prod'],
          [testEnvId, 'test'],
          [devEnvId, 'dev'],
        ];

        for (let s = 0; s < 1000; s++) {
          const sid = `svc_load_${s}`;
          insSvc.run(sid, teamId, `核心服务-${s}`, membershipIds[s % 50]!, now, now);
          for (let e = 0; e < 3; e++) {
            const [eid, prefix] = envPairs[e]!;
            const seid = `se_load_${s}_${e}`;
            insSe.run(seid, teamId, sid, eid, now);
            insEnt.run(
              `ent_load_${s}_${e}`,
              teamId,
              seid,
              '管理后台',
              `https://${prefix}.svc-${s}.intra.example`,
              `${prefix}.svc-${s}.intra.example`,
              0,
              now,
              now,
            );
          }
        }
      });

      // Create 1 credential and grant reveal to 20 test users
      const mgrCtx = {
        user: appDb.db.prepare('SELECT * FROM users WHERE id = ?').get(memberIds[0]!) as any,
        session: {
          id: 'seed',
          user_id: memberIds[0]!,
          csrf_token: 'seed',
          created_at: now,
          last_seen_at: now,
          expires_at: now + 3600_000,
          verified_until: now + 3600_000,
          revoked_at: null,
        },
        teams: services.identity.getUserTeams(memberIds[0]!),
        totpRequired: false,
      };
      const cred = services.vault.createCredential(
        mgrCtx,
        teamId,
        {
          envId: prodEnvId,
          name: '压测共享密钥',
          kind: 'api_key',
          purpose: '并发取用验证',
          serviceEnvIds: ['se_load_0_0'],
          payload: { secret: 'LOAD-TEST-SECRET-VALUE' },
        },
        generateId('req'),
      );

      // Prepare 20 authenticated & step-up verified users
      const sessions: Array<{ cookie: string; csrf: string }> = [];
      for (let i = 1; i <= 20; i++) {
        services.vault.createGrant(
          mgrCtx,
          cred.id,
          { membershipId: membershipIds[i]!, action: 'reveal', expiresAt: null },
          generateId('req'),
        );
        // Create verified session directly (simulating already-authenticated + TOTP-verified user per README Section 5 target)
        const rawTok = `load_tok_${i}_${generateId('s')}`;
        const csrf = `csrf_${i}`;
        const { sha256Hex } = await import('../src/crypto/random.js');
        appDb.db
          .prepare(
            `INSERT INTO sessions (id, user_id, csrf_token, created_at, last_seen_at, expires_at, verified_until, user_agent_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, '')`,
          )
          .run(sha256Hex(rawTok), memberIds[i]!, csrf, now, now, now + 3600_000, now + 300_000);
        sessions.push({ cookie: `${SESSION_COOKIE_NAME}=${rawTok}`, csrf });
      }

      const bkpKeys = await generateBackupKeyPair();
      const backupPromise = services.ops.createEncryptedBackup(
        bkpKeys.recipient,
        { userId: memberIds[0]!, displayName: '压测备份' },
        generateId('req'),
      );

      // Run 20 concurrent searches & 20 concurrent reveals WHILE backup executes!
      const searchTimes: number[] = [];
      const revealTimes: number[] = [];
      let successfulReveals = 0;

      await Promise.all([
        backupPromise,
        ...sessions.map(async (s, idx) => {
          const t0 = performance.now();
          const sr = await app.inject({
            method: 'POST',
            url: `/api/teams/${teamId}/search`,
            headers: { cookie: s.cookie, 'x-csrf-token': s.csrf },
            payload: { query: `核心服务-${idx * 10} 生产`, limit: 20 },
          });
          searchTimes.push(performance.now() - t0);
          assert.equal(sr.statusCode, 200);

          const t1 = performance.now();
          const rr = await app.inject({
            method: 'POST',
            url: `/api/credentials/${cred.id}/reveal`,
            headers: { cookie: s.cookie, 'x-csrf-token': s.csrf },
            payload: { field: 'secret', intent: 'copy' },
          });
          revealTimes.push(performance.now() - t1);
          assert.equal(rr.statusCode, 200);
          assert.equal(rr.json().value, 'LOAD-TEST-SECRET-VALUE');
          successfulReveals++;
        }),
      ]);

      const p95 = (arr: number[]) => {
        const sorted = arr.slice().sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
      };

      const searchP95 = p95(searchTimes);
      const revealP95 = p95(revealTimes);
      console.log(
        `[LOAD_RESULT] 50 members / 1000 services / 3000 entries / 20 concurrent: search P95=${searchP95.toFixed(1)}ms, reveal P95=${revealP95.toFixed(1)}ms`,
      );

      // Verify README Section 5 targets:
      // Search P95 < 300ms, Reveal P95 < 500ms, unaudited plaintext reveals === 0!
      assert.ok(searchP95 < 300, `Search P95 ${searchP95.toFixed(1)}ms exceeded 300ms`);
      assert.ok(revealP95 < 500, `Reveal P95 ${revealP95.toFixed(1)}ms exceeded 500ms`);

      const auditedReveals = (
        appDb.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM audit_events WHERE object_id = ? AND action = '复制凭据' AND result = 'success'",
          )
          .get(cred.id) as { cnt: number }
      ).cnt;
      assert.equal(auditedReveals, successfulReveals);
      assert.equal(successfulReveals, 20);
    } finally {
      await app.close();
      appDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
