import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { GXSC_INSTALLED } from '@shared/plugins';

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
const { useSiteStore } = await import('@web/stores/site');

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

it.skipIf(!GXSC_INSTALLED)('invalidates cached post data only when an effective plugin flag changes', async () => {
  const site = useSiteStore();
  site.bootstrapped = true;
  const fetch = vi.fn(async () => jsonResponse(200, { success: true, data: { poll: site.isPluginEnabled('polls') } }));
  vi.stubGlobal('fetch', fetch);
  const read = () => apiRequest('/api/post', { query: { id: 'plugin-cache-test' }, cacheTtlMs: 60_000 });
  const flags = { ...site.config.plugins, polls: false };
  site.applyConfig({ plugins: flags });
  expect(await read()).toEqual({ poll: false });
  site.applyConfig({ plugins: { ...flags } }, { fromServer: true });
  expect(await read()).toEqual({ poll: false });
  expect(fetch).toHaveBeenCalledOnce();
  site.applyConfig({ plugins: { ...flags, polls: true } });
  expect(await read()).toEqual({ poll: true });
  expect(fetch).toHaveBeenCalledTimes(2);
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
    storage.setItem('cardien.compose.draft.v1', JSON.stringify({ title: 'old' }));
    readIsolatedComposeDraft(null, storage);
    expect(storage.getItem('cardien.compose.draft.v1')).toBeNull();
  });

  it('guest cannot write a draft', () => {
    expect(writeIsolatedComposeDraft(null, draft, storage)).toBeNull();
    expect(storage.length).toBe(0);
  });

  it('purgeForeignComposeDrafts keeps only the given uid', () => {
    writeIsolatedComposeDraft('u_A', draft, storage);
    writeIsolatedComposeDraft('u_B', draft, storage);
    storage.setItem('cardien.theme.v2', 'dark');
    purgeForeignComposeDrafts('u_B', storage);
    expect(storage.getItem(composeDraftKeyForUid('u_A'))).toBeNull();
    expect(storage.getItem(composeDraftKeyForUid('u_B'))).not.toBeNull();
    expect(storage.getItem('cardien.theme.v2')).toBe('dark');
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

  it('ignores a late 401 from a previous account without swallowing the request error', async () => {
    const auth = useAuthStore();
    auth.applySessionUser(userA);
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
    const request = apiRequest('/api/messages/unread');
    auth.applySessionUser(userB);
    finish(jsonResponse(401, { success: false, error: { code: 'UNAUTHORIZED' } }));
    await expect(request).rejects.toMatchObject({ status: 401 });
    expect(auth.currentUid).toBe(userB.id);
    expect(auth.sessionExpired).toBe(false);
    expect(auth.authModalOpen).toBe(false);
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
    const snippet = readFileSync(
      resolve(process.cwd(), 'deploy/nginx-security-headers.conf'),
      'utf8',
    );

    /* 安全响应头已抽至 snippet（Nginx 子 location 出现 add_header 会丢弃 server 级头），
       断言每个静态与 HTML location 块均显式 include 该片段，防止安全头被静默丢弃。 */
    expect(snippet).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains" always');
    expect(snippet).toContain('X-Content-Type-Options "nosniff" always');
    expect(snippet).toContain('X-Frame-Options "DENY" always');
    expect(snippet).toContain('Referrer-Policy "strict-origin-when-cross-origin" always');
    expect(snippet).toContain('Permissions-Policy "camera=(), microphone=(), geolocation=()" always');

    const extractBlock = (pattern: RegExp): string => {
      const m = conf.match(pattern);
      expect(m, `missing nginx location matching ${pattern}`).toBeTruthy();
      return m![0];
    };
    const assetsBlock = extractBlock(/location\s+\/assets\/\s*\{[\s\S]*?\n\s*\}/);
    const indexBlock = extractBlock(/location\s+=\s+\/index\.html\s*\{[\s\S]*?\n\s*\}/);
    const rootStaticBlock = extractBlock(
      /location\s+~\s+\^\/\(logo\\\.svg\|theme-init\\\.js\)\$\s*\{[\s\S]*?\n\s*\}/,
    );
    const posterBlock = extractBlock(/location\s+=\s+\/poster-default\.png\s*\{[\s\S]*?\n\s*\}/);
    expect(posterBlock).toContain('types { image/jpeg png; }');
    expect(readFileSync(resolve(process.cwd(), 'web/public/poster-default.png')).subarray(0, 3).toString('hex')).toBe('ffd8ff');
    const spaBlock = extractBlock(/location\s+\/\s*\{[^}]*try_files[^}]*\}/);
    const apiBlock = extractBlock(/location\s+\/api\/\s*\{[\s\S]*?\n\s*\}/);

    const INCLUDE_SNIPPET = 'include /etc/nginx/snippets/cardien-security-headers.conf;';
    for (const blk of [assetsBlock, indexBlock, rootStaticBlock, posterBlock, spaBlock]) {
      expect(blk).toContain(INCLUDE_SNIPPET);
    }

    /* /api/ 不得 include 安全头片段或重复 add_header：后端 Hono 已下发更严格的 API 头 */
    expect(apiBlock).not.toContain('cardien-security-headers.conf');
    expect(apiBlock).not.toContain('add_header');

    /* CSP：禁止内联/eval 脚本、禁止对象与内嵌框架，且不得残留占位 CDN 域名 */
    const cspMatch = snippet.match(/Content-Security-Policy\s+"([^"]+)"\s+always/);
    expect(cspMatch).toBeTruthy();
    const csp = cspMatch![1];
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('yourdomain');

    /* 静态资源长期不可变缓存；错误回退的静态壳不缓存、不索引 */
    expect(assetsBlock).toContain('immutable');
    expect(indexBlock).toContain('no-store');
    expect(indexBlock).toContain('X-Robots-Tag "noindex"');

    /* SPA 回退与 API 反代 */
    expect(spaBlock).toContain('try_files $uri @cardien_page');
    const pageBlock = extractBlock(/location\s+@cardien_page\s*\{[^}]*\}/);
    expect(pageBlock).toContain(INCLUDE_SNIPPET);
    expect(pageBlock).toContain('proxy_pass http://cardien_api');
    expect(pageBlock).toContain('proxy_set_header Cookie ""');
    expect(
      /proxy_pass\s+http:\/\/127\.0\.0\.1:8788/.test(apiBlock) ||
        (/proxy_pass\s+http:\/\/cardien_api/.test(apiBlock) &&
          /upstream\s+cardien_api\s*\{[^}]*server\s+127\.0\.0\.1:8788/.test(conf))
    ).toBe(true);

    /* 关键安全项：强制覆写 EO-Connecting-IP、X-Forwarded-For、X-Real-IP，收紧请求体上限 */
    expect(apiBlock).toContain('proxy_set_header EO-Connecting-IP $remote_addr');
    expect(apiBlock).toContain('proxy_set_header X-Forwarded-For $remote_addr');
    expect(apiBlock).toContain('proxy_set_header X-Real-IP $remote_addr');
    expect(conf).toContain('client_max_body_size 512k');

    /* TLS 基线与 OCSP resolver */
    expect(conf).toMatch(/ssl_protocols\s+TLSv1\.2 TLSv1\.3/);
    expect(conf).toContain('ssl_trusted_certificate');
    expect(conf).toContain('resolver');
    /* HTTP 跳转必须用 $server_name 而非 $host，防止伪造 Host 头触发开放重定向 */
    expect(conf).toContain('return 301 https://$server_name$request_uri');
    expect(conf).not.toContain('return 301 https://$host$request_uri');
  });
});

describe('system notification defaults & service worker assets', () => {
  beforeEach(() => {
    storage.clear();
    setActivePinia(createPinia());
  });

  it('defaults systemNotificationEnabled to true and persists toggle', async () => {
    const { usePrefsStore } = await import('@web/stores/prefs');
    const prefs = usePrefsStore();
    expect(prefs.systemNotificationEnabled).toBe(true);

    prefs.setSystemNotificationEnabled(false);
    expect(prefs.systemNotificationEnabled).toBe(false);
    expect(storage.getItem('cardien.sysnotif.v1')).toBe('off');

    prefs.setSystemNotificationEnabled(true);
    expect(prefs.systemNotificationEnabled).toBe(true);
    expect(storage.getItem('cardien.sysnotif.v1')).toBe('on');
  });

  it('ships sw.js and manifest.webmanifest for mobile notification bar & desktop click handling', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const swPath = resolve(process.cwd(), 'web/public/sw.js');
    const manifestPath = resolve(process.cwd(), 'web/public/manifest.webmanifest');
    expect(existsSync(swPath)).toBe(true);
    expect(existsSync(manifestPath)).toBe(true);
    const sw = readFileSync(swPath, 'utf8');
    expect(sw).toContain('notificationclick');
    expect(sw).toContain('cardien:notification-click');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { display?: string; start_url?: string };
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
  });

  it('dispatches desktop Notification fallback when permission is granted and SW is absent', async () => {
    const instances: Array<{ title: string; options?: NotificationOptions; onclick?: (() => void) | null; close: () => void }> = [];
    class FakeNotification {
      static permission: NotificationPermission = 'granted';
      static requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
      title: string;
      options?: NotificationOptions;
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.options = options;
        instances.push(this);
      }
    }
    vi.stubGlobal('window', { localStorage: storage, Notification: FakeNotification, focus: vi.fn() });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });

    const { showSystemNotification } = await import('@web/utils/system-notification');
    const ok = await showSystemNotification({
      id: 'n-1',
      title: '小明 发来私信',
      body: '你好',
      url: '/messages?peer=u2',
    });
    expect(ok).toBe(true);
    expect(instances).toHaveLength(1);
    expect(instances[0]!.title).toBe('小明 发来私信');
    expect(instances[0]!.options?.body).toBe('你好');
  });
});

it('does not reuse the initial network request for a forced bootstrap', async () => {
  const site = useSiteStore();
  let finish!: (response: Response) => void;
  const late = new Promise<Response>(resolve => { finish = resolve; });
  const fetch = vi.fn().mockReturnValueOnce(late)
    .mockResolvedValueOnce(jsonResponse(200, { user: userB }));
  vi.stubGlobal('fetch', fetch);
  const initial = site.loadBootstrap();
  const replacement = site.loadBootstrap({ force: true });
  finish(jsonResponse(200, { user: userA }));
  await Promise.all([initial, replacement]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(useAuthStore().currentUid).toBe(userB.id);
});

it('refreshes cached blog indexes immediately after post and moderation changes', async () => {
  let revision = 0;
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { success: true, data: revision })));
  const read = () => Promise.all(['tags', 'archives', 'series', 'block/list'].map(path =>
    apiRequest('/api/' + path, { query: { page: 'index-cache' }, cacheTtlMs: 60_000 })
  ));
  expect(await read()).toEqual([0, 0, 0, 0]);
  for (const path of ['/api/post', '/api/admin/post-status', '/api/report']) {
    revision++;
    await apiRequest(path, { method: 'POST', body: {} });
    expect(await read()).toEqual(Array(4).fill(revision));
  }
});

it('a forced refresh supersedes a pending GET even when the older response arrives last', async () => {
  let resolveOld!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { resolveOld = resolve; });
  const fetch = vi.fn().mockReturnValueOnce(old).mockResolvedValue(jsonResponse(200, { success: true, data: 'new' }));
  vi.stubGlobal('fetch', fetch);
  const read = (fresh = false) => apiRequest('/api/post', { query: { id: 'race' }, cacheTtlMs: 60_000, fresh });
  const first = read();
  const joined = read();
  expect(await read(true)).toBe('new');
  resolveOld(jsonResponse(200, { success: true, data: 'old' }));
  expect(await Promise.all([first, joined])).toEqual(['old', 'old']);
  expect(await read()).toBe('new');
  expect(fetch).toHaveBeenCalledTimes(2);
});
