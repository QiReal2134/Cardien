import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { blocks, sessions, users } from '@server/db/schema';
import { hashSessionToken } from '@server/middleware/auth';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { formatBanDuration, formatBannedLabel, isEffectivelyBanned } from '@shared/ban';
import { ADMIN_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing session cookie');
  return `cardien_session=${match[1]}`;
}

describe('Ban Duration Formatting', () => {
  it('formats remaining ms into NdayNhNmNs', () => {
    expect(formatBanDuration(0)).toBe('0day0h0m0s');
    expect(formatBanDuration(1000)).toBe('0day0h0m1s');
    expect(formatBanDuration((1 * 86400 + 2 * 3600 + 3 * 60 + 4) * 1000)).toBe('1day2h3m4s');
    expect(formatBanDuration(30 * 86400 * 1000)).toBe('30day0h0m0s');
  });

  it('computes effective ban status and labels', () => {
    const now = 1_700_000_000_000;
    expect(isEffectivelyBanned(false, null, now)).toBe(false);
    expect(isEffectivelyBanned(true, null, now)).toBe(true);
    expect(formatBannedLabel(true, null, now)).toBe('Banned (永久)');

    const future = new Date(now + 90_061_000).toISOString(); // 1day1h1m1s
    expect(isEffectivelyBanned(true, future, now)).toBe(true);
    expect(formatBannedLabel(true, future, now)).toBe('Banned 1day1h1m1s');

    const past = new Date(now - 1000).toISOString();
    expect(isEffectivelyBanned(true, past, now)).toBe(false);
    expect(formatBannedLabel(true, past, now)).toBeNull();
  });
});

describe('Student Verification & Timed Ban Integration', () => {
  const handles: PgliteDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
  });

  async function createHarness() {
    const dbHandle = await createPgliteDb({ applySchema: true });
    handles.push(dbHandle);
    const storage = new MemoryStorageService();
    const kv = new MemoryKvStore();
    const app = createApp({
      db: dbHandle.db,
      kv,
      storage,
      env: {
        NODE_ENV: 'production',
        SITE_ORIGIN: ORIGIN,
        APP_PORT: 3000,
        SESSION_COOKIE_SECRET: 'test-secret-0123456789abcdef',
        SETUP_TOKEN,
        ALIYUN_MODERATION_ENABLED: false,
        IP_RATE_LIMIT: 500,
      },
    });

    async function jsonReq<T = Record<string, unknown>>(
      path: string,
      opts: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) {
      const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
      const headers: Record<string, string> = {
        'EO-Connecting-IP': '203.0.113.55',
      };
      if (method !== 'GET') {
        headers.Origin = ORIGIN;
        headers['Sec-Fetch-Site'] = 'same-origin';
      }
      if (opts.cookie) headers.Cookie = opts.cookie;
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      if (opts.headers) Object.assign(headers, opts.headers);
      const res = await app.request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = (await res.json()) as Envelope<T>;
      return { res, json };
    }

    // Initialize site with SuperAdmin (站长)
    const setupRes = await jsonReq('/api/setup/initialize', {
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        preset: 'legacy',
        adminUsername: 'owner_user',
        adminPassword: 'OwnerPassword123!',
        siteName: '测试校园墙',
        loginWall: 'none',
      },
    });
    expect(setupRes.res.status).toBe(200);

    const ownerLogin = await jsonReq('/api/auth/login', {
      body: { account: 'owner_user', password: 'OwnerPassword123!' },
    });
    expect(ownerLogin.res.status).toBe(200);
    const ownerCookie = extractSessionCookie(ownerLogin.res);

    // Seed a regular student user and an admin user with real password hashes & sessions
    const studentId = 'u_student_01';
    const adminId = 'u_admin_01';
    const studentHash = await hashPassword('StudentPassword123!');
    const adminHash = await hashPassword('AdminPassword123!');

    await dbHandle.db.insert(users).values([
      {
        id: studentId,
        username: 'student_01',
        name: '小明同学',
        passwordHash: studentHash,
        role: 'user',
        permissions: DEFAULT_USER_PERMISSIONS,
        level: 1,
        exp: 0,
      },
      {
        id: adminId,
        username: 'admin_01',
        name: '管理员一号',
        passwordHash: adminHash,
        role: 'admin',
        permissions: ADMIN_PERMISSIONS,
        level: 1,
        exp: 0,
      },
    ]);

    const studentToken = 'tok_student_01_secret';
    const adminToken = 'tok_admin_01_secret';
    await dbHandle.db.insert(sessions).values([
      {
        id: 's_student_01',
        tokenHash: hashSessionToken(studentToken),
        userId: studentId,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
      {
        id: 's_admin_01',
        tokenHash: hashSessionToken(adminToken),
        userId: adminId,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    ]);
    const studentCookie = `cardien_session=${studentToken}`;
    const adminCookie = `cardien_session=${adminToken}`;

    // Create a public block for posting
    await dbHandle.db.insert(blocks).values({
      id: 'blk-campus',
      slug: 'campus',
      name: '校园日常',
      description: 'Campus',
      isAnonymous: true,
      isPrivate: false,
      sortOrder: 0,
    });

    return { db: dbHandle.db, app, jsonReq, ownerCookie, adminCookie, studentCookie, studentId, adminId };
  }

  it('allows admin to manually verify a student and propagates authorIsVerified', async () => {
    const { jsonReq, adminCookie, studentCookie, studentId } = await createHarness();

    // Before verification: student creates a normal post
    const postRes1 = await jsonReq<{ id?: string; authorIsVerified?: boolean; post?: { id: string; authorIsVerified: boolean } }>('/api/post', {
      method: 'POST',
      cookie: studentCookie,
      body: {
        title: '未认证帖子',
        content: '测试未认证状态',
        blockId: 'blk-campus',
        isAnonymous: false,
      },
    });
    expect(postRes1.res.status).toBe(200);
    const p1 = postRes1.json.data?.post ?? postRes1.json.data;
    expect(p1?.authorIsVerified).toBe(false);

    // Admin verifies student
    const verifyRes = await jsonReq<{ user: { isVerified: boolean } }>('/api/admin/users', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: studentId, isVerified: true },
    });
    expect(verifyRes.res.status).toBe(200);
    expect(verifyRes.json.data?.user.isVerified).toBe(true);

    // Student profile & /api/auth/get-session reflect isVerified
    const meRes = await jsonReq<{ user: { isVerified: boolean } }>('/api/auth/get-session', {
      cookie: studentCookie,
    });
    expect(meRes.res.status).toBe(200);
    expect(meRes.json.data?.user.isVerified).toBe(true);

    const profileRes = await jsonReq<{ user: { isVerified: boolean } }>(`/api/user/profile?id=${studentId}`, {
      cookie: studentCookie,
    });
    expect(profileRes.res.status).toBe(200);
    expect(profileRes.json.data?.user.isVerified).toBe(true);

    // Verified student creates a normal post -> authorIsVerified: true
    const postRes2 = await jsonReq<{ id?: string; authorIsVerified?: boolean; post?: { id: string; authorIsVerified: boolean } }>('/api/post', {
      method: 'POST',
      cookie: studentCookie,
      body: {
        title: '已认证帖子',
        content: '测试已认证状态',
        blockId: 'blk-campus',
        isAnonymous: false,
      },
    });
    expect(postRes2.res.status).toBe(200);
    const p2 = postRes2.json.data?.post ?? postRes2.json.data;
    expect(p2?.authorIsVerified).toBe(true);

    // Anonymous post must NOT leak authorIsVerified
    const anonRes = await jsonReq<{ id?: string; authorIsVerified?: boolean; post?: { id: string; authorIsVerified: boolean } }>('/api/post', {
      method: 'POST',
      cookie: studentCookie,
      body: {
        title: '匿名帖子',
        content: '匿名不显示认证标识',
        blockId: 'blk-campus',
        isAnonymous: true,
      },
    });
    expect(anonRes.res.status).toBe(200);
    const p3 = anonRes.json.data?.post ?? anonRes.json.data;
    expect(p3?.authorIsVerified).toBe(false);
  });

  it('supports timed ban with NdayNhNmNs message and auto-unbans on expiry', async () => {
    const { db, jsonReq, adminCookie, studentId } = await createHarness();

    // Ban for 1 day 1 hour 1 minute 1 second (90061s)
    const banRes = await jsonReq<{ user: { isBanned: boolean; bannedUntil: string | null } }>(
      '/api/admin/users',
      {
        method: 'PATCH',
        cookie: adminCookie,
        body: {
          id: studentId,
          isBanned: true,
          banDurationSeconds: 90061,
        },
      },
    );
    expect(banRes.res.status).toBe(200);
    expect(banRes.json.data?.user.isBanned).toBe(true);
    expect(banRes.json.data?.user.bannedUntil).toBeTruthy();

    // Banned user cannot log in and receives NdayNhNmNs remaining duration
    const loginBlocked = await jsonReq('/api/auth/login', {
      method: 'POST',
      body: {
        account: 'student_01',
        password: 'StudentPassword123!',
      },
    });
    expect(loginBlocked.res.status).toBe(403);
    expect(loginBlocked.json.error?.code).toBe('USER_BANNED');
    expect(loginBlocked.json.error?.message).toMatch(/Banned 1day1h0m\d+s|Banned 1day1h1m[01]s/);

    // Simulate ban expiry by setting bannedUntil to the past
    await db
      .update(users)
      .set({ bannedUntil: new Date(Date.now() - 5000) })
      .where(eq(users.id, studentId));

    // Expired ban auto-clears and allows login
    const loginAllowed = await jsonReq<{ user: { isBanned: boolean } }>('/api/auth/login', {
      method: 'POST',
      body: {
        account: 'student_01',
        password: 'StudentPassword123!',
      },
    });
    expect(loginAllowed.res.status).toBe(200);
    expect(loginAllowed.json.data?.user.isBanned).toBe(false);

    // DB row should also have isBanned = false, bannedUntil = null
    const [row] = await db.select().from(users).where(eq(users.id, studentId)).limit(1);
    expect(row?.isBanned).toBe(false);
    expect(row?.bannedUntil).toBeNull();
  });

  it('rejects guest access on admin/write endpoints while enforcing role boundaries', async () => {
    const { jsonReq, adminCookie, studentCookie } = await createHarness();

    // Guest (no cookie) cannot access admin users or create posts
    const guestAdmin = await jsonReq('/api/admin/users');
    expect(guestAdmin.res.status).toBe(401);

    const guestPost = await jsonReq('/api/post', {
      method: 'POST',
      body: { title: 'Guest', content: 'Test', blockId: 'blk-campus' },
    });
    expect(guestPost.res.status).toBe(401);

    // Regular user cannot access admin users
    const userAdmin = await jsonReq('/api/admin/users', { cookie: studentCookie });
    expect(userAdmin.res.status).toBe(403);

    // Admin (not super_admin) cannot manage site config
    const adminConfig = await jsonReq('/api/admin/config', {
      method: 'POST',
      cookie: adminCookie,
      body: { siteName: 'Hack' },
    });
    expect(adminConfig.res.status).toBe(403);

    // Ensure DEFAULT_USER_PERMISSIONS does not include ADMIN_PERMISSIONS
    expect(DEFAULT_USER_PERMISSIONS).not.toBe(ADMIN_PERMISSIONS);
  });
});
