import { describe, expect, it } from 'vitest';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  hashPassword,
  hashPasswordLegacyPbkdf2,
  needsPasswordRehash,
  randomId,
  randomToken,
  safeTokenEqual,
  sha256Hex,
  verifyPassword,
} from '@server/services/password';
import {
  MemoryStorageService,
  createR2Storage,
  buildQuarantineKey,
  detectImageMagicBytes,
} from '@server/services/storage-r2';
import { MemoryKvStore } from '@server/services/cache-kv';
import { createApp } from '@server/app';

/** Build a v1.x-format hash exactly like the old Web Crypto implementation (src/shared/crypto.js). */
function v1Pbkdf2Hash(password: string, iterations = 100_000): string {
  const salt = randomBytes(16);
  const bits = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return `pbkdf2$${iterations}$${salt.toString('hex')}$${bits.toString('hex')}`;
}

describe('storage configuration', () => {
  it('rejects incomplete R2 configuration instead of silently using memory', () => {
    expect(() => createR2Storage({ endpoint: 'https://r2.example.test' })).toThrow('R2 配置不完整');
  });

  it('allows zero-config development while rejecting production without R2', () => {
    const db = {} as never;
    expect(() => createApp({ db, env: { NODE_ENV: 'development' } })).not.toThrow();
    expect(() => createApp({ db, env: { NODE_ENV: 'production' } })).toThrow('生产环境必须配置完整的 R2');
  });
});

describe('scrypt password hashing', () => {
  it('produces scrypt$16384$8$1$<salt32hex>$<hash64hex>', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  });

  it('uses a random salt per hash', async () => {
    const [a, b] = await Promise.all([hashPassword('same-pass'), hashPassword('same-pass')]);
    expect(a).not.toBe(b);
  });

  it('verifies correct password and rejects wrong password', async () => {
    const h = await hashPassword('P@ssw0rd!中文');
    expect(await verifyPassword('P@ssw0rd!中文', h)).toBe(true);
    expect(await verifyPassword('P@ssw0rd!中', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
  });

  it('fresh scrypt hashes do not need rehash', async () => {
    expect(needsPasswordRehash(await hashPassword('abcdefgh'))).toBe(false);
  });

  it('rejects malformed / tampered / DoS parameter hashes', async () => {
    const h = await hashPassword('abcdefgh');
    const parts = h.split('$');
    // flip one hash nibble
    const last = parts[5];
    const tampered = [...parts.slice(0, 5), (last[0] === 'a' ? 'b' : 'a') + last.slice(1)].join('$');
    expect(await verifyPassword('abcdefgh', tampered)).toBe(false);
    // huge N (memory DoS) refused
    expect(await verifyPassword('abcdefgh', ['scrypt', '1048576', '8', '1', parts[4], parts[5]].join('$'))).toBe(false);
    // non power-of-two N
    expect(await verifyPassword('abcdefgh', ['scrypt', '16383', '8', '1', parts[4], parts[5]].join('$'))).toBe(false);
    expect(await verifyPassword('abcdefgh', 'scrypt$x')).toBe(false);
    expect(await verifyPassword('abcdefgh', 'plaintext')).toBe(false);
    expect(await verifyPassword('abcdefgh', null)).toBe(false);
    expect(await verifyPassword('abcdefgh', undefined)).toBe(false);
    expect(await verifyPassword('abcdefgh', 'x'.repeat(600))).toBe(false);
    expect(await verifyPassword('a'.repeat(2000), h)).toBe(false);
  });

  it('weaker scrypt params need rehash', () => {
    const salt = 'a'.repeat(32);
    const hash = 'b'.repeat(64);
    expect(needsPasswordRehash(`scrypt$1024$8$1$${salt}$${hash}`)).toBe(true);
    expect(needsPasswordRehash(`scrypt$16384$4$1$${salt}$${hash}`)).toBe(true);
    expect(needsPasswordRehash(`scrypt$16384$8$1$${salt}$${hash}`)).toBe(false);
    expect(needsPasswordRehash('')).toBe(true);
    expect(needsPasswordRehash(null)).toBe(true);
  });
});

describe('legacy v1.x pbkdf2$ compatibility', () => {
  it('verifies a hash produced by the v1 algorithm and flags it for rehash', async () => {
    const legacy = v1Pbkdf2Hash('legacyPass123');
    expect(await verifyPassword('legacyPass123', legacy)).toBe(true);
    expect(await verifyPassword('legacyPass124', legacy)).toBe(false);
    expect(needsPasswordRehash(legacy)).toBe(true);
  });

  it('hashPasswordLegacyPbkdf2 output round-trips', async () => {
    const legacy = await hashPasswordLegacyPbkdf2('abc12345');
    expect(legacy).toMatch(/^pbkdf2\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyPassword('abc12345', legacy)).toBe(true);
  });

  it('supports higher iteration counts within bounds and rejects out-of-range ones', async () => {
    const hi = v1Pbkdf2Hash('pw-hi-iter', 200_000);
    expect(await verifyPassword('pw-hi-iter', hi)).toBe(true);
    const parts = v1Pbkdf2Hash('pw-low', 100_000).split('$');
    expect(await verifyPassword('pw-low', ['pbkdf2', '1000', parts[2], parts[3]].join('$'))).toBe(false);
    expect(await verifyPassword('pw-low', ['pbkdf2', '9999999', parts[2], parts[3]].join('$'))).toBe(false);
  });

  it('upgrade flow: legacy verify -> rehash scrypt -> verify new', async () => {
    const legacy = v1Pbkdf2Hash('upgrade-me');
    expect(await verifyPassword('upgrade-me', legacy)).toBe(true);
    expect(needsPasswordRehash(legacy)).toBe(true);
    const upgraded = await hashPassword('upgrade-me');
    expect(upgraded.startsWith('scrypt$')).toBe(true);
    expect(needsPasswordRehash(upgraded)).toBe(false);
    expect(await verifyPassword('upgrade-me', upgraded)).toBe(true);
  });
});

describe('crypto helpers', () => {
  it('sha256Hex matches known vector', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(sha256Hex('abc'));
  });

  it('randomToken is 64 hex chars and unique', () => {
    const a = randomToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(randomToken()).not.toBe(a);
  });

  it('randomId uses prefix', () => {
    expect(randomId('usr')).toMatch(/^usr_[0-9a-f]{20}$/);
  });

  it('safeTokenEqual is exact', () => {
    expect(safeTokenEqual('abc', 'abc')).toBe(true);
    expect(safeTokenEqual('abc', 'abd')).toBe(false);
    expect(safeTokenEqual('', '')).toBe(false);
    expect(safeTokenEqual(null, 'x')).toBe(false);
  });
});

/* ---------------------------------- R2 ---------------------------------- */

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
const GIF = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00\x00\x00\x00');
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const enc = (s: string) => new TextEncoder().encode(s);

describe('Magic Bytes validator', () => {
  it.each([
    ['png', PNG, 'image/png'],
    ['jpeg', JPEG, 'image/jpeg'],
    ['gif', GIF, 'image/gif'],
    ['webp', WEBP, 'image/webp'],
  ] as const)('accepts genuine %s', (_n, bytes, mime) => {
    const r = detectImageMagicBytes(bytes);
    expect(r.valid).toBe(true);
    expect(r.detectedMime).toBe(mime);
  });

  it.each([
    ['svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">'],
    ['xml+svg', '<?xml version="1.0"?><svg>'],
    ['bom+svg', '\uFEFF<svg onload=alert(1)>'],
    ['whitespace+svg', '   \n<svg>'],
    ['html', '<!DOCTYPE html><html><script>'],
    ['html2', '<html><body>'],
    ['script', '<script>alert(1)</script>'],
    ['iframe', '<iframe src=x>'],
    ['js', 'function x(){}'],
    ['esm', 'import x from "y"'],
    ['shebang', '#!/bin/sh\nrm -rf /'],
    ['RIFF non-webp (AVI)', 'RIFF\x00\x00\x00\x00AVI LIST'],
    ['PDF', '%PDF-1.7\n'],
    ['ZIP', 'PK\x03\x04\x14\x00'],
    ['tiny', 'ab'],
    ['empty', ''],
  ])('rejects %s disguised as image', (_n, text) => {
    const r = detectImageMagicBytes(enc(text));
    expect(r.valid).toBe(false);
    expect(r.detectedMime).toBeNull();
  });

  it('a partial PNG signature is not accepted', () => {
    expect(detectImageMagicBytes(PNG.subarray(0, 6)).valid).toBe(false);
  });
});

describe('MemoryStorageService quarantine lifecycle', () => {
  it('buildQuarantineKey is canonical and sanitizes ext / id', () => {
    const now = new Date(Date.UTC(2026, 2, 5));
    expect(buildQuarantineKey('webp', now, 'abc-123')).toBe('quarantine/2026/03/abc-123.webp');
    expect(buildQuarantineKey('svg', now, 'x')).toBe('quarantine/2026/03/x.webp');
    expect(buildQuarantineKey('JPEG', now, 'x')).toBe('quarantine/2026/03/x.jpg');
    expect(buildQuarantineKey('png', now, '../../etc/passwd')).toBe('quarantine/2026/03/etcpasswd.png');
  });

  it('presign only accepts whitelisted MIME, sane size, quarantine key, 60s default', async () => {
    const s = new MemoryStorageService();
    const ok = await s.createPresignedUploadUrl({ contentType: 'image/webp', contentLength: 1000 });
    expect(ok.key.startsWith('quarantine/')).toBe(true);
    expect(ok.expiresInSec).toBe(60);
    expect(ok.method).toBe('PUT');
    await expect(s.createPresignedUploadUrl({ contentType: 'image/svg+xml', contentLength: 100 })).rejects.toThrow();
    await expect(s.createPresignedUploadUrl({ contentType: 'text/html', contentLength: 100 })).rejects.toThrow();
    await expect(s.createPresignedUploadUrl({ contentType: 'image/png', contentLength: 0 })).rejects.toThrow();
    await expect(
      s.createPresignedUploadUrl({ contentType: 'image/png', contentLength: 6 * 1024 * 1024 }),
    ).rejects.toThrow();
    await expect(
      s.createPresignedUploadUrl({ contentType: 'image/png', contentLength: 10, key: 'approved/public/x.png' }),
    ).rejects.toThrow();
    await expect(
      s.createPresignedUploadUrl({ contentType: 'image/png', contentLength: 10, key: 'quarantine/../approved/x.png' }),
    ).rejects.toThrow();
    await expect(
      s.createPresignedUploadUrl({ contentType: 'image/png', contentLength: 10, key: 'quarantine/x.svg' }),
    ).rejects.toThrow();
  });

  it('SVG uploaded under a .webp key is rejected by inspection', async () => {
    const s = new MemoryStorageService();
    const key = 'quarantine/2026/01/evil.webp';
    s.putTestObject(key, '<svg onload="alert(document.cookie)"></svg>', 'image/webp');
    const r = await s.inspectObjectMagicBytes(key);
    expect(r.valid).toBe(false);
  });

  it('HTML uploaded under a .png key is rejected by inspection', async () => {
    const s = new MemoryStorageService();
    const key = 'quarantine/2026/01/evil.png';
    s.putTestObject(key, '<html><script>alert(1)</script></html>', 'image/png');
    expect((await s.inspectObjectMagicBytes(key)).valid).toBe(false);
  });

  it('missing object / unsafe key fail closed', async () => {
    const s = new MemoryStorageService();
    expect((await s.inspectObjectMagicBytes('quarantine/none.webp')).valid).toBe(false);
    expect((await s.inspectObjectMagicBytes('../secret')).valid).toBe(false);
    await expect(s.createPresignedReadUrl('../secret')).rejects.toThrow();
  });

  it('promote public: moves quarantine -> approved/public and exposes CDN URL', async () => {
    const s = new MemoryStorageService({ publicCdnOrigin: 'https://img.example.test/' });
    const key = 'quarantine/2026/01/a.webp';
    s.putTestObject(key, WEBP);
    const r = await s.promoteFromQuarantine(key, 'public');
    expect(r.key).toBe('approved/public/2026/01/a.webp');
    expect(r.publicUrl).toBe('https://img.example.test/approved/public/2026/01/a.webp');
    expect(s.hasObject(key)).toBe(false);
    expect(s.hasObject(r.key)).toBe(true);
  });

  it('promote private: never exposes a public URL', async () => {
    const s = new MemoryStorageService();
    const key = 'quarantine/2026/01/b.png';
    s.putTestObject(key, PNG, 'image/png');
    const r = await s.promoteFromQuarantine(key, 'private');
    expect(r.key).toBe('approved/private/2026/01/b.png');
    expect(r.publicUrl).toBeNull();
    expect(s.getPublicUrl(r.key)).toBeNull();
    const signed = await s.createPresignedReadUrl(r.key);
    expect(signed).toContain('expires=300');
  });

  it('quarantine and private objects never get a public CDN URL', () => {
    const s = new MemoryStorageService();
    expect(s.getPublicUrl('quarantine/2026/01/a.webp')).toBeNull();
    expect(s.getPublicUrl('approved/private/2026/01/a.webp')).toBeNull();
    expect(s.getPublicUrl('approved/public/../private/a.webp')).toBeNull();
  });

  it('promote refuses non-quarantine source keys', async () => {
    const s = new MemoryStorageService();
    s.putTestObject('approved/public/x.webp', WEBP);
    await expect(s.promoteFromQuarantine('approved/public/x.webp', 'public')).rejects.toThrow();
    await expect(s.promoteFromQuarantine('quarantine/../x.webp', 'public')).rejects.toThrow();
  });
});

describe('MemoryKvStore', () => {
  it('incrWithTtl counts within window and resets after TTL', async () => {
    let now = 1_000_000;
    const kv = new MemoryKvStore({ now: () => now });
    expect(await kv.incrWithTtl('k', 10)).toBe(1);
    expect(await kv.incrWithTtl('k', 10)).toBe(2);
    now += 9_000;
    expect(await kv.incrWithTtl('k', 10)).toBe(3);
    now += 1_001;
    expect(await kv.incrWithTtl('k', 10)).toBe(1);
  });

  it('is bounded (LRU eviction prevents OOM)', async () => {
    const kv = new MemoryKvStore({ maxEntries: 16 });
    for (let i = 0; i < 100; i += 1) await kv.put(`k${i}`, 'v');
    expect(kv.size).toBeLessThanOrEqual(16);
    expect(await kv.get('k99')).toBe('v');
    expect(await kv.get('k0')).toBeNull();
  });

  it('preserves recency within each eviction group, including after clear and expiry', async () => {
    let now = 1_000;
    const kv = new MemoryKvStore({ maxEntries: 16, now: () => now });
    for (let i = 0; i < 14; i++) await kv.put('feedback:' + i, 'p');
    await kv.put('a', '1');
    await kv.put('b', '2');
    await kv.get('a');
    await kv.incrWithTtl('c', 1);
    expect(await kv.get('b')).toBeNull();
    expect(await kv.get('a')).toBe('1');
    now += 1_000;
    expect(kv.pruneExpired()).toBe(1);
    for (let i = 0; i < 80; i++) await kv.put('tag:' + i, 'n');
    expect(await kv.get('feedback:0')).toBe('p');
    expect(await kv.get('tag:77')).toBeNull();
    expect(await kv.get('tag:78')).toBe('n');
    kv.clear();
    for (let i = 0; i < 16; i++) await kv.put('feedback:' + i, 'v');
    await kv.get('feedback:0');
    await kv.put('new', 'n');
    expect(await kv.get('feedback:1')).toBeNull();
    expect(await kv.get('feedback:0')).toBe('v');
    expect(kv.size).toBe(16);
  });

  it('keeps LRU order across 16-bit slot growth and reuses released slots', async () => {
    const kv = new MemoryKvStore({ maxEntries: 65_535, now: () => 1_000 });
    for (let i = 0; i < 65_535; i++) await kv.put(String(i), 'v');
    expect(await kv.get('0')).toBe('v');
    await kv.put('overflow', 'new');
    expect(await kv.get('1')).toBeNull();
    await kv.delete('65534');
    await kv.put('replacement', 'ok');
    expect(await kv.get('replacement')).toBe('ok');
    expect(kv.size).toBe(65_535);
  });
});
