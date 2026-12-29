import crypto from 'node:crypto';
import { promisify } from 'node:util';

const argon2Async = promisify(crypto.argon2);

export interface Argon2Params {
  memory: number; // KiB
  passes: number;
  parallelism: number;
  tagLength: number;
}

const PROD_PARAMS: Argon2Params = {
  memory: 65536, // 64 MiB (OWASP recommended baseline for Argon2id)
  passes: 3,
  parallelism: 1,
  tagLength: 32,
};

const FAST_TEST_PARAMS: Argon2Params = {
  memory: 4096,
  passes: 1,
  parallelism: 1,
  tagLength: 32,
};

export async function hashPassword(password: string, fastForTests = false): Promise<string> {
  const params = fastForTests ? FAST_TEST_PARAMS : PROD_PARAMS;
  const salt = crypto.randomBytes(16);
  const derived = await argon2Async('argon2id', {
    message: password,
    nonce: salt,
    memory: params.memory,
    passes: params.passes,
    parallelism: params.parallelism,
    tagLength: params.tagLength,
  });
  return `$argon2id$m=${params.memory},t=${params.passes},p=${params.parallelism},l=${params.tagLength}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 5 || parts[1] !== 'argon2id') {
    return false;
  }
  const paramStr = parts[2];
  const saltB64 = parts[3];
  const hashB64 = parts[4];
  if (!paramStr || !saltB64 || !hashB64) return false;

  const kv = new Map<string, number>();
  for (const item of paramStr.split(',')) {
    const [k, v] = item.split('=');
    if (!k || !v) return false;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) return false;
    kv.set(k, n);
  }
  const memory = kv.get('m');
  const passes = kv.get('t');
  const parallelism = kv.get('p');
  const tagLength = kv.get('l') ?? 32;
  if (!memory || !passes || !parallelism) return false;

  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  if (expected.length !== tagLength) return false;

  const actual = await argon2Async('argon2id', {
    message: password,
    nonce: salt,
    memory,
    passes,
    parallelism,
    tagLength,
  });
  return crypto.timingSafeEqual(actual, expected);
}
