import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

class MemStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
}

const storage = new MemStorage();
vi.stubGlobal('window', { localStorage: storage });

const {
  composeDraftKeyForUid,
  readIsolatedComposeDraft,
  writeIsolatedComposeDraft,
  purgeForeignComposeDrafts,
} = await import('@web/stores/prefs');
const { useAuthStore } = await import('@web/stores/auth');
const { apiRequest } = await import('@web/api/client');

const draft = {
  blockId: 'b_discussion',
  title: 'secret title',
  content: 'secret content',
  isAnonymous: false,
  visibility: 'public' as const,
  allowedUserIdsText: '',
  pollEnabled: false,
  pollQuestion: '',
  pollOptions: ['', ''],
  pollExpiresHours: 72,
};

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const userA = { id: 'u_A', name: 'A', role: 'user' as const, permissions: '31', exp: 0, level: 1 };
const userB = { id: 'u_B', name: 'B', role: 'user' as const, permissions: '31', exp: 0, level: 1 };

beforeEach(() => {
  storage.clear();
  setActivePinia(createPinia());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.stubGlobal('window', { localStorage: storage });
});

describe('P1-7 user-isolated compose drafts', () => {
  it('guest (null uid) can NEVER read a logged-in user draft', () => {
    writeIsolatedComposeDraft('u_A', draft, storage);
    expect(readIsolatedComposeDraft(null, storage)).toBeNull();
    expect(readIsolatedComposeDraft(undefined, storage)).toBeNull();
    expect(readIsolatedComposeDraft('', storage)).toBeNull();
    expect(readIsolatedComposeDraft('   ', storage)).toBeNull();
  });

  it('another user cannot read it', () => {
    writeIsolatedComposeDraft('u_A', draft, storage);
    expect(readIsolatedComposeDraft('u_B', storage)).toBeNull();
    expect(readIsolatedComposeDraft('u_A', storage)?.content).toBe('secret content');
  });

  it('tampered uid inside a key is purged', () => {
    storage.setItem(
      composeDraftKeyForUid('u_B'),
      JSON.stringify({ ...draft, uid: 'u_A', expiresAt: Date.now() + 1e6 }),
    );
    expect(readIsolatedComposeDraft('u_B', storage)).toBeNull();
    expect(storage.getItem(composeDraftKeyForUid('u_B'))).toBeNull();
  });

  it('expired drafts are purged', () => {
    const now = 1_000_000;
    writeIsolatedComposeDraft('u_A', draft, storage, now, 60_000);
    expect(readIsolatedComposeDraft('u_A', storage, now + 59_000)).not.toBeNull();
    expect(readIsolatedComposeDraft('u_A', storage, now + 61_000)).toBeNull();
    expect(storage.getItem(composeDraftKeyForUid('u_A'))).toBeNull();
  });

  it('missing expiresAt / garbage JSON purged', () => {
    storage.setItem(composeDraftKeyForUid('u_A'), JSON.stringify({ ...draft, uid: 'u_A' }));
    expect(readIsolatedComposeDraft('u_A', storage)).toBeNull();
    storage.setItem(composeDraftKeyForUid('u_A'), '{not json');
    expect(readIsolatedComposeDraft('u_A', storage)).toBeNull();
  });

  it('legacy un-namespaced v1 draft is always removed', () => {
    storage.setItem('rippling.compose.draft.v1', JSON.stringify({ title: 'old' }));
    readIsolatedComposeDraft(null, storage);
    expect(storage.getItem('rippling.compose.draft.v1')).toBeNull();
  });

  it('guest cannot write a draft', () => {
    expect(writeIsolatedComposeDraft(null, draft, storage)).toBeNull();
    expect(storage.length).toBe(0);
  });

  it('purgeForeignComposeDrafts keeps only the given uid', () => {
    writeIsolatedComposeDraft('u_A', draft, storage);
    writeIsolatedComposeDraft('u_B', draft, storage);
    storage.setItem('rippling.theme.v2', 'dark');
    purgeForeignComposeDrafts('u_B', storage);
    expect(storage.getItem(composeDraftKeyForUid('u_A'))).toBeNull();
    expect(storage.getItem(composeDraftKeyForUid('u_B'))).not.toBeNull();
    expect(storage.getItem('rippling.theme.v2')).toBe('dark');
  });
});

describe('P1-6 a 401 must not wipe drafts; explicit logout must', () => {
  it('background 401 -> sessionExpired, draft preserved, can() fails closed', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(userA);
    writeIsolatedComposeDraft('u_A', draft, storage);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'x' } })));
    await expect(apiRequest('/api/chat/messages')).rejects.toMatchObject({ status: 401 });

    expect(auth.sessionExpired).toBe(true);
    expect(auth.authModalOpen).toBe(true);
    expect(auth.isLoggedIn).toBe(false);
    expect(auth.can(1n)).toBe(false);
    expect(readIsolatedComposeDraft('u_A', storage)?.content).toBe('secret content');
  });

  it('LOGIN_WALL_REQUIRED 401 does not mark the session expired', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(userA);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { success: false, error: { code: 'LOGIN_WALL_REQUIRED' } })));
    await expect(apiRequest('/api/recommend')).rejects.toBeTruthy();
    expect(auth.sessionExpired).toBe(false);
  });

  it('re-login as the same user keeps the draft', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(userA);
    writeIsolatedComposeDraft('u_A', draft, storage);
    auth.markSessionExpired();
    auth.applySessionUser(userA);
    expect(auth.sessionExpired).toBe(false);
    expect(readIsolatedComposeDraft('u_A', storage)).not.toBeNull();
  });

  it('switching account purges the previous user draft', () => {
    const auth = useAuthStore();
    auth.applySessionUser(userA);
    writeIsolatedComposeDraft('u_A', draft, storage);
    auth.applySessionUser(userB);
    expect(storage.getItem(composeDraftKeyForUid('u_A'))).toBeNull();
  });

  it('explicit logout clears drafts even when the network fails', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(userA);
    writeIsolatedComposeDraft('u_A', draft, storage);
    writeIsolatedComposeDraft('u_other', draft, storage);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('network down');
    }));
    await auth.explicitLogout();
    expect(auth.user).toBeNull();
    expect(storage.getItem(composeDraftKeyForUid('u_A'))).toBeNull();
    expect(storage.getItem(composeDraftKeyForUid('u_other'))).toBeNull();
    // next guest on the shared computer sees nothing
    expect(readIsolatedComposeDraft(null, storage)).toBeNull();
  });
});

describe('P1-8 frontend admin gating uses shared canAdminCap', () => {
  it('moderator preset cannot see admin tabs; admin preset sees exactly the server caps', () => {
    const auth = useAuthStore();
    const MOD = (1n | 2n | 4n | 8n | 16n | (1n << 8n) | (1n << 12n)).toString();
    auth.applySessionUser({ ...userA, permissions: MOD });
    expect(auth.canAdmin('forbiddenWords')).toBe(false);
    expect(auth.canAdmin('overview')).toBe(false);
    const ADMIN_MOD = (BigInt(MOD) | (1n << 24n)).toString();
    auth.applySessionUser({ ...userA, permissions: ADMIN_MOD });
    expect(auth.canAdmin('forbiddenWords')).toBe(true);
    expect(auth.canAdmin('ipLogs')).toBe(false);
    expect(auth.canAdmin('manageConfig')).toBe(false);
  });
});

describe('API client', () => {
  it('sends same-origin credentials and JSON content type on writes', async () => {
    const f = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse(200, { success: true, data: { ok: 1 } }));
    vi.stubGlobal('fetch', f);
    await apiRequest('/api/post', { method: 'POST', body: { a: 1 } });
    const init = f.mock.calls[0]![1];
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });
});

/* ======================= Markdown URL Sanitizer, Image Validation & Nginx 安全头 ======================= */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sanitizeUrl, escapeHtml, highlightSearchHtml } from '@web/utils/markdown';
import { validateImageFile } from '@web/utils/image-compress';

describe('frontend URL sanitizer & image upload gate', () => {
  it('blocks javascript:, data:, vbscript:, backslash open-redirect, and /api/ image SSRF/CSRF', () => {
    expect(sanitizeUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeUrl('JAVASCRIPT:alert(1)')).toBe('');
    expect(sanitizeUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(sanitizeUrl('/\\evil.com')).toBe('');
    expect(sanitizeUrl('//evil.com')).toBe('');
    expect(sanitizeUrl('https://example.com/ok')).toBe('https://example.com/ok');
    expect(sanitizeUrl('mailto:hi@school.edu')).toBe('mailto:hi@school.edu');
    expect(sanitizeUrl('/post/123')).toBe('/post/123');
    // Image URLs: https only or safe non-/api relative path
    expect(sanitizeUrl('http://insecure.example/a.png', true)).toBe('');
    expect(sanitizeUrl('/api/auth/logout', true)).toBe('');
    expect(sanitizeUrl('/./api/auth/logout', true)).toBe('');
    expect(sanitizeUrl('/%61pi/auth/logout', true)).toBe('');
    expect(sanitizeUrl('https://img.yourdomain.com/approved/public/a.webp', true)).toBe(
      'https://img.yourdomain.com/approved/public/a.webp',
    );
  });

  it('highlightSearchHtml escapes HTML payloads before marking', () => {
    const out = highlightSearchHtml('<img src=x onerror=alert(1)> hello', 'hello');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
    expect(out).toContain('<mark class="search-hl">hello</mark>');
    expect(escapeHtml(`"a'b&c<>`)).toBe('&quot;a&#39;b&amp;c&lt;&gt;');
  });

  it('validateImageFile rejects SVG/HTML/JS and accepts WebP/PNG/JPEG/GIF', () => {
    const makeFile = (name: string, type: string, size = 1024) =>
      ({ name, type, size }) as unknown as File;
    expect(() => validateImageFile(makeFile('evil.svg', 'image/svg+xml'))).toThrow();
    expect(() => validateImageFile(makeFile('evil.svg', 'image/png'))).toThrow();
    expect(() => validateImageFile(makeFile('evil.html', 'image/webp'))).toThrow();
    expect(() => validateImageFile(makeFile('evil.js', 'application/javascript'))).toThrow();
    expect(() => validateImageFile(makeFile('empty.png', 'image/png', 0))).toThrow();
    expect(() => validateImageFile(makeFile('ok.webp', 'image/webp', 2048))).not.toThrow();
    expect(() => validateImageFile(makeFile('ok.png', 'image/png', 2048))).not.toThrow();
  });
});

describe('deploy/nginx.conf security headers & SPA fallback', () => {
  it('下发严格 CSP / HSTS / X-Frame-Options / nosniff，并对 /assets 启用 immutable 缓存', () => {
    const conf = readFileSync(resolve(process.cwd(), 'deploy/nginx.conf'), 'utf8');

    /* 全局安全响应头 */
    expect(conf).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');
    expect(conf).toContain('X-Content-Type-Options "nosniff"');
    expect(conf).toContain('X-Frame-Options "DENY"');
    expect(conf).toContain('Referrer-Policy "strict-origin-when-cross-origin"');
    expect(conf).toContain('Permissions-Policy "camera=(), microphone=(), geolocation=()"');

    /* CSP：禁止内联/eval 脚本、禁止对象与内嵌框架，且不得残留占位 CDN 域名 */
    const cspMatch = conf.match(/Content-Security-Policy\s+"([^"]+)"/);
    expect(cspMatch).toBeTruthy();
    const csp = cspMatch![1];
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('yourdomain');

    /* 静态资源长期不可变缓存；入口 HTML 必须协商缓存，避免发版后命中陈旧页面 */
    expect(conf).toMatch(/location\s+\/assets\/\s*\{[^}]*immutable/s);
    expect(conf).toMatch(/location\s+=\s+\/index\.html\s*\{[^}]*must-revalidate/s);

    /* SPA 回退与 API 反代 */
    expect(conf).toContain('try_files $uri $uri/ /index.html');
    expect(conf).toMatch(/location\s+\/api\/\s*\{[^}]*proxy_pass\s+http:\/\/127\.0\.0\.1:8788/s);

    /* 关键安全项：客户端真实 IP 必须由 Nginx 强制覆写，防止伪造 EO-Connecting-IP */
    expect(conf).toContain('proxy_set_header EO-Connecting-IP $remote_addr');

    /* TLS 基线 */
    expect(conf).toContain('ssl_protocols       TLSv1.2 TLSv1.3');
    expect(conf).toContain('return 301 https://$host$request_uri');
  });
});
