import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import {
  StartupEnvError,
  assertProductionStartupReady,
  parseEnv,
  resolveTrustedOrigins,
  validateStartupEnv,
} from '@server/env';
import {
  createSecurityMiddleware,
  getClientIp,
  isLoopbackIp,
  isSecureRequest,
  normalizeValidIp,
  sanitizeNickname,
} from '@server/middleware/security';
import { checkCsrfOrigin, createCsrfMiddleware, hasStrictJsonContentType } from '@server/middleware/csrf';
import { checkSlidingWindowLimit } from '@server/middleware/rate-limit';
import { MemoryKvStore } from '@server/services/cache-kv';

const prod = parseEnv({ NODE_ENV: 'production', SETUP_TOKEN: 'x'.repeat(48), SITE_ORIGIN: 'https://wall.test' });
const dev = parseEnv({ NODE_ENV: 'development' });

const req = (headers: Record<string, string> = {}, method = 'GET', url = 'https://wall.test/api/x', body?: string) =>
  new Request(url, { method, headers, body });

describe('env fail-fast (P0-4)', () => {
  it('production + not initialized + no SETUP_TOKEN => error', () => {
    const env = parseEnv({ NODE_ENV: 'production' });
    const r = validateStartupEnv(env, { initialized: false, hasSuperAdmin: false });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/SETUP_TOKEN/);
    expect(() => assertProductionStartupReady(env)).toThrow(StartupEnvError);
    try {
      assertProductionStartupReady(env);
    } catch (e) {
      expect((e as StartupEnvError).code).toBe('SETUP_TOKEN_REQUIRED');
    }
  });

  it('production with token, or already initialized, is OK', () => {
    expect(validateStartupEnv(prod).ok).toBe(true);
    const noTok = parseEnv({ NODE_ENV: 'production', SITE_ORIGIN: 'https://wall.test' });
    expect(validateStartupEnv(noTok, { initialized: true, hasSuperAdmin: true }).ok).toBe(true);
  });

  it('development without token is OK', () => {
    expect(validateStartupEnv(dev).ok).toBe(true);
  });

  it('production ignores http:// trusted origins', () => {
    const env = parseEnv({ NODE_ENV: 'production', TRUSTED_ORIGINS: 'http://evil.test,https://ok.test' });
    const set = resolveTrustedOrigins(env);
    expect(set.has('http://evil.test')).toBe(false);
    expect(set.has('https://ok.test')).toBe(true);
  });
});

describe('trusted client IP (P1-5)', () => {
  it('trusts EO-Connecting-IP', () => {
    expect(getClientIp(req({ 'EO-Connecting-IP': '203.0.113.7' }), prod)).toBe('203.0.113.7');
  });

  it.each([
    ['x-forwarded-for', '1.2.3.4'],
    ['x-real-ip', '1.2.3.4'],
    ['cf-connecting-ip', '1.2.3.4'],
    ['x-cardien-client-ip', '127.0.0.1'],
    ['true-client-ip', '1.2.3.4'],
    ['forwarded', 'for=1.2.3.4'],
  ])('ignores spoofable %s in production', (h, v) => {
    expect(getClientIp(req({ [h]: v }), prod)).toBe('unknown');
  });

  it('spoofed headers never override EO-Connecting-IP', () => {
    expect(
      getClientIp(req({ 'EO-Connecting-IP': '198.51.100.2', 'x-forwarded-for': '127.0.0.1', 'x-cardien-client-ip': '127.0.0.1' }), prod),
    ).toBe('198.51.100.2');
  });

  it('uses rightmost IP when EO-Connecting-IP has comma-separated values', () => {
    expect(
      getClientIp(req({ 'EO-Connecting-IP': '127.0.0.1, 198.51.100.9' }), prod),
    ).toBe('198.51.100.9');
  });

  it('never falls back to 127.0.0.1 in production, even with loopback socket', () => {
    expect(getClientIp(req(), prod, '127.0.0.1')).toBe('unknown');
    expect(isLoopbackIp('unknown')).toBe(false);
  });

  it('invalid EO value => unknown', () => {
    expect(getClientIp(req({ 'EO-Connecting-IP': 'not-an-ip' }), prod)).toBe('unknown');
    expect(getClientIp(req({ 'EO-Connecting-IP': '999.1.1.1' }), prod)).toBe('unknown');
  });

  it('dev may use socket ip', () => {
    expect(getClientIp(req(), dev, '127.0.0.1')).toBe('127.0.0.1');
  });

  it('normalizeValidIp canonicalizes IPv6 and IPv4-mapped', () => {
    expect(normalizeValidIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeValidIp('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1');
    expect(normalizeValidIp('[::1]:443')).toBe('::1');
    expect(normalizeValidIp('1.2.3.4:8080')).toBe('1.2.3.4');
    expect(normalizeValidIp('1:2:3:4:5:6:7:8:9')).toBe('');
    expect(normalizeValidIp('a'.repeat(80))).toBe('');
  });

  it('production cookies are always Secure', () => {
    expect(isSecureRequest(req({}, 'GET', 'http://wall.test/api'), prod)).toBe(true);
    expect(isSecureRequest(req({}, 'GET', 'http://wall.test/api'), dev)).toBe(false);
  });
});

describe('CSRF + JSON gate', () => {
  it('safe methods always pass', () => {
    expect(checkCsrfOrigin(req({ 'sec-fetch-site': 'cross-site' }), prod)).toBe(true);
  });

  it('rejects Sec-Fetch-Site: cross-site', () => {
    expect(checkCsrfOrigin(req({ 'sec-fetch-site': 'cross-site', origin: 'https://wall.test' }, 'POST'), prod)).toBe(false);
  });

  it('rejects foreign Origin', () => {
    expect(checkCsrfOrigin(req({ origin: 'https://evil.test' }, 'POST'), prod)).toBe(false);
    expect(checkCsrfOrigin(req({ 'sec-fetch-site': 'same-origin', origin: 'https://evil.test' }, 'POST'), prod)).toBe(false);
  });

  it('rejects foreign Referer when no Origin', () => {
    expect(checkCsrfOrigin(req({ referer: 'https://evil.test/x' }, 'POST'), prod)).toBe(false);
  });

  it('same-site requires an explicitly trusted origin', () => {
    expect(checkCsrfOrigin(req({ 'sec-fetch-site': 'same-site', origin: 'https://sub.wall.test' }, 'POST'), prod)).toBe(false);
  });

  it('accepts same-origin', () => {
    expect(checkCsrfOrigin(req({ 'sec-fetch-site': 'same-origin', origin: 'https://wall.test' }, 'POST'), prod)).toBe(true);
  });

  it('unknown Sec-Fetch-Site value rejected', () => {
    expect(checkCsrfOrigin(req({ 'sec-fetch-site': 'weird' }, 'POST'), prod)).toBe(false);
  });

  it('JSON gate: rejects form / text / multipart writes', () => {
    for (const ct of ['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x', 'application/jsonx']) {
      expect(hasStrictJsonContentType(req({ 'content-type': ct }, 'POST', undefined, 'a=1'))).toBe(false);
    }
    expect(hasStrictJsonContentType(req({ 'content-type': 'application/json; charset=utf-8' }, 'POST', undefined, '{}'))).toBe(true);
    expect(hasStrictJsonContentType(req({}, 'POST'))).toBe(true);
    expect(hasStrictJsonContentType(req({}, 'POST', undefined, 'a=1'))).toBe(false);
  });

  it('middleware returns 403 / 415 envelopes', async () => {
    const app = new Hono();
    app.use('*', createCsrfMiddleware(prod));
    app.post('/x', (c) => c.json({ success: true }));
    const r1 = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r1.status).toBe(403);
    expect(((await r1.json()) as { error: { code: string } }).error.code).toBe('CSRF_REJECTED');
    const r2 = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hi',
    });
    expect(r2.status).toBe(415);
    const r3 = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://wall.test' },
      body: '{}',
    });
    expect(r3.status).toBe(200);
  });
});

describe('security headers & body cap', () => {
  const app = new Hono();
  app.use('*', createSecurityMiddleware(prod, { maxBodyBytes: 1024, resolveSocketIp: () => '127.0.0.1' }));
  app.all('/x', (c) => c.json({ ip: (c.get as (k: string) => unknown)('clientIp') }));
  app.get('/api/health', (c) => c.json({ ok: true }));

  const prodHeaders = { 'EO-Connecting-IP': '203.0.113.10' };

  it('sets strict headers and fails closed (400) in prod without EO-Connecting-IP except loopback /api/health', async () => {
    const missingIp = await app.request('https://wall.test/x');
    expect(missingIp.status).toBe(400);
    expect(missingIp.headers.get('x-frame-options')).toBe('DENY');

    const health = await app.request('https://wall.test/api/health');
    expect(health.status).toBe(200);

    const r = await app.request('https://wall.test/x', { headers: prodHeaders });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('strict-transport-security')).toContain('max-age=31536000');
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('413 when declared body too large', async () => {
    const r = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { ...prodHeaders, 'content-type': 'application/json', 'content-length': '999999' },
      body: '{}',
    });
    expect(r.status).toBe(413);
  });

  it('413 when actual streamed body too large (lying content-length absent)', async () => {
    const r = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { ...prodHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ a: 'x'.repeat(5000) }),
    });
    expect(r.status).toBe(413);
  }, 5000);

  it('small JSON body still reaches the handler', async () => {
    const r = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { ...prodHeaders, 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(r.status).toBe(200);
  }, 5000);

  it('400 on malformed content-length', async () => {
    const r = await app.request('https://wall.test/x', {
      method: 'POST',
      headers: { ...prodHeaders, 'content-type': 'application/json', 'content-length': '12abc' },
      body: '{}',
    });
    expect([400, 413]).toContain(r.status);
  });

  it('exposes trusted IP in context', async () => {
    const r = await app.request('https://wall.test/x', { headers: { 'EO-Connecting-IP': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' } });
    expect(((await r.json()) as { ip: string }).ip).toBe('203.0.113.9');
  });
});

describe('sliding window Retry-After', () => {
  it.each([
    { limit: 10, windowMs: 1_000, elapsed: 0, delay: 2 },
    { limit: 5, windowMs: 60_000, elapsed: 59_500, delay: 21 },
    { limit: 5, windowMs: 60_000, elapsed: 60_000, delay: 24 },
    { limit: 1, windowMs: 500, elapsed: 100, delay: 1 },
  ])('allows a quiet retry at the advertised delay ($limit per $windowMs ms, +$elapsed ms)', async ({
    limit, windowMs, elapsed, delay,
  }) => {
    let now = 2 * windowMs;
    const kv = new MemoryKvStore({ now: () => now });
    const attempt = () => checkSlidingWindowLimit(kv, 'test', limit, windowMs, now);
    for (let i = 0; i < limit; i++) {
      expect(await attempt()).toMatchObject({ allowed: true, retryAfterSec: 0 });
    }
    now += elapsed;
    const denied = await attempt();
    expect(denied).toMatchObject({ allowed: false, retryAfterSec: delay });
    now += denied.retryAfterSec * 1000;
    expect(await attempt()).toMatchObject({ allowed: true, retryAfterSec: 0 });
  });
});

describe('nickname sanitizer', () => {
  it('strips bidi overrides / invisible fillers and NFKC-folds', () => {
    expect(sanitizeNickname('ａｄｍｉｎ')).toBe('admin');
    expect(sanitizeNickname('ad\u200Bmin')).toBe('admin');
    expect(sanitizeNickname('\u202Eevil')).toBe('evil');
    expect(sanitizeNickname('\u3164\u3164')).toBe('');
  });
});
