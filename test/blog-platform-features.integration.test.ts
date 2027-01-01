import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryMailSender } from '@server/services/mailer';
import { LocalDiskStorageService } from '@server/services/storage-local';
import { MemoryStorageService } from '@server/services/storage-r2';

const ORIGIN = 'https://blog-features.example.test';
const SETUP_TOKEN = 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829';

describe('Blog platform & ecosystem features integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('supports tags, series, archives, slug, drafts, scheduled publish, revisions rollback, RSS/Atom, SSR, custom pages, widgets & webhooks', async () => {
    const db: PgliteDbHandle = await createPgliteDb({ applySchema: true });
    const kv = new MemoryKvStore();
    const mailSender = new MemoryMailSender();
    const storage = new MemoryStorageService();
    const template = '<!doctype html><html><head><!--seo-head--><!--/seo-head--></head><body><main><!--seo-body--><!--/seo-body--></main></body></html>';
    const webhookHits: Array<{ url: string; body: string }> = [];
    let currentNow = Date.UTC(2026, 5, 1, 10, 0, 0);

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://hooks.example.test/')) {
        webhookHits.push({ url, body: String(init?.body || '') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === 'https://docs.example.test/guide') {
        return new Response('<html><head><title>Guide Title</title><meta name="description" content="Guide summary"></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const app = createApp({
      db: db.db,
      kv,
      storage,
      mailSender,
      fetchFn,
      pageTemplate: template,
      now: () => currentNow,
      env: {
        NODE_ENV: 'production',
        SITE_ORIGIN: ORIGIN,
        SETUP_TOKEN,
        IP_RATE_LIMIT: 500,
      },
    });
    cleanups.push(() => db.close());

    async function req(path: string, body?: unknown, cookie = '', method = body === undefined ? 'GET' : 'POST') {
      const res = await app.request(ORIGIN + path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          'Sec-Fetch-Site': 'same-origin',
          'EO-Connecting-IP': '203.0.113.88',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(path === '/api/setup/initialize' ? { 'x-setup-token': SETUP_TOKEN } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* html/xml */
      }
      return {
        status: res.status,
        text,
        data: json?.data ?? json,
        cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '',
      };
    }

    // 1. Setup & admin login
    expect(
      (await req('/api/setup/initialize', {
        siteMode: 'forum',
        siteName: 'Cardien Blog Lab',
        adminUsername: 'owner',
        adminPassword: 'OwnerPass123!',
      })).status,
    ).toBe(200);
    const admin = await req('/api/auth/login', { account: 'owner', password: 'OwnerPass123!' });
    expect(admin.status).toBe(200);
    expect((await req('/api/admin/config', { moderationMode: 'normal', themePreset: 'editorial', customCss: ':root{--x:1}' }, admin.cookie, 'PUT')).status).toBe(200);
    expect((await req('/api/admin/blocks', { slug: 'tech', name: '技术' }, admin.cookie)).status).toBe(200);

    // 2. Register webhook & widget extension + custom page
    const wh = await req('/api/admin/extensions', {
      name: 'Publish Hook',
      kind: 'webhook',
      enabled: true,
      config: { url: 'https://hooks.example.test/events', secret: 'sec123', events: ['post.published'] },
    }, admin.cookie);
    expect(wh.status).toBe(200);

    const wd = await req('/api/admin/extensions', {
      name: '公告挂件',
      kind: 'widget',
      enabled: true,
      config: { slot: 'sidebar', title: '本周公告', content: '欢迎投稿' },
    }, admin.cookie);
    expect(wd.status).toBe(200);
    const widgetsRes = await req('/api/extensions/widgets');
    expect(widgetsRes.status).toBe(200);
    expect(widgetsRes.data.widgets).toHaveLength(1);
    expect(widgetsRes.data.widgets[0].title).toBe('本周公告');

    const cp = await req('/api/admin/pages', {
      slug: 'about',
      title: '关于站点',
      summary: '站点介绍',
      content: '这是 **关于** 页面。',
      isPublished: true,
      showInNav: true,
      sortOrder: 10,
    }, admin.cookie);
    expect(cp.status).toBe(200);
    expect((await req('/api/pages/about')).data.page.title).toBe('关于站点');
    expect((await req('/page/about')).text).toContain('<strong>关于</strong>');

    // 3. Draft -> Scheduled -> Auto-publish + Slug + Tags + Series + Revisions + Rollback
    const draftRes = await req('/api/post', {
      block: 'tech',
      title: 'Rust 异步引擎实践',
      slug: 'rust-async-engine',
      seriesName: '系统编程',
      tags: ['Rust', '架构设计'],
      status: 'draft',
      content: '第一版草稿内容',
      customSeo: { metaTitle: 'Custom Rust Title', keywords: 'rust,async' },
    }, admin.cookie);
    expect(draftRes.status).toBe(200);
    expect(draftRes.data.status).toBe('draft');
    const postId = draftRes.data.post.id as string;

    // Draft hidden from public list & RSS
    expect((await req('/rss.xml')).text).not.toContain('Rust 异步引擎实践');
    expect((await req('/api/post?drafts=1', undefined, admin.cookie)).data.items).toHaveLength(1);

    // Schedule for +1 hour
    const schedTime = new Date(currentNow + 3600_000).toISOString();
    expect((await req('/api/post', {
      id: postId,
      title: 'Rust 异步引擎深入',
      content: '## 调度器\n\n详细实现与压测指标。\n\n```ts\nconst x = 1;\n```',
      status: 'scheduled',
      scheduledAt: schedTime,
    }, admin.cookie, 'PATCH')).status).toBe(200);

    // Still scheduled -> not public yet
    expect((await req('/api/post?slug=rust-async-engine')).status).toBe(404);

    // Advance clock -> scheduled post publishes automatically on GET
    currentNow += 3700_000;
    const pubDetail = await req('/api/post?slug=rust-async-engine', undefined, admin.cookie);
    expect(pubDetail.status).toBe(200);
    expect(pubDetail.data.post.status).toBe('published');
    expect(pubDetail.data.post.seriesName).toBe('系统编程');
    expect(pubDetail.data.post.tags.map((t: any) => t.name)).toEqual(expect.arrayContaining(['Rust', '架构设计']));
    expect(webhookHits.some((w) => w.body.includes('post.published'))).toBe(true);

    // Revisions & rollback
    const revList = await req(`/api/post/revisions?postId=${postId}`, undefined, admin.cookie);
    expect(revList.status).toBe(200);
    expect(revList.data.revisions.length).toBeGreaterThanOrEqual(2);
    const v1 = revList.data.revisions.find((r: any) => r.version === 1);
    expect(v1).toBeTruthy();
    expect((await req('/api/post/revisions/rollback', { postId, revisionId: v1.id }, admin.cookie)).status).toBe(200);
    expect((await req('/api/post?slug=rust-async-engine')).data.post.title).toBe('Rust 异步引擎实践');

    // Tags, Archives, Series & Search
    expect((await req('/api/tags')).data.tags.map((t: any) => t.slug)).toContain('rust');
    expect((await req('/api/archives')).data.totalPosts).toBe(1);
    expect((await req('/api/series')).data.series[0].name).toBe('系统编程');
    expect((await req('/api/search?q=' + encodeURIComponent('系统编程'))).data.items).toHaveLength(1);
    expect((await req('/api/search?q=' + encodeURIComponent('Rust') + '&tag=rust')).data.items).toHaveLength(1);

    // RSS, Atom, Sitemap & Full SSR HTML
    const rss = await req('/rss.xml');
    expect(rss.status).toBe(200);
    expect(rss.text).toContain('<title>Rust 异步引擎实践</title>');
    expect(rss.text).toContain('/post/rust-async-engine');
    const atom = await req('/atom.xml');
    expect(atom.status).toBe(200);
    expect(atom.text).toContain('/post/rust-async-engine');
    const ssr = await req('/post/rust-async-engine');
    expect(ssr.status).toBe(200);
    expect(ssr.text).toContain('Custom Rust Title');
    expect(ssr.text).toContain('<div class="ssr-prose">');

    // Link preview & SSRF block
    const lpOk = await req('/api/link-preview?url=' + encodeURIComponent('https://docs.example.test/guide'));
    expect(lpOk.status).toBe(200);
    expect(lpOk.data.title).toBe('Guide Title');
    const lpSsrf = await req('/api/link-preview?url=' + encodeURIComponent('http://127.0.0.1:8080/secret'));
    expect(lpSsrf.status).toBe(400);
  });

  it('supports LocalDiskStorageService audio/pdf uploads, email verification registration/reset/newsletter, and OAuth2 login', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cardien-local-store-'));
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }));

    const db: PgliteDbHandle = await createPgliteDb({ applySchema: true });
    cleanups.push(() => db.close());
    const kv = new MemoryKvStore();
    const mailSender = new MemoryMailSender();
    const localStorage = new LocalDiskStorageService({ rootDir: tmp, secret: 'local-test-secret-0123456789' });

    const fetchFn: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'gh_tok_123' }), { status: 200 });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: 998877, login: 'octocat', name: 'Octo Cat', email: 'octo@example.test' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const app = createApp({
      db: db.db,
      kv,
      storage: localStorage,
      mailSender,
      fetchFn,
      env: {
        NODE_ENV: 'production',
        SITE_ORIGIN: ORIGIN,
        SETUP_TOKEN,
        IP_RATE_LIMIT: 500,
        OAUTH_GITHUB_CLIENT_ID: 'gh_client',
        OAUTH_GITHUB_CLIENT_SECRET: 'gh_secret',
      },
    });

    const jsonReq = async (path: string, body?: unknown, cookie = '', method = body === undefined ? 'GET' : 'POST') => {
      const res = await app.request(ORIGIN + path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          'Sec-Fetch-Site': 'same-origin',
          'EO-Connecting-IP': '203.0.113.99',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(path === '/api/setup/initialize' ? { 'x-setup-token': SETUP_TOKEN } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return {
        status: res.status,
        data: (await res.json()) as any,
        headers: res.headers,
        cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '',
      };
    };

    // Init site in email registration mode
    expect((await jsonReq('/api/setup/initialize', {
      siteMode: 'forum',
      adminUsername: 'adminuser',
      adminPassword: 'AdminPassword123!',
    })).status).toBe(200);
    const admin = await jsonReq('/api/auth/login', { account: 'adminuser', password: 'AdminPassword123!' });
    expect((await jsonReq('/api/admin/config', { registrationMode: 'email' }, admin.cookie, 'PUT')).status).toBe(200);

    // Email verification + register + reset + newsletter
    const sendMailRes = await jsonReq('/api/auth/email/send', { email: 'alice@example.test', purpose: 'register' });
    expect(sendMailRes.status).toBe(200);
    expect(mailSender.sent.length).toBeGreaterThanOrEqual(1);
    const codeMatch = /\d{6}/.exec(mailSender.sent.at(-1)!.text);
    expect(codeMatch).not.toBeNull();
    const reg = await jsonReq('/api/auth/register', {
      nickname: 'AliceMail',
      email: 'alice@example.test',
      emailCode: codeMatch![0],
      password: 'Password123!',
    });
    expect(reg.status).toBe(200);
    const aliceCookie = reg.cookie;

    // Upload a valid PDF attachment through LocalDiskStorageService signed PUT + complete
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
    const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');
    const presign = await jsonReq('/api/upload/presign', {
      sha256: pdfSha,
      sizeBytes: pdfBytes.byteLength,
      mimeType: 'application/pdf',
      visibility: 'public',
      purpose: 'attachment',
      filename: 'handbook.pdf',
    }, aliceCookie);
    expect(presign.status).toBe(200);
    const putUrl = String(presign.data.data.uploadUrl);
    const putRes = await app.request(ORIGIN + putUrl, {
      method: 'PUT',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.99',
        'Content-Type': 'application/pdf',
      },
      body: pdfBytes,
    });
    expect(putRes.status).toBe(200);

    const complete = await jsonReq('/api/upload/complete', { mediaId: presign.data.data.mediaId }, aliceCookie);
    expect(complete.status).toBe(200);
    expect(complete.data.data.status).toBe('approved');
    expect(complete.data.data.mediaKind).toBe('file');
    const localPublic = await app.request(ORIGIN + complete.data.data.url, {
      headers: { 'EO-Connecting-IP': '203.0.113.99' },
    });
    expect(localPublic.status).toBe(200);
    expect(localPublic.headers.get('content-type')).toBe('application/pdf');

    // Newsletter subscribe (double opt-in confirm) & stats
    const sub = await jsonReq('/api/newsletter/subscribe', { email: 'reader@example.test' });
    expect(sub.status).toBe(200);
    const pendingStats = await jsonReq('/api/admin/newsletter/stats', undefined, admin.cookie);
    expect(pendingStats.data.data.pending).toBe(1);
    expect(pendingStats.data.data.active).toBe(0);
    const confirmMatch = /\/api\/newsletter\/confirm\?token=([a-f0-9]+)/.exec(mailSender.sent.at(-1)!.text);
    expect(confirmMatch).not.toBeNull();
    const confirmRes = await app.request(`${ORIGIN}${confirmMatch![0]}`, {
      headers: { 'EO-Connecting-IP': '203.0.113.99' },
    });
    expect(confirmRes.status).toBe(200);
    const stats = await jsonReq('/api/admin/newsletter/stats', undefined, admin.cookie);
    expect(stats.data.data.active).toBe(1);

    // OAuth providers & GitHub callback login (with browser-bound state cookie)
    const providers = await jsonReq('/api/auth/oauth/providers');
    expect(providers.data.data.providers).toEqual([{ id: 'github', label: 'GitHub' }]);
    const startRes = await app.request(`${ORIGIN}/api/auth/oauth/github/start?redirect=/me`, {
      headers: { 'EO-Connecting-IP': '203.0.113.99' },
    });
    expect(startRes.status).toBe(302);
    const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!;
    const stateCookie = /cardien_oauth_state=[^;]+/.exec(startRes.headers.get('set-cookie') || '')?.[0] ?? '';
    expect(stateCookie).toContain('cardien_oauth_state=');
    const cbRes = await app.request(`${ORIGIN}/api/auth/oauth/github/callback?code=gh_code&state=${encodeURIComponent(state)}`, {
      headers: { 'EO-Connecting-IP': '203.0.113.99', Cookie: stateCookie },
    });
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('set-cookie')).toContain('cardien_session=');
  });
});
