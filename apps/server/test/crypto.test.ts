import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config/index.js';
import {
  CryptoEnvelopeError,
  decryptEnvelope,
  encryptEnvelope,
  generateCurrentTotp,
  generateMasterKeyMaterial,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  MasterKeyRing,
  rewrapEnvelope,
  verifyPassword,
  verifyTotpCode,
} from '../src/crypto/index.js';
import { validateEntryUrl } from '../src/modules/catalog/url-policy.js';

test('Argon2id password hashing stores params and verifies correctly', async () => {
  const hash = await hashPassword('CorrectHorseBatteryStaple#2026', true);
  assert.match(hash, /^\$argon2id\$m=\d+,t=\d+,p=\d+,l=32\$/);
  assert.equal(await verifyPassword('CorrectHorseBatteryStaple#2026', hash), true);
  assert.equal(await verifyPassword('WrongPassword#2026', hash), false);
});

test('Envelope encryption rejects tampered ciphertext, wrong AAD, and wrong master key', () => {
  const mk1 = generateMasterKeyMaterial('mk_test_1');
  const mk2 = generateMasterKeyMaterial('mk_test_2');
  const ring1 = new MasterKeyRing({ id: mk1.id, key: mk1.key });
  const ring2 = new MasterKeyRing({ id: mk2.id, key: mk2.key });

  const ctx = {
    formatVersion: 1 as const,
    purpose: 'credential_payload' as const,
    scopeId: 'team_a',
    objectId: 'crd_1',
    recordVersion: 1,
  };

  const env = encryptEnvelope(ring1, ctx, JSON.stringify({ secret: 'TOP-SECRET-VALUE' }));
  assert.equal(env.mk, 'mk_test_1');
  assert.equal(decryptEnvelope(ring1, ctx, env), JSON.stringify({ secret: 'TOP-SECRET-VALUE' }));

  // Tamper ciphertext byte
  const ctBuf = Buffer.from(env.ct, 'base64');
  ctBuf[0] = ctBuf[0]! ^ 0xff;
  assert.throws(
    () => decryptEnvelope(ring1, ctx, { ...env, ct: ctBuf.toString('base64') }),
    CryptoEnvelopeError,
  );

  // Mismatched objectId / scopeId / recordVersion in AAD
  assert.throws(
    () => decryptEnvelope(ring1, { ...ctx, objectId: 'crd_2' }, env),
    CryptoEnvelopeError,
  );
  assert.throws(
    () => decryptEnvelope(ring1, { ...ctx, scopeId: 'team_b' }, env),
    CryptoEnvelopeError,
  );
  assert.throws(
    () => decryptEnvelope(ring1, { ...ctx, recordVersion: 2 }, env),
    CryptoEnvelopeError,
  );

  // Missing master key
  assert.throws(() => decryptEnvelope(ring2, ctx, env), CryptoEnvelopeError);

  // Re-wrap with transition ring -> decrypts cleanly with ring2 alone
  const transition = new MasterKeyRing({ id: mk2.id, key: mk2.key }, [{ id: mk1.id, key: mk1.key }]);
  const rewrapped = rewrapEnvelope(transition, ctx, env);
  assert.equal(rewrapped.mk, 'mk_test_2');
  assert.equal(decryptEnvelope(ring2, ctx, rewrapped), JSON.stringify({ secret: 'TOP-SECRET-VALUE' }));
});

test('Offline TOTP enforces RFC 6238 verification and blocks same-step replay', () => {
  const secret = generateTotpSecret();
  const now = 1_760_000_000_000;
  const code = generateCurrentTotp(secret, now);

  const first = verifyTotpCode(secret, code, null, now, 1);
  assert.equal(first.valid, true);
  assert.ok(typeof first.matchedStep === 'number');

  // Replay same step must be rejected
  const replay = verifyTotpCode(secret, code, first.matchedStep!, now, 1);
  assert.equal(replay.valid, false);
  assert.equal(replay.replayed, true);

  // Wrong code rejected
  const wrong = verifyTotpCode(secret, '000000', null, now, 1);
  if (code !== '000000') {
    assert.equal(wrong.valid, false);
  }

  const recovery = generateRecoveryCodes(8);
  assert.equal(recovery.plaintext.length, 8);
  assert.equal(recovery.hashes.length, 8);
});

test('URL policy enforces HTTPS allowlist, legacy HTTP whitelist, and blocks credentials/scripts', () => {
  const cfg = loadConfig({
    allowedHostPatterns: ['*.intra.example', '10.*.*.*'],
    legacyHttpHosts: ['legacy.intra.example'],
  });

  // Approved HTTPS
  const okHttps = validateEntryUrl('https://orders.intra.example/admin', cfg);
  assert.equal(okHttps.isLegacyHttp, false);
  assert.equal(okHttps.host, 'orders.intra.example');

  // Allowlisted legacy HTTP
  const okLegacy = validateEntryUrl('http://legacy.intra.example:8080/home', cfg);
  assert.equal(okLegacy.isLegacyHttp, true);
  assert.equal(okLegacy.host, 'legacy.intra.example:8080');

  // Unapproved HTTP rejected
  assert.throws(() => validateEntryUrl('http://orders.intra.example', cfg));
  // Unapproved external HTTPS rejected
  assert.throws(() => validateEntryUrl('https://evil.com/phish', cfg));
  // Script protocol rejected
  assert.throws(() => validateEntryUrl('javascript:alert(1)', cfg));
  // Userinfo always rejected
  assert.throws(() => validateEntryUrl('https://admin:secret@orders.intra.example', cfg));
  // Default config allows practical intranet query/fragment params like ?token= or ?key=
  assert.equal(validateEntryUrl('https://orders.intra.example?token=abc', cfg).host, 'orders.intra.example');
  assert.equal(validateEntryUrl('https://orders.intra.example#api_key=xyz', cfg).host, 'orders.intra.example');

  // Strict mode (blockSensitiveUrlParams=true) rejects sensitive query/fragment parameters
  const strictCfg = loadConfig({
    allowedHostPatterns: ['*.intra.example'],
    blockSensitiveUrlParams: true,
  });
  assert.throws(() => validateEntryUrl('https://orders.intra.example?token=abc', strictCfg));
  assert.throws(() => validateEntryUrl('https://orders.intra.example?password=123', strictCfg));
  assert.throws(() => validateEntryUrl('https://orders.intra.example#api_key=xyz', strictCfg));

  // Default config allows local & RFC1918 intranet HTTP out of the box, supports CIDR & IPv6 loopback, still blocks public HTTP
  const defaultCfg = loadConfig();
  assert.equal(validateEntryUrl('http://127.0.0.1:8080/health', defaultCfg).isLegacyHttp, true);
  assert.equal(validateEntryUrl('http://localhost:9000', defaultCfg).isLegacyHttp, true);
  assert.equal(validateEntryUrl('http://[::1]:8080', defaultCfg).isLegacyHttp, true);
  assert.equal(validateEntryUrl('http://192.168.10.25:3000/ui', defaultCfg).isLegacyHttp, true);
  assert.equal(validateEntryUrl('http://172.20.1.5:8080', defaultCfg).isLegacyHttp, true);
  assert.throws(() => validateEntryUrl('http://172.32.0.1:8080', defaultCfg));
  assert.throws(() => validateEntryUrl('http://evil.com/phish', defaultCfg));

  // allowHttpForAllowedHosts=true lets allowed custom domains use HTTP without duplicating in legacyHttpHosts
  const relaxedCfg = loadConfig({
    allowedHostPatterns: ['*.corp.local'],
    legacyHttpHosts: [],
    allowHttpForAllowedHosts: true,
  });
  assert.equal(validateEntryUrl('http://jenkins.corp.local:8080', relaxedCfg).isLegacyHttp, true);
  assert.throws(() => validateEntryUrl('http://evil.com', relaxedCfg));
});
