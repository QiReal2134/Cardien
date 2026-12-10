import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { blocks, posts, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ADMIN_PERMISSIONS } from '@shared/permissions';
import { isSafeHttpOrRelativeUrl } from '@shared/schemas/admin';
import { createFeedbackSchema } from '@shared/schemas/feedback';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

function extractSessionCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') || '';
  const m = /cardien_session=([^;]+)/.exec(sc);
  if (!m) throw new Error(`Missing cardien_session cookie in Set-Cookie: ${sc}`);
  return `cardien_session=${m[1]}`;
}

async function createTestHarness(envOverrides: Record<string, string | number | boolean> = {}) {
  const dbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const kv = new MemoryKvStore({ now: () => clockMs });
  const storage = new MemoryStorageService({ publicCdnOrigin: 'https://img.school.test' });
  const smsCodes = new Map<string, string>();

  const app = createApp({
    db: dbHandle.db,
    kv,
    storage,
    smsSender: {
      send: async ({ phone, code }) => {
        smsCodes.set(phone, code);
        return {};
      },
    },
    now: () => clockMs,
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IMG_CDN_ORIGIN: 'https://img.school.test',
      IP_RATE_LIMIT: 500,
      ...envOverrides,
    },
  });

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      rawBody?: BodyInit | null;
      cookie?: string;
      ip?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined || opts.rawBody !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = {
      'EO-Connecting-IP': opts.ip ?? '203.0.113.10',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Origin'] = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      if (opts.rawBody === undefined) {
        headers['Content-Type'] = 'application/json';
      }
    }
    if (opts.cookie) headers['Cookie'] = opts.cookie;
    Object.assign(headers, opts.headers ?? {});

    const body: BodyInit | undefined =
      opts.rawBody !== undefined
        ? (opts.rawBody ?? undefined)
        : opts.body !== undefined
          ? JSON.stringify(opts.body)
          : undefined;

    const init: RequestInit & { duplex?: 'half' } = { method, headers, body };
    if (body instanceof ReadableStream) {
      init.duplex = 'half';
    }
    return app.request(`${ORIGIN}${path}`, init);
  }

  async function json<T = Record<string, unknown>>(
    path: string,
    opts?: Parameters<typeof req>[1],
  ): Promise<{ status: number; res: Response; body: Envelope<T> }> {
    const res = await req(path, opts);
    const body = (await res.json()) as Envelope<T>;
    return { status: res.status, res, body };
  }

  async function initSite(loginWall: 'none' | 'soft' | 'hard' = 'none') {
    const init = await json('/api/setup/initialize', {
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        adminUsername: 'owner',
        adminPassword: 'OwnerPassword123!',
        siteName: 'Test Wall',
        loginWall,
      },
    });
    expect(init.status).toBe(200);

    const login = await json('/api/auth/login', {
      body: { account: 'owner', password: 'OwnerPassword123!' },
    });
    expect(login.status).toBe(200);
    return extractSessionCookie(login.res);
  }

  async function registerUser(username: string, phone: string, password = 'UserPassword123!') {
    const sms = await json('/api/auth/sms/send', { body: { phone } });
    expect(sms.status).toBe(200);
    const code = smsCodes.get(phone);
    expect(code).toBeTruthy();

    const reg = await json<{ user: { id: string } }>('/api/auth/register', {
      body: {
        username,
        nickname: username,
        phone,
        smsCode: code,
        password,
      },
    });
    expect(reg.status).toBe(200);
    return {
      id: reg.body.data!.user.id,
      cookie: extractSessionCookie(reg.res),
    };
  }

  return {
    db: dbHandle.db,
    app,
    req,
    json,
    initSite,
    registerUser,
    nowMs: () => clockMs,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
    close: () => dbHandle.close(),
  };
}

describe('Review remediation: sec-auth findings (#14)', () => {
  it('P2 #14-1: clears stale bannedUntil on permanent ban via PATCH /api/admin/users and POST /api/admin/post-status', async () => {
    const h = await createTestHarness();
    try {
      const ownerCookie = await h.initSite('none');
      const target = await h.registerUser('victim1', '13800001001');

      // 1) Give user a 60s timed ban, then let it expire WITHOUT user logging in
      const timed = await h.json<{ isBanned: boolean; bannedUntil: string | null }>('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: target.id, isBanned: true, banDurationSeconds: 60 },
      });
      expect(timed.status).toBe(200);
      expect(timed.body.data?.bannedUntil).toBeTruthy();

      h.advanceMs(120_000);

      // 2) Permanent ban via PATCH /api/admin/users ({ id, isBanned: true } without duration/until)
      const perm = await h.json<{ isBanned: boolean; bannedUntil: string | null }>('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: target.id, isBanned: true },
      });
      expect(perm.status).toBe(200);
      expect(perm.body.data?.isBanned).toBe(true);
      expect(perm.body.data?.bannedUntil).toBeNull();

      // Verify DB cleared bannedUntil and login is blocked (not auto-unbanned)
      const [rowAfterPerm] = await h.db.select().from(users).where(eq(users.id, target.id)).limit(1);
      expect(rowAfterPerm?.isBanned).toBe(true);
      expect(rowAfterPerm?.bannedUntil).toBeNull();

      const loginBlocked = await h.json('/api/auth/login', {
        body: { account: 'victim1', password: 'UserPassword123!' },
      });
      expect(loginBlocked.status).toBe(403);
      expect(loginBlocked.body.error?.code).toBe('USER_BANNED');

      // 3) Unban, give active timed ban, edit unrelated field -> active bannedUntil must be preserved
      await h.json('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: target.id, isBanned: false },
      });
      const activeTimed = await h.json<{ bannedUntil: string | null }>('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: target.id, isBanned: true, banDurationSeconds: 3600 },
      });
      expect(activeTimed.status).toBe(200);
      const expectedUntil = activeTimed.body.data?.bannedUntil;
      expect(expectedUntil).toBeTruthy();

      const renameWhileBanned = await h.json<{ isBanned: boolean; bannedUntil: string | null }>('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: target.id, name: '新昵称1' },
      });
      expect(renameWhileBanned.status).toBe(200);
      expect(renameWhileBanned.body.data?.isBanned).toBe(true);
      expect(renameWhileBanned.body.data?.bannedUntil).toBe(expectedUntil);

      // 4) Expire the timed ban again (user still hasn't logged in), then banAuthor via post-status delete
      h.advanceMs(4000_000);

      const now = new Date(h.nowMs());
      await h.db.insert(blocks).values({
        id: 'b_test_sec',
        slug: 'test-sec',
        name: '测试板块',
        description: '',
        isAnonymous: false,
        isPrivate: false,
        sortOrder: 1,
        createdAt: now,
      });
      await h.db.insert(posts).values({
        id: '100001',
        blockId: 'b_test_sec',
        authorId: target.id,
        title: '测试帖子',
        content: '测试内容',
        status: 'published',
        visibility: 'public',
        createdAt: now,
        updatedAt: now,
      });

      const modDel = await h.json<{ bannedAuthor: boolean }>('/api/admin/post-status', {
        cookie: ownerCookie,
        body: { id: '100001', action: 'delete', banAuthor: true },
      });
      expect(modDel.status).toBe(200);
      expect(modDel.body.data?.bannedAuthor).toBe(true);

      const [rowAfterPostBan] = await h.db.select().from(users).where(eq(users.id, target.id)).limit(1);
      expect(rowAfterPostBan?.isBanned).toBe(true);
      expect(rowAfterPostBan?.bannedUntil).toBeNull();

      const loginStillBlocked = await h.json('/api/auth/login', {
        body: { account: 'victim1', password: 'UserPassword123!' },
      });
      expect(loginStillBlocked.status).toBe(403);
      expect(loginStillBlocked.body.error?.code).toBe('USER_BANNED');
    } finally {
      await h.close();
    }
  });

  it('P2 #14-2: does not buffer request body before rate-limit, CSRF, or login-wall reject', async () => {
    const h = await createTestHarness({ IP_RATE_LIMIT: 2 });
    try {
      await h.initSite('hard');

      const makeTrackedStream = () => {
        let pulled = false;
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled = true;
              controller.enqueue(new Uint8Array(1024));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        return { stream, wasPulled: () => pulled };
      };

      // 1) Cross-site CSRF rejection on /api/toys/transfer/file must NOT read the body stream
      const sCsrf = makeTrackedStream();
      const resCsrf = await h.req('/api/toys/transfer/file', {
        method: 'POST',
        ip: '203.0.113.51',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.example',
          'Content-Type': 'multipart/form-data; boundary=----x',
        },
        rawBody: sCsrf.stream,
      });
      expect(resCsrf.status).toBe(403);
      expect(resCsrf.headers.get('x-frame-options')).toBe('DENY');
      expect(sCsrf.wasPulled()).toBe(false);

      // 2) Hard login-wall rejection on /api/toys/transfer/file must NOT read the body stream
      const sWall = makeTrackedStream();
      const resWall = await h.req('/api/toys/transfer/file', {
        method: 'POST',
        ip: '203.0.113.52',
        headers: {
          'Content-Type': 'multipart/form-data; boundary=----x',
        },
        rawBody: sWall.stream,
      });
      expect(resWall.status).toBe(401);
      expect(resWall.headers.get('x-frame-options')).toBe('DENY');
      expect(sWall.wasPulled()).toBe(false);

      // 3) Rate-limited IP must NOT read the body stream
      await h.req('/api/health', { ip: '203.0.113.53' });
      await h.req('/api/health', { ip: '203.0.113.53' });
      const sRl = makeTrackedStream();
      const resRl = await h.req('/api/toys/transfer/file', {
        method: 'POST',
        ip: '203.0.113.53',
        headers: {
          'Content-Type': 'multipart/form-data; boundary=----x',
        },
        rawBody: sRl.stream,
      });
      expect(resRl.status).toBe(429);
      expect(resRl.headers.get('x-frame-options')).toBe('DENY');
      expect(sRl.wasPulled()).toBe(false);

      // 4) Body limit still rejects oversized JSON on allowed auth endpoint with security headers
      const big = await h.req('/api/auth/login', {
        method: 'POST',
        ip: '203.0.113.54',
        headers: { 'Content-Type': 'application/json' },
        rawBody: JSON.stringify({ account: 'owner', password: 'a'.repeat(300 * 1024) }),
      });
      expect(big.status).toBe(413);
      expect(big.headers.get('x-frame-options')).toBe('DENY');
    } finally {
      await h.close();
    }
  });

  it('P3 #14-3: isSafeHttpOrRelativeUrl rejects ASCII control chars and browser protocol-relative bypasses', () => {
    expect(isSafeHttpOrRelativeUrl('/\t/evil.example')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('/\n/evil.example')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('/\r/evil.example')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('/path\x00/foo')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('//evil.example')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('/\\evil.example')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('https://evil.example/\tfoo')).toBe(false);

    expect(isSafeHttpOrRelativeUrl('/poster-default.png')).toBe(true);
    expect(isSafeHttpOrRelativeUrl('/post/123?tab=comments#top')).toBe(true);
    expect(isSafeHttpOrRelativeUrl('https://img.school.test/a.png')).toBe(true);
    expect(isSafeHttpOrRelativeUrl('', true)).toBe(true);
    expect(isSafeHttpOrRelativeUrl('', false)).toBe(false);

    const fb = createFeedbackSchema.safeParse({
      category: 'bug',
      title: '测试反馈',
      content: '测试反馈内容详情',
      pageUrl: '/\t/evil.example',
    });
    expect(fb.success).toBe(false);
  });

  it('P3 #14-4: excludes site_config and system audit logs from /api/admin/overview for non-owner admins', async () => {
    const h = await createTestHarness();
    try {
      const ownerCookie = await h.initSite('none');

      // Owner triggers site_config and system audit logs
      const cfg = await h.json('/api/admin/config', {
        method: 'PUT',
        cookie: ownerCookie,
        body: { moderationMode: 'lockdown' },
      });
      expect(cfg.status).toBe(200);

      const bkp = await h.req('/api/admin/backup', {
        method: 'GET',
        cookie: ownerCookie,
      });
      expect(bkp.status).toBe(200);

      // Register a regular admin (has ACCESS_ADMIN + MANAGE_USER, so canViewIpLogs=true, but NOT super_admin/manageConfig)
      const adminUser = await h.registerUser('modadmin', '13800001002');
      await h.db
        .update(users)
        .set({ role: 'admin', permissions: ADMIN_PERMISSIONS })
        .where(eq(users.id, adminUser.id));

      const adminOverview = await h.json<{ logs: Array<{ targetType: string; action: string }> }>(
        '/api/admin/overview',
        { cookie: adminUser.cookie },
      );
      expect(adminOverview.status).toBe(200);
      const adminTypes = new Set((adminOverview.body.data?.logs ?? []).map((l) => l.targetType));
      expect(adminTypes.has('site_config')).toBe(false);
      expect(adminTypes.has('system')).toBe(false);

      // Owner still sees both site_config and system audit logs
      const ownerOverview = await h.json<{ logs: Array<{ targetType: string; action: string }> }>(
        '/api/admin/overview',
        { cookie: ownerCookie },
      );
      expect(ownerOverview.status).toBe(200);
      const ownerTypes = new Set((ownerOverview.body.data?.logs ?? []).map((l) => l.targetType));
      expect(ownerTypes.has('site_config')).toBe(true);
      expect(ownerTypes.has('system')).toBe(true);
    } finally {
      await h.close();
    }
  });
});
