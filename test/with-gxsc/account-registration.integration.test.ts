import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createPinia, setActivePinia } from 'pinia';
import { DEFAULT_USER_PERMISSIONS } from '@shared/permissions';
import { registerSchema, setupInitializeSchema } from '@shared/schemas/auth';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { invalidateSiteConfigCache, SITE_CONFIG_KEY } from '@server/db/queries/config';
import { inviteCodes, phoneVerificationCodes, siteConfig, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';

const ORIGIN = 'https://forum.example.test';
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

async function createHarness(opts: { preset?: 'forum' | 'legacy'; omitPreset?: boolean } = {}) {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const smsCodes = new Map<string, string>();
  const kv = new MemoryKvStore({ now: () => clockMs });
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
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
      IP_RATE_LIMIT: 500,
    },
  });

  async function req(
    path: string,
    reqOpts: { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const method = reqOpts.method ?? (reqOpts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': reqOpts.ip ?? '203.0.113.10' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (reqOpts.cookie) headers.Cookie = reqOpts.cookie;
    Object.assign(headers, reqOpts.headers ?? {});
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: reqOpts.body !== undefined ? JSON.stringify(reqOpts.body) : undefined,
    });
  }

  async function json<T = Record<string, unknown>>(
    path: string,
    reqOpts?: Parameters<typeof req>[1],
  ): Promise<{ status: number; res: Response; body: Envelope<T> }> {
    const res = await req(path, reqOpts);
    return { status: res.status, res, body: (await res.json()) as Envelope<T> };
  }

  const setupBody: Record<string, unknown> = {
    adminUsername: 'admin2026',
    adminPassword: 'AdminPwd123!',
    loginWall: 'none',
  };
  if (!opts.omitPreset && opts.preset) {
    setupBody.preset = opts.preset;
  }

  const setup = await json('/api/setup/initialize', {
    headers: { 'x-setup-token': SETUP_TOKEN },
    body: setupBody,
  });
  expect(setup.status).toBe(200);

  const login = await json<{ user: { id: string } }>('/api/auth/login', {
    body: { account: 'admin2026', password: 'AdminPwd123!' },
  });
  expect(login.status).toBe(200);
  const adminCookie = extractSessionCookie(login.res);

  return {
    db: dbHandle.db,
    kv,
    close: () => dbHandle.close(),
    json,
    req,
    adminCookie,
    smsCodes,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
  };
}

describe('auth schemas for account/sms registration and setup preset', () => {
  it('accepts optional forum/legacy preset on setupInitializeSchema and rejects unknown presets', () => {
    expect(
      setupInitializeSchema.safeParse({
        adminUsername: 'owner',
        adminPassword: 'Password123!',
      }).success,
    ).toBe(true);
    expect(
      setupInitializeSchema.safeParse({
        adminUsername: 'owner',
        adminPassword: 'Password123!',
        preset: 'forum',
      }).success,
    ).toBe(true);
    expect(
      setupInitializeSchema.safeParse({
        adminUsername: 'owner',
        adminPassword: 'Password123!',
        preset: 'legacy',
      }).success,
    ).toBe(true);
    expect(
      setupInitializeSchema.safeParse({
        adminUsername: 'owner',
        adminPassword: 'Password123!',
        preset: 'unknown',
      }).success,
    ).toBe(false);
  });

  it('allows phoneless payloads in registerSchema while requiring paired phone and smsCode', () => {
    const bare = registerSchema.safeParse({
      nickname: '新用户',
      password: 'UserPass123!',
    });
    expect(bare.success).toBe(true);
    if (bare.success) {
      expect(bare.data.phone).toBeUndefined();
      expect(bare.data.smsCode).toBeUndefined();
    }

    const emptyStrings = registerSchema.safeParse({
      nickname: '新用户',
      password: 'UserPass123!',
      phone: '   ',
      smsCode: '',
    });
    expect(emptyStrings.success).toBe(true);
    if (emptyStrings.success) {
      expect(emptyStrings.data.phone).toBeUndefined();
      expect(emptyStrings.data.smsCode).toBeUndefined();
    }

    expect(
      registerSchema.safeParse({
        nickname: '未验证手机',
        password: 'UserPass123!',
        phone: '13800138000',
      }).success,
    ).toBe(false);

    expect(
      registerSchema.safeParse({
        nickname: '仅有验证码',
        password: 'UserPass123!',
        smsCode: '123456',
      }).success,
    ).toBe(false);

    expect(
      registerSchema.safeParse({
        nickname: '非法手机',
        password: 'UserPass123!',
        phone: '12345',
        smsCode: '123456',
      }).success,
    ).toBe(false);
  });
});

describe('account registration mode (default forum preset)', () => {
  let h: Awaited<ReturnType<typeof createHarness>> | null = null;

  afterEach(async () => {
    if (h) {
      await h.close();
      h = null;
    }
  });

  it('registers with nickname and password only, allows multiple phoneless accounts, and supports username login', async () => {
    h = await createHarness({ omitPreset: true });

    const first = await h.json<{ user: { id: string; username: string; name: string; permissions: string } }>(
      '/api/auth/register',
      {
        body: {
          nickname: '星河',
          password: 'UserPass123!',
        },
        ip: '203.0.113.21',
      },
    );
    expect(first.status).toBe(200);
    expect(first.body.data?.user.username).toBe('星河');
    expect(first.body.data?.user.permissions).toBe(DEFAULT_USER_PERMISSIONS.toString());
    const firstCookie = extractSessionCookie(first.res);

    const sessionRes = await h.json<{ user: { id: string; username: string } | null }>('/api/auth/get-session', {
      cookie: firstCookie,
    });
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.data?.user?.id).toBe(first.body.data?.user.id);

    const [firstRow] = await h.db
      .select({ phone: users.phone, permissions: users.permissions })
      .from(users)
      .where(eq(users.id, first.body.data!.user.id));
    expect(firstRow?.phone).toBeNull();
    expect(firstRow?.permissions).toBe(DEFAULT_USER_PERMISSIONS);

    // Second user with the same nickname also succeeds without phone and gets disambiguated handle
    const second = await h.json<{ user: { id: string; username: string } }>('/api/auth/register', {
      body: {
        nickname: '星河',
        password: 'UserPass123!',
      },
      ip: '203.0.113.22',
    });
    expect(second.status).toBe(200);
    expect(second.body.data?.user.username).toBe('星河_1');

    const [secondRow] = await h.db
      .select({ phone: users.phone })
      .from(users)
      .where(eq(users.id, second.body.data!.user.id));
    expect(secondRow?.phone).toBeNull();

    // Username login (both plain and @-prefixed) works for account-mode users
    const loginPlain = await h.json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: '星河_1', password: 'UserPass123!' },
      ip: '203.0.113.23',
    });
    expect(loginPlain.status).toBe(200);
    expect(loginPlain.body.data?.user.id).toBe(second.body.data?.user.id);

    const loginAt = await h.json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: '@星河_1', password: 'UserPass123!' },
      ip: '203.0.113.23',
    });
    expect(loginAt.status).toBe(200);
    expect(loginAt.body.data?.user.id).toBe(second.body.data?.user.id);
  });

  it('never stores an unverified phone in account mode, while keeping existing SMS clients working', async () => {
    h = await createHarness({ preset: 'forum' });
    const phone = '13800138111';

    // Phone without smsCode -> 400 and no user created
    const missingCode = await h.json('/api/auth/register', {
      body: {
        username: 'unverified_one',
        nickname: '未验证一号',
        phone,
        password: 'UserPass123!',
      },
      ip: '203.0.113.31',
    });
    expect(missingCode.status).toBe(400);
    expect(missingCode.body.error?.code).toBe('VALIDATION_ERROR');

    // Phone with wrong smsCode -> 400 and no user created
    const sent = await h.json('/api/auth/sms/send', {
      body: { phone, purpose: 'register' },
      ip: '203.0.113.32',
    });
    expect(sent.status).toBe(200);
    const code = h.smsCodes.get(phone)!;
    const wrongCode = code === '000000' ? '111111' : '000000';

    const wrongRes = await h.json('/api/auth/register', {
      body: {
        username: 'unverified_one',
        nickname: '未验证一号',
        phone,
        smsCode: wrongCode,
        password: 'UserPass123!',
      },
      ip: '203.0.113.32',
    });
    expect(wrongRes.status).toBe(400);
    expect(wrongRes.body.error?.code).toBe('INVALID_PHONE_CODE');

    const storedBefore = await h.db.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    expect(storedBefore).toHaveLength(0);

    // Existing SMS client sending both phone and valid smsCode succeeds and consumes code
    const verifiedRes = await h.json<{ user: { id: string } }>('/api/auth/register', {
      body: {
        username: 'verified_sms_client',
        nickname: '老客户端用户',
        phone,
        smsCode: code,
        password: 'UserPass123!',
      },
      ip: '203.0.113.32',
    });
    expect(verifiedRes.status).toBe(200);

    const [storedUser] = await h.db
      .select({ phone: users.phone })
      .from(users)
      .where(eq(users.id, verifiedRes.body.data!.user.id));
    expect(storedUser?.phone).toBe(phone);

    const [storedCode] = await h.db
      .select({ consumedAt: phoneVerificationCodes.consumedAt })
      .from(phoneVerificationCodes)
      .where(eq(phoneVerificationCodes.phone, phone));
    expect(storedCode?.consumedAt).toBeInstanceOf(Date);

    // Phone login works for that verified account
    const phoneLogin = await h.json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: phone, password: 'UserPass123!' },
      ip: '203.0.113.33',
    });
    expect(phoneLogin.status).toBe(200);
    expect(phoneLogin.body.data?.user.id).toBe(verifiedRes.body.data?.user.id);
  });

  it('enforces invite checks and route rate limits in account mode', async () => {
    h = await createHarness({ preset: 'forum' });

    const cfgUpdate = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: h.adminCookie,
      body: { requireInviteCode: true },
    });
    expect(cfgUpdate.status).toBe(200);

    const inviteRes = await h.json<{ invite: { id: string; code: string } }>('/api/auth/invites', {
      cookie: h.adminCookie,
      body: { maxUses: 1 },
    });
    expect(inviteRes.status).toBe(200);
    const { id: inviteId, code: inviteCode } = inviteRes.body.data!.invite;

    const noInvite = await h.json('/api/auth/register', {
      body: { nickname: '无码用户', password: 'UserPass123!' },
      ip: '203.0.113.41',
    });
    expect(noInvite.status).toBe(403);
    expect(noInvite.body.error?.code).toBe('INVALID_INVITE_CODE');

    const withInvite = await h.json<{ user: { id: string } }>('/api/auth/register', {
      body: { nickname: '受邀用户', password: 'UserPass123!', inviteCode },
      ip: '203.0.113.41',
    });
    expect(withInvite.status).toBe(200);

    const [usedInvite] = await h.db
      .select({ usedCount: inviteCodes.usedCount })
      .from(inviteCodes)
      .where(eq(inviteCodes.id, inviteId));
    expect(usedInvite?.usedCount).toBe(1);

    // Exhausted invite rejected
    const reused = await h.json('/api/auth/register', {
      body: { nickname: '二次使用', password: 'UserPass123!', inviteCode },
      ip: '203.0.113.41',
    });
    expect(reused.status).toBe(403);
    expect(reused.body.error?.code).toBe('INVALID_INVITE_CODE');

    // Rate limit still applies per IP on /api/auth/register (30 / 60s)
    const burstIp = '203.0.113.49';
    for (let i = 0; i < 30; i += 1) {
      const r = await h.json('/api/auth/register', {
        body: { nickname: `限流测试${i}`, password: 'UserPass123!' },
        ip: burstIp,
      });
      expect(r.status).toBe(403);
    }
    const limited = await h.json('/api/auth/register', {
      body: { nickname: '触发限流', password: 'UserPass123!' },
      ip: burstIp,
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error?.code).toBe('RATE_LIMITED');
    expect(limited.res.headers.get('retry-after')).toBeTruthy();
  });
});

describe('sms registration mode, legacy configs, and phone login/reset preservation', () => {
  let h: Awaited<ReturnType<typeof createHarness>> | null = null;

  afterEach(async () => {
    if (h) {
      await h.close();
      h = null;
    }
  });

  it('requires SMS verification in legacy preset and preserves phone login & reset after switching to account mode', async () => {
    h = await createHarness({ preset: 'legacy' });

    // Phoneless registration rejected in sms mode
    const noPhone = await h.json('/api/auth/register', {
      body: { nickname: '无手机注册', password: 'UserPass123!' },
      ip: '203.0.113.61',
    });
    expect(noPhone.status).toBe(400);
    expect(noPhone.body.error?.code).toBe('VALIDATION_ERROR');

    const emptyPhone = await h.json('/api/auth/register', {
      body: { nickname: '空手机注册', password: 'UserPass123!', phone: '', smsCode: '' },
      ip: '203.0.113.61',
    });
    expect(emptyPhone.status).toBe(400);
    expect(emptyPhone.body.error?.code).toBe('VALIDATION_ERROR');

    // Valid SMS registration succeeds
    const phone = '13900139000';
    const sendReg = await h.json('/api/auth/sms/send', {
      body: { phone, purpose: 'register' },
      ip: '203.0.113.62',
    });
    expect(sendReg.status).toBe(200);
    const regCode = h.smsCodes.get(phone)!;

    const regOk = await h.json<{ user: { id: string } }>('/api/auth/register', {
      body: {
        username: 'legacy_phone_user',
        nickname: '老手机用户',
        phone,
        smsCode: regCode,
        password: 'OldPassword1!',
      },
      ip: '203.0.113.62',
    });
    expect(regOk.status).toBe(200);

    // Switch site to account mode
    const switchMode = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: h.adminCookie,
      body: { registrationMode: 'account' },
    });
    expect(switchMode.status).toBe(200);

    // Existing phone account can still log in by phone
    const phoneLogin = await h.json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: phone, password: 'OldPassword1!' },
      ip: '203.0.113.63',
    });
    expect(phoneLogin.status).toBe(200);
    expect(phoneLogin.body.data?.user.id).toBe(regOk.body.data?.user.id);

    // Existing phone account can still reset password via SMS in account mode
    h.advanceMs(65_000);
    const sendReset = await h.json('/api/auth/sms/send', {
      body: { phone, purpose: 'reset' },
      ip: '203.0.113.64',
    });
    expect(sendReset.status).toBe(200);
    // Reset SMS delivery runs asynchronously in auth routes
    await vi.waitFor(() => {
      expect(h!.smsCodes.get(phone)).toBeTruthy();
      expect(h!.smsCodes.get(phone)).not.toBe(regCode);
    });
    const resetCode = h.smsCodes.get(phone)!;

    const resetRes = await h.json('/api/auth/reset-password', {
      body: { phone, code: resetCode, newPassword: 'NewPassword2!' },
      ip: '203.0.113.64',
    });
    expect(resetRes.status).toBe(200);

    const loginNew = await h.json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: phone, password: 'NewPassword2!' },
      ip: '203.0.113.65',
    });
    expect(loginNew.status).toBe(200);
    expect(loginNew.body.data?.user.id).toBe(regOk.body.data?.user.id);

    // New user can now register without phone
    const newAccountUser = await h.json<{ user: { id: string } }>('/api/auth/register', {
      body: { nickname: '新账号模式用户', password: 'UserPass123!' },
      ip: '203.0.113.66',
    });
    expect(newAccountUser.status).toBe(200);
  });

  it('keeps legacy site configs lacking registrationMode in SMS mode', async () => {
    h = await createHarness({ preset: 'forum' });

    // Simulate a pre-existing DB row predating registrationMode & plugins
    await h.db
      .update(siteConfig)
      .set({
        value: {
          siteName: '旧版站点',
          loginWall: 'none',
          requireInviteCode: false,
        },
      })
      .where(eq(siteConfig.key, SITE_CONFIG_KEY));
    await invalidateSiteConfigCache(h.kv);

    const blocked = await h.json('/api/auth/register', {
      body: { nickname: '无手机尝试', password: 'UserPass123!' },
      ip: '203.0.113.71',
    });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error?.code).toBe('VALIDATION_ERROR');

    const phone = '13700137000';
    const sent = await h.json('/api/auth/sms/send', {
      body: { phone, purpose: 'register' },
      ip: '203.0.113.72',
    });
    expect(sent.status).toBe(200);

    const okReg = await h.json('/api/auth/register', {
      body: {
        nickname: '旧版短信注册',
        phone,
        smsCode: h.smsCodes.get(phone)!,
        password: 'UserPass123!',
      },
      ip: '203.0.113.72',
    });
    expect(okReg.status).toBe(200);
  });
});

describe('auth store & API client registration payloads', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('omits phone/smsCode in account mode, includes both in sms mode, and keeps neutral copy', async () => {
    const storeMap = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        get length() {
          return storeMap.size;
        },
        clear: () => storeMap.clear(),
        getItem: (k: string) => storeMap.get(k) ?? null,
        key: (i: number) => [...storeMap.keys()][i] ?? null,
        removeItem: (k: string) => storeMap.delete(k),
        setItem: (k: string, v: string) => storeMap.set(k, String(v)),
      },
    });

    setActivePinia(createPinia());
    const { useAuthStore } = await import('@web/stores/auth');
    const { api } = await import('@web/api/client');

    const auth = useAuthStore();
    auth.markSessionExpired();
    expect(auth.sessionExpiredNotice).not.toContain('校园');

    const sentBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.body && typeof init.body === 'string') {
          sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              initialized: true,
              user: { id: 'u_1', name: '测试', username: '测试', role: 'user', permissions: '31', exp: 0, level: 1 },
              permissions: '31',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    await auth.register({ name: '测试', password: 'Password123!' });
    expect(sentBodies[0]).toMatchObject({ nickname: '测试', name: '测试', password: 'Password123!' });
    expect(sentBodies[0]).not.toHaveProperty('phone');
    expect(sentBodies[0]).not.toHaveProperty('smsCode');

    await auth.register({
      name: '短信用户',
      phone: '13800138000',
      smsCode: '123456',
      password: 'Password123!',
    });
    expect(sentBodies[1]).toMatchObject({
      nickname: '短信用户',
      phone: '13800138000',
      smsCode: '123456',
    });

    await api.setupInitialize({
      adminUsername: 'owner',
      adminPassword: 'Password123!',
      preset: 'forum',
    });
    expect(sentBodies[2]).toMatchObject({ adminUsername: 'owner', preset: 'forum' });
  });
});
