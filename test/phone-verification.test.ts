import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { inviteCodes, phoneVerificationCodes, users } from '@server/db/schema';
import { parseEnv } from '@server/env';
import { MemoryKvStore } from '@server/services/cache-kv';
import { createSmsSender, SmsDeliveryError } from '@server/services/sms';
import { MemoryStorageService } from '@server/services/storage-r2';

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

async function createHarness(smsSenderOverride?: { send: (input: { phone: string; code: string }) => Promise<object> }) {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const smsCodes = new Map<string, string>();
  const kv = new MemoryKvStore({ now: () => clockMs });
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
    smsSender: smsSenderOverride ?? {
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
    opts: { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.10' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (opts.cookie) headers.Cookie = opts.cookie;
    Object.assign(headers, opts.headers ?? {});
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }

  async function json<T = Record<string, unknown>>(
    path: string,
    opts?: Parameters<typeof req>[1],
  ): Promise<{ status: number; res: Response; body: Envelope<T> }> {
    const res = await req(path, opts);
    return { status: res.status, res, body: (await res.json()) as Envelope<T> };
  }

  const setup = await json('/api/setup/initialize', {
    headers: { 'x-setup-token': SETUP_TOKEN },
    body: {
      adminUsername: 'admin2024',
      adminPassword: 'AdminPassword123!',
      siteName: '手机号验证测试墙',
      loginWall: 'none',
    },
  });
  expect(setup.status).toBe(200);

  const login = await json<{ user: { id: string } }>('/api/auth/login', {
    body: { account: 'admin2024', password: 'AdminPassword123!' },
  });
  expect(login.status).toBe(200);
  const adminCookie = extractSessionCookie(login.res);

  const invite = await json<{ invite: { code: string; id: string } }>('/api/auth/invites', {
    cookie: adminCookie,
    body: { maxUses: 10 },
  });
  expect(invite.status).toBe(200);

  return {
    db: dbHandle.db,
    close: () => dbHandle.close(),
    json,
    req,
    adminCookie,
    inviteCode: invite.body.data!.invite.code,
    inviteId: invite.body.data!.invite.id,
    smsCodes,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
  };
}

describe('registration phone verification', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it('validates phone format, rate-limits resend, and consumes a valid code atomically', async () => {
    const invalid = await h.json('/api/auth/sms/send', { body: { phone: '12345' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error?.code).toBe('VALIDATION_ERROR');

    const phone = '13800138000';
    const sent = await h.json<{ sent: boolean; resendAfter: number }>('/api/auth/sms/send', {
      body: { phone },
      ip: '203.0.113.11',
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data?.sent).toBe(true);
    const code = h.smsCodes.get(phone)!;
    expect(code).toMatch(/^\d{6}$/);

    const resend = await h.json('/api/auth/sms/send', {
      body: { phone },
      ip: '203.0.113.11',
    });
    expect(resend.status).toBe(429);
    expect(resend.res.headers.get('retry-after')).toBeTruthy();

    const wrongCode = code === '000000' ? '111111' : '000000';
    const wrong = await h.json('/api/auth/register', {
      body: {
        username: '20268001',
        nickname: '验证码测试',
        phone,
        smsCode: wrongCode,
        password: 'UserPass1234!',
        inviteCode: h.inviteCode,
      },
      ip: '203.0.113.12',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error?.code).toBe('INVALID_PHONE_CODE');

    const [inviteAfterWrong] = await h.db
      .select({ usedCount: inviteCodes.usedCount })
      .from(inviteCodes)
      .where(eq(inviteCodes.id, h.inviteId));
    expect(inviteAfterWrong?.usedCount).toBe(0);

    const registered = await h.json<{ user: { id: string } }>('/api/auth/register', {
      body: {
        username: '20268001',
        nickname: '验证码测试',
        phone,
        smsCode: code,
        password: 'UserPass1234!',
        inviteCode: h.inviteCode,
      },
      ip: '203.0.113.12',
    });
    expect(registered.status).toBe(200);

    const [storedUser] = await h.db
      .select({ phone: users.phone })
      .from(users)
      .where(eq(users.id, registered.body.data!.user.id));
    expect(storedUser?.phone).toBe(phone);

    const [storedCode] = await h.db
      .select({ consumedAt: phoneVerificationCodes.consumedAt })
      .from(phoneVerificationCodes)
      .where(eq(phoneVerificationCodes.phone, phone));
    expect(storedCode?.consumedAt).toBeInstanceOf(Date);

    h.advanceMs(61_000);
    const duplicatePhone = await h.json('/api/auth/sms/send', {
      body: { phone },
      ip: '203.0.113.13',
    });
    expect(duplicatePhone.status).toBe(409);
    expect(duplicatePhone.body.error?.code).toBe('PHONE_ALREADY_REGISTERED');
  });

  it('rejects expired verification codes', async () => {
    const phone = '13800138001';
    await h.json('/api/auth/sms/send', { body: { phone }, ip: '203.0.113.14' });
    const code = h.smsCodes.get(phone)!;
    h.advanceMs(301_000);

    const expired = await h.json('/api/auth/register', {
      body: {
        username: '20268002',
        nickname: '过期验证码',
        phone,
        smsCode: code,
        password: 'UserPass1234!',
        inviteCode: h.inviteCode,
      },
      ip: '203.0.113.15',
    });
    expect(expired.status).toBe(400);
    expect(expired.body.error?.code).toBe('PHONE_CODE_EXPIRED');
  });

  it('returns a friendly error when the SMS provider fails', async () => {
    const failedHarness = await createHarness({
      send: async () => {
        throw new SmsDeliveryError();
      },
    });
    try {
      const result = await failedHarness.json('/api/auth/sms/send', {
        body: { phone: '13800138002' },
      });
      expect(result.status).toBe(503);
      expect(result.body.error?.code).toBe('SMS_SEND_FAILED');
    } finally {
      await failedHarness.close();
    }
  });

  it('only exposes devCode outside production when no webhook is configured', async () => {
    /* devCode 回显改为显式开关：默认关闭，需 SMS_DEV_ECHO=true 才回传 */
    const devSender = createSmsSender(parseEnv({ NODE_ENV: 'development' }));
    const devResult = await devSender.send({ phone: '13800138003', code: '123456' });
    expect(devResult.devCode).toBeUndefined();

    const echoSender = createSmsSender(
      parseEnv({ NODE_ENV: 'development', SMS_DEV_ECHO: 'true' }),
    );
    const echoResult = await echoSender.send({ phone: '13800138003', code: '123456' });
    expect(echoResult.devCode).toBe('123456');

    /* 生产环境即使误配 SMS_DEV_ECHO 也必须拒绝（无 webhook 直接抛错，绝不回显验证码） */
    const prodSender = createSmsSender(parseEnv({ NODE_ENV: 'production' }));
    await expect(prodSender.send({ phone: '13800138003', code: '123456' })).rejects.toBeInstanceOf(
      SmsDeliveryError,
    );

    const prodEchoSender = createSmsSender(
      parseEnv({ NODE_ENV: 'production', SMS_DEV_ECHO: 'true' }),
    );
    await expect(
      prodEchoSender.send({ phone: '13800138003', code: '123456' }),
    ).rejects.toBeInstanceOf(SmsDeliveryError);
  });
});
