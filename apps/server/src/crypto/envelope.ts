import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type EnvelopePurpose = 'credential_payload' | 'totp_seed' | 'key_canary' | 'webhook_secret';

export interface EnvelopeContext {
  formatVersion: 1;
  purpose: EnvelopePurpose;
  scopeId: string; // teamId for credentials, userId for totp_seed, installId for key_canary
  objectId: string;
  recordVersion: number;
}

export interface EncryptedEnvelope {
  v: 1;
  mk: string; // master key id
  wn: string; // wrap nonce base64 (12 bytes)
  wd: string; // wrapped DEK base64 (32 bytes)
  wt: string; // wrap auth tag base64 (16 bytes)
  dn: string; // data nonce base64 (12 bytes)
  ct: string; // ciphertext base64
  dt: string; // data auth tag base64 (16 bytes)
}

export class CryptoEnvelopeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CryptoEnvelopeError';
    this.code = code;
  }
}

export interface MasterKeyEntry {
  id: string;
  key: Buffer;
}

export class MasterKeyRing {
  readonly activeKeyId: string;
  private readonly keys: Map<string, Buffer>;

  constructor(active: MasterKeyEntry, additional: MasterKeyEntry[] = []) {
    if (!active.id || active.key.length !== 32) {
      throw new CryptoEnvelopeError('INVALID_MASTER_KEY', '主密钥格式无效，必须为 256 位密钥');
    }
    this.activeKeyId = active.id;
    this.keys = new Map();
    this.keys.set(active.id, Buffer.from(active.key));
    for (const extra of additional) {
      if (!extra.id || extra.key.length !== 32) {
        throw new CryptoEnvelopeError('INVALID_MASTER_KEY', '过渡主密钥格式无效');
      }
      if (!this.keys.has(extra.id)) {
        this.keys.set(extra.id, Buffer.from(extra.key));
      }
    }
  }

  getKey(id: string): Buffer | undefined {
    return this.keys.get(id);
  }

  getActiveKey(): MasterKeyEntry {
    const key = this.keys.get(this.activeKeyId);
    if (!key) {
      throw new CryptoEnvelopeError('MISSING_MASTER_KEY', '缺少活动主密钥');
    }
    return { id: this.activeKeyId, key };
  }

  hasKey(id: string): boolean {
    return this.keys.has(id);
  }

  listKeyIds(): string[] {
    return Array.from(this.keys.keys());
  }

  toJSON(): { activeKeyId: string; keyIds: string[] } {
    return { activeKeyId: this.activeKeyId, keyIds: this.listKeyIds() };
  }
}

export function generateMasterKeyMaterial(keyId?: string): { id: string; rawText: string; key: Buffer } {
  const id = keyId ?? `mk_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}_${crypto.randomBytes(4).toString('hex')}`;
  const key = crypto.randomBytes(32);
  const rawText = `${id}:${key.toString('base64')}\n`;
  return { id, rawText, key };
}

export function parseKeyLine(line: string): MasterKeyEntry {
  const trimmed = line.trim();
  const idx = trimmed.indexOf(':');
  if (idx <= 0) {
    throw new CryptoEnvelopeError('INVALID_KEY_FILE', '主密钥文件格式应为 <keyId>:<base64>');
  }
  const id = trimmed.slice(0, idx).trim();
  const keyB64 = trimmed.slice(idx + 1).trim();
  const key = Buffer.from(keyB64, 'base64');
  if (!id || key.length !== 32) {
    throw new CryptoEnvelopeError('INVALID_KEY_FILE', '主密钥长度必须为 32 字节（256 位）');
  }
  return { id, key };
}

export function loadMasterKeyRingFromFiles(
  masterKeyPath: string,
  transitionKeysPath?: string,
): MasterKeyRing {
  if (!fs.existsSync(masterKeyPath)) {
    throw new CryptoEnvelopeError('MASTER_KEY_NOT_FOUND', `未找到主密钥文件：${masterKeyPath}`);
  }
  const primaryContent = fs.readFileSync(masterKeyPath, 'utf8');
  const primaryLines = primaryContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (primaryLines.length === 0) {
    throw new CryptoEnvelopeError('MASTER_KEY_EMPTY', '主密钥文件为空');
  }
  const active = parseKeyLine(primaryLines[0]!);
  const additional = primaryLines.slice(1).map(parseKeyLine);

  if (transitionKeysPath && fs.existsSync(transitionKeysPath)) {
    const transContent = fs.readFileSync(transitionKeysPath, 'utf8');
    const transLines = transContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    for (const line of transLines) {
      additional.push(parseKeyLine(line));
    }
  }
  return new MasterKeyRing(active, additional);
}

export function writeMasterKeyFile(filePath: string, rawText: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rawText, { mode: 0o600, flag: 'wx' });
}

function buildDataAad(ctx: EnvelopeContext): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: ctx.formatVersion,
      p: ctx.purpose,
      s: ctx.scopeId,
      o: ctx.objectId,
      r: ctx.recordVersion,
    }),
    'utf8',
  );
}

function buildWrapAad(ctx: EnvelopeContext, masterKeyId: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: ctx.formatVersion,
      p: 'dek_wrap',
      mk: masterKeyId,
      sub: ctx.purpose,
      s: ctx.scopeId,
      o: ctx.objectId,
      r: ctx.recordVersion,
    }),
    'utf8',
  );
}

export function encryptEnvelope(
  ring: MasterKeyRing,
  ctx: EnvelopeContext,
  plaintextUtf8: string,
): EncryptedEnvelope {
  const { id: masterKeyId, key: masterKey } = ring.getActiveKey();
  const dek = crypto.randomBytes(32);
  try {
    const dataNonce = crypto.randomBytes(12);
    const dataAad = buildDataAad(ctx);
    const dataCipher = crypto.createCipheriv('aes-256-gcm', dek, dataNonce);
    dataCipher.setAAD(dataAad);
    const ciphertext = Buffer.concat([
      dataCipher.update(plaintextUtf8, 'utf8'),
      dataCipher.final(),
    ]);
    const dataTag = dataCipher.getAuthTag();

    const wrapNonce = crypto.randomBytes(12);
    const wrapAad = buildWrapAad(ctx, masterKeyId);
    const wrapCipher = crypto.createCipheriv('aes-256-gcm', masterKey, wrapNonce);
    wrapCipher.setAAD(wrapAad);
    const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
    const wrapTag = wrapCipher.getAuthTag();

    return {
      v: 1,
      mk: masterKeyId,
      wn: wrapNonce.toString('base64'),
      wd: wrappedDek.toString('base64'),
      wt: wrapTag.toString('base64'),
      dn: dataNonce.toString('base64'),
      ct: ciphertext.toString('base64'),
      dt: dataTag.toString('base64'),
    };
  } finally {
    dek.fill(0);
  }
}

export function decryptEnvelope(
  ring: MasterKeyRing,
  ctx: EnvelopeContext,
  envelope: EncryptedEnvelope,
): string {
  if (!envelope || envelope.v !== 1) {
    throw new CryptoEnvelopeError('UNSUPPORTED_ENVELOPE', '不支持的密文包版本');
  }
  const masterKey = ring.getKey(envelope.mk);
  if (!masterKey) {
    throw new CryptoEnvelopeError('UNKNOWN_MASTER_KEY', `找不到主密钥编号：${envelope.mk}`);
  }

  const wrapNonce = Buffer.from(envelope.wn, 'base64');
  const wrappedDek = Buffer.from(envelope.wd, 'base64');
  const wrapTag = Buffer.from(envelope.wt, 'base64');
  const dataNonce = Buffer.from(envelope.dn, 'base64');
  const ciphertext = Buffer.from(envelope.ct, 'base64');
  const dataTag = Buffer.from(envelope.dt, 'base64');

  if (wrapNonce.length !== 12 || dataNonce.length !== 12 || wrapTag.length !== 16 || dataTag.length !== 16) {
    throw new CryptoEnvelopeError('CORRUPTED_ENVELOPE', '密文包结构损坏');
  }

  let dek: Buffer | null = null;
  try {
    const wrapDecipher = crypto.createDecipheriv('aes-256-gcm', masterKey, wrapNonce);
    wrapDecipher.setAAD(buildWrapAad(ctx, envelope.mk));
    wrapDecipher.setAuthTag(wrapTag);
    dek = Buffer.concat([wrapDecipher.update(wrappedDek), wrapDecipher.final()]);
  } catch {
    throw new CryptoEnvelopeError('DEK_UNWRAP_FAILED', '数据密钥解包或完整性校验失败');
  }

  try {
    if (dek.length !== 32) {
      throw new CryptoEnvelopeError('CORRUPTED_DEK', '解包后的数据密钥长度异常');
    }
    const dataDecipher = crypto.createDecipheriv('aes-256-gcm', dek, dataNonce);
    dataDecipher.setAAD(buildDataAad(ctx));
    dataDecipher.setAuthTag(dataTag);
    const plaintext = Buffer.concat([dataDecipher.update(ciphertext), dataDecipher.final()]);
    return plaintext.toString('utf8');
  } catch (err) {
    if (err instanceof CryptoEnvelopeError) throw err;
    throw new CryptoEnvelopeError('PAYLOAD_DECRYPT_FAILED', '凭据密文解密或完整性校验失败');
  } finally {
    dek?.fill(0);
  }
}

export function rewrapEnvelope(
  ring: MasterKeyRing,
  ctx: EnvelopeContext,
  envelope: EncryptedEnvelope,
): EncryptedEnvelope {
  // Verify full decryption integrity before re-wrapping under the active master key
  const plaintext = decryptEnvelope(ring, ctx, envelope);
  const { id: targetKeyId, key: targetMasterKey } = ring.getActiveKey();
  const oldMasterKey = ring.getKey(envelope.mk);
  if (!oldMasterKey) {
    throw new CryptoEnvelopeError('UNKNOWN_MASTER_KEY', `找不到旧主密钥编号：${envelope.mk}`);
  }

  // Re-wrap the existing DEK with a fresh 96-bit nonce and new wrap AAD binding targetKeyId
  const wrapDecipher = crypto.createDecipheriv(
    'aes-256-gcm',
    oldMasterKey,
    Buffer.from(envelope.wn, 'base64'),
  );
  wrapDecipher.setAAD(buildWrapAad(ctx, envelope.mk));
  wrapDecipher.setAuthTag(Buffer.from(envelope.wt, 'base64'));
  const dek = Buffer.concat([
    wrapDecipher.update(Buffer.from(envelope.wd, 'base64')),
    wrapDecipher.final(),
  ]);

  try {
    const newWrapNonce = crypto.randomBytes(12);
    const wrapCipher = crypto.createCipheriv('aes-256-gcm', targetMasterKey, newWrapNonce);
    wrapCipher.setAAD(buildWrapAad(ctx, targetKeyId));
    const newWrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
    const newWrapTag = wrapCipher.getAuthTag();

    const updated: EncryptedEnvelope = {
      ...envelope,
      mk: targetKeyId,
      wn: newWrapNonce.toString('base64'),
      wd: newWrappedDek.toString('base64'),
      wt: newWrapTag.toString('base64'),
    };
    // Sanity check before returning
    const check = decryptEnvelope(ring, ctx, updated);
    if (check !== plaintext) {
      throw new CryptoEnvelopeError('REWRAP_VERIFY_FAILED', '主密钥换代后校验不一致');
    }
    return updated;
  } finally {
    dek.fill(0);
  }
}
