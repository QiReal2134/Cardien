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

/* ======================= Markdown URL Sanitizer, Image Validation & edgeone.json ======================= */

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

describe('edgeone.json security headers & SPA rewrites', () => {
  it('is valid JSON with strict CSP, HSTS, X-Frame-Options, nosniff, and immutable /assets/', () => {
    const raw = readFileSync(resolve(process.cwd(), 'edgeone.json'), 'utf8');
    const cfg = JSON.parse(raw) as {
      outputDirectory: string;
      rewrites: Array<{ source: string; destination: string }>;
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    expect(cfg.outputDirectory).toBe('./web/dist');
    expect(cfg.rewrites.some((r) => r.source.includes('/api/'))).toBe(true);
    expect(cfg.rewrites.some((r) => r.destination === '/index.html')).toBe(true);

    // 全局安全头规则：覆盖除 /api/* 外的所有页面（CSP 不应下发到 JSON 接口）
    const globalRule = cfg.headers.find((h) => h.source === '/(.*)' || h.source === '/((?!api/).*)');
    expect(globalRule).toBeDefined();
    const hdr = Object.fromEntries(globalRule!.headers.map((h) => [h.key.toLowerCase(), h.value]));
    expect(hdr['strict-transport-security']).toContain('max-age=31536000');
    expect(hdr['x-content-type-options']).toBe('nosniff');
    expect(hdr['x-frame-options']).toBe('DENY');
    expect(hdr['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(hdr['permissions-policy']).toContain('camera=()');
    const csp = hdr['content-security-policy'] || '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    // 不得残留占位 CDN 域名（真实图床域名由 IMG_CDN_ORIGIN 注入）
    expect(csp).not.toContain('yourdomain');

    const assetsRule = cfg.headers.find((h) => h.source.includes('/assets/'));
    expect(assetsRule?.headers.some((h) => h.key.toLowerCase() === 'cache-control' && h.value.includes('immutable'))).toBe(true);
  });
});
