/**
 * Password Hashing & Cryptographic Utilities (Rippling v2.0)
 *
 * - New hashes use Node native `crypto.scrypt` (N=16384, r=8, p=1, keylen=32, 16B random salt)
 *   formatted as `scrypt$16384$8$1$<saltHex>$<hashHex>`.
 * - Verification supports both `scrypt$` and legacy v1.x `pbkdf2$<iter>$<saltHex>$<hashHex>`
 *   using constant-time `crypto.timingSafeEqual`.
 * - `needsPasswordRehash()` flags legacy `pbkdf2$` or under-strength hashes for seamless
 *   upgrade on successful login.
 */

import {
  createHash,
  pbkdf2,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';

export const SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keylen: 32,
  saltBytes: 16,
  maxmem: 64 * 1024 * 1024,
} as const;

export const PBKDF2_BOUNDS = {
  defaultIterations: 100_000,
  minIterations: 100_000,
  maxIterations: 1_000_000,
  keylen: 32,
} as const;

const MAX_PASSWORD_LENGTH = 1024;
const MAX_STORED_HASH_LENGTH = 512;
const HEX_RE = /^[0-9a-fA-F]+$/;
const DIGITS_RE = /^\d+$/;

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function pbkdf2Async(
  password: string,
  salt: Buffer,
  iterations: number,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2(password, salt, iterations, keylen, 'sha256', (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function decodeHexSafe(hex: string, minBytes: number, maxBytes: number): Buffer | null {
  if (!hex || hex.length % 2 !== 0 || !HEX_RE.test(hex)) return null;
  const byteLen = hex.length / 2;
  if (byteLen < minBytes || byteLen > maxBytes) return null;
  return Buffer.from(hex, 'hex');
}

/**
 * Hashes a password with scrypt (N=16384, r=8, p=1, keylen=32, 16-byte random salt).
 * Format: `scrypt$16384$8$1$<saltHex>$<hashHex>`
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error('Password exceeds maximum length');
  }

  const salt = randomBytes(SCRYPT_PARAMS.saltBytes);
  const derived = await scryptAsync(password, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_PARAMS.maxmem,
  });

  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Generates a legacy v1.x PBKDF2-SHA256 hash (`pbkdf2$<iter>$<saltHex>$<hashHex>`).
 * Intended for migration tooling and regression tests verifying seamless v1.x upgrades.
 */
export async function hashPasswordLegacyPbkdf2(
  password: string,
  iterations: number = PBKDF2_BOUNDS.defaultIterations,
): Promise<string> {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error('Password exceeds maximum length');
  }
  const rawIter = Number.isFinite(iterations)
    ? Math.floor(iterations)
    : PBKDF2_BOUNDS.defaultIterations;
  const safeIter = Math.max(
    PBKDF2_BOUNDS.minIterations,
    Math.min(PBKDF2_BOUNDS.maxIterations, rawIter),
  );
  const salt = randomBytes(16);
  const derived = await pbkdf2Async(password, salt, safeIter, PBKDF2_BOUNDS.keylen);
  return `pbkdf2$${safeIter}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt$` or legacy `pbkdf2$` hash
 * using constant-time `crypto.timingSafeEqual`.
 */
export async function verifyPassword(
  password: string,
  stored: string | null | undefined,
): Promise<boolean> {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  if (typeof stored !== 'string' || stored.length === 0 || stored.length > MAX_STORED_HASH_LENGTH) {
    return false;
  }

  const parts = stored.split('$');
  const scheme = parts[0];

  if (scheme === 'scrypt') {
    if (parts.length !== 6) return false;
    const [, nStr, rStr, pStr, saltHex, hashHex] = parts;
    if (!DIGITS_RE.test(nStr) || !DIGITS_RE.test(rStr) || !DIGITS_RE.test(pStr)) {
      return false;
    }
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (!isPowerOfTwo(N) || N < 1024 || N > 131072) return false;
    if (!Number.isInteger(r) || r < 1 || r > 32) return false;
    if (!Number.isInteger(p) || p < 1 || p > 16) return false;

    const requiredMem = 128 * N * r;
    if (requiredMem > 128 * 1024 * 1024) return false;
    if (N * r * p > 131072 * 8 * 4) return false;

    const salt = decodeHexSafe(saltHex, 16, 64);
    const expected = decodeHexSafe(hashHex, 16, 128);
    if (!salt || !expected) return false;

    try {
      const actual = await scryptAsync(password, salt, expected.length, {
        N,
        r,
        p,
        maxmem: Math.max(SCRYPT_PARAMS.maxmem, requiredMem * 2),
      });
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  if (scheme === 'pbkdf2') {
    if (parts.length !== 4) return false;
    const [, iterStr, saltHex, hashHex] = parts;
    if (!DIGITS_RE.test(iterStr)) return false;
    const iterations = Number(iterStr);
    if (
      !Number.isInteger(iterations) ||
      iterations < PBKDF2_BOUNDS.minIterations ||
      iterations > PBKDF2_BOUNDS.maxIterations
    ) {
      return false;
    }

    const salt = decodeHexSafe(saltHex, 16, 64);
    const expected = decodeHexSafe(hashHex, PBKDF2_BOUNDS.keylen, PBKDF2_BOUNDS.keylen);
    if (!salt || !expected) return false;

    try {
      const actual = await pbkdf2Async(password, salt, iterations, expected.length);
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Returns `true` when the stored password hash should be re-hashed on next successful login
 * (always `true` for legacy `pbkdf2$` hashes, malformed strings, or weaker scrypt params).
 */
export function needsPasswordRehash(stored: string | null | undefined): boolean {
  if (typeof stored !== 'string' || stored.length === 0) return true;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return true;
  const [, nStr, rStr, pStr, saltHex, hashHex] = parts;
  if (!DIGITS_RE.test(nStr) || !DIGITS_RE.test(rStr) || !DIGITS_RE.test(pStr)) {
    return true;
  }
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (!isPowerOfTwo(N) || N < SCRYPT_PARAMS.N) return true;
  if (r < SCRYPT_PARAMS.r || p < SCRYPT_PARAMS.p) return true;
  if (!decodeHexSafe(saltHex, SCRYPT_PARAMS.saltBytes, 64)) return true;
  if (!decodeHexSafe(hashHex, SCRYPT_PARAMS.keylen, 128)) return true;
  return false;
}

/**
 * Generates a compact random ID with optional prefix (e.g. `usr_<20hex>` or `<32hex>`).
 */
export function randomId(prefix = ''): string {
  const uuid = randomUUID().replace(/-/g, '');
  return prefix ? `${prefix}_${uuid.slice(0, 20)}` : uuid;
}

/**
 * Generates an unbiased numeric string ID (first digit 1..9), matching v1.x post ID format.
 */
export function randomNumericId(length = 12): string {
  const len = Math.max(6, Math.min(24, Math.floor(Number(length) || 12)));
  const digits: string[] = new Array(len);
  let filled = 0;
  while (filled < len) {
    const buf = randomBytes(len * 2);
    for (let i = 0; i < buf.length && filled < len; i += 1) {
      const b = buf[i];
      if (filled === 0) {
        if (b < 243) {
          digits[filled] = String((b % 9) + 1);
          filled += 1;
        }
      } else if (b < 250) {
        digits[filled] = String(b % 10);
        filled += 1;
      }
    }
  }
  return digits.join('');
}

export function isValidNumericId(
  value: unknown,
  options: { min?: number; max?: number } = {},
): value is string {
  const min = options.min ?? 6;
  const max = options.max ?? 24;
  if (typeof value !== 'string') return false;
  if (value.length < min || value.length > max) return false;
  return /^[1-9][0-9]*$/.test(value);
}

/**
 * Generates a cryptographically strong random hex token (default 32 bytes -> 64 hex chars).
 */
export function randomToken(byteLength = 32): string {
  const rawLen = Number.isFinite(byteLength) ? Math.floor(byteLength) : 32;
  const len = Math.max(16, Math.min(128, rawLen));
  return randomBytes(len).toString('hex');
}

/**
 * Computes lowercase SHA-256 hex digest of a UTF-8 string or byte array.
 */
export function sha256Hex(input: string | Uint8Array): string {
  const hash = createHash('sha256');
  if (typeof input === 'string') {
    hash.update(input, 'utf8');
  } else {
    hash.update(input);
  }
  return hash.digest('hex');
}

/**
 * Constant-time comparison for secret tokens (hashes both inputs with SHA-256 first
 * to avoid leaking token length).
 */
export function safeTokenEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const h1 = createHash('sha256').update(a, 'utf8').digest();
  const h2 = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(h1, h2);
}

/**
 * Deterministic FNV-1a hash mapped to [0, 1) for stable cursor-paginated recommend feed sorting.
 */
export function stableHashUnit(id: string): number {
  const s = String(id || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}
