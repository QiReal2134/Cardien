import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { auditLogs, sessions } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import {
  ERROR_CODES,
  MIN_PASSWORD_LENGTH,
  SESSION_SHORT_MAX_AGE_SEC,
} from '@shared/constants';

const ORIGIN = 'https://auth-pwd.example.test';
const SETUP_TOKEN = 'c'.repeat(48);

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

describe('POST /api/auth/password (P2-17)', () => {
  let handle: PgliteDbHandle;
  let kv: MemoryKvStore;
  let app: ReturnType<typeof createApp>;
  let clockMs = Date.now();
  let ipCounter = 1;

  const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

  async function req<T = Record<string, unknown>>(
    path: string,
    opts: { method?: string; cookie?: string; body?: unknown; ip?: string; headers?: Record<string, string> } = {},
  ) {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': opts.ip ?? '203.0.113.10',
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const body = (await res.json()) as Envelope<T>;
    return { res, status: res.status, body };
  }

  async function registerAndLogin(username: string, password: string, remember = true) {
    const reg = await req<{ user: { id: string } }>('/api/auth/register', {
      ip: nextIp(),
      body: { nickname: username, username, password, remember },
    });
    expect(reg.status).toBe(200);
    return {
      userId: reg.body.data!.user.id,
      cookie: extractSessionCookie(reg.res),
    };
  }

  beforeAll(async () => {
    handle = await createPgliteDb({ applySchema: true });
    kv = new MemoryKvStore();
    app = createApp({
      db: handle.db,
      kv,
      storage: new MemoryStorageService(),
      now: () => clockMs,
      env: {
        NODE_ENV: 'production',
        SITE_ORIGIN: ORIGIN,
        SETUP_TOKEN,
        IP_RATE_LIMIT: 500,
      },
    });
    const init = await req('/api/setup/initialize', {
      ip: nextIp(),
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        siteMode: 'forum',
        adminUsername: 'pwdowner',
        adminPassword: 'OwnerPassword123!',
      },
    });
    expect(init.status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await handle?.close();
  });

  it('rejects unauthenticated requests with 401 UNAUTHORIZED', async () => {
    const res = await req('/api/auth/password', {
      ip: nextIp(),
      body: { oldPassword: 'OldPassword1!', newPassword: 'NewPassword2!' },
    });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.error?.code).toBe(ERROR_CODES.UNAUTHORIZED);
  });

  it('validates missing oldPassword, too-short newPassword, and identical password', async () => {
    const user = await registerAndLogin('pwdval_user', 'ValidPass123!');
    const ip = nextIp();

    const missingOld = await req('/api/auth/password', {
      cookie: user.cookie,
      ip,
      body: { newPassword: 'NewValidPass456!' },
    });
    expect(missingOld.status).toBe(400);

    const tooShort = await req('/api/auth/password', {
      cookie: user.cookie,
      ip,
      body: { oldPassword: 'ValidPass123!', newPassword: 'a'.repeat(MIN_PASSWORD_LENGTH - 1) },
    });
    expect(tooShort.status).toBe(400);

    const unchanged = await req('/api/auth/password', {
      cookie: user.cookie,
      ip,
      body: { oldPassword: 'ValidPass123!', newPassword: 'ValidPass123!' },
    });
    expect(unchanged.status).toBe(400);
  });

  it('rejects wrong old password with 401 INVALID_PASSWORD and locks out after repeated failures', async () => {
    const user = await registerAndLogin('pwdlock_user', 'RightPass123!');
    const ip = nextIp();

    const first = await req('/api/auth/password', {
      cookie: user.cookie,
      ip,
      body: { oldPassword: 'WrongPass999!', newPassword: 'NewValidPass456!' },
    });
    expect(first.status).toBe(401);
    expect(first.body.error?.code).toBe(ERROR_CODES.INVALID_PASSWORD);

    let lockedRes: Response | null = null;
    for (let i = 0; i < 10; i += 1) {
      const attempt = await req('/api/auth/password', {
        cookie: user.cookie,
        ip,
        body: { oldPassword: `WrongPass${i}!`, newPassword: 'NewValidPass456!' },
      });
      if (attempt.status === 429) {
        lockedRes = attempt.res;
        expect(attempt.body.error?.code).toBe(ERROR_CODES.RATE_LIMITED);
        break;
      }
      expect(attempt.status).toBe(401);
    }
    expect(lockedRes).not.toBeNull();
    expect(Number(lockedRes!.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('changes password, rotates cookie, revokes all prior sessions, and writes audit log', async () => {
    const oldPwd = 'InitialPass123!';
    const newPwd = 'RotatedPass456!';
    const first = await registerAndLogin('pwdrotate_user', oldPwd, true);
    const secondLogin = await req('/api/auth/login', {
      ip: nextIp(),
      body: { account: 'pwdrotate_user', password: oldPwd, remember: true },
    });
    expect(secondLogin.status).toBe(200);
    const secondCookie = extractSessionCookie(secondLogin.res);

    const change = await req<{ changed: boolean; updated: boolean; expiresAt: string }>(
      '/api/auth/password',
      {
        cookie: first.cookie,
        ip: nextIp(),
        body: { oldPassword: oldPwd, newPassword: newPwd },
      },
    );
    expect(change.status).toBe(200);
    expect(change.body.data?.changed).toBe(true);
    expect(change.body.data?.updated).toBe(true);
    expect(Date.parse(change.body.data!.expiresAt)).toBeGreaterThan(clockMs);

    const rotatedCookie = extractSessionCookie(change.res);
    expect(rotatedCookie).not.toBe(first.cookie);
    expect(rotatedCookie).not.toBe(secondCookie);

    // Only the newly rotated session may remain in DB
    const dbSessions = await handle.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, first.userId));
    expect(dbSessions).toHaveLength(1);

    // Old cookies are revoked
    const oldSessCheck = await req<{ user: unknown }>('/api/auth/get-session', { cookie: first.cookie });
    expect(oldSessCheck.body.data?.user ?? null).toBeNull();
    const secondSessCheck = await req<{ user: unknown }>('/api/auth/get-session', { cookie: secondCookie });
    expect(secondSessCheck.body.data?.user ?? null).toBeNull();

    // Rotated cookie works
    const newSessCheck = await req<{ user: { id: string } | null }>('/api/auth/get-session', {
      cookie: rotatedCookie,
    });
    expect(newSessCheck.body.data?.user?.id).toBe(first.userId);

    // Old password fails login, new password succeeds
    const oldLogin = await req('/api/auth/login', {
      ip: nextIp(),
      body: { account: 'pwdrotate_user', password: oldPwd },
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await req('/api/auth/login', {
      ip: nextIp(),
      body: { account: 'pwdrotate_user', password: newPwd },
    });
    expect(newLogin.status).toBe(200);

    // Audit log recorded
    const logs = await handle.db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.targetId, first.userId), eq(auditLogs.action, 'change_password')));
    expect(logs).toHaveLength(1);
  });

  it('preserves non-remembered session cookie and short DB TTL when changing password', async () => {
    const user = await registerAndLogin('pwdshort_user', 'ShortPass123!', false);
    const change = await req<{ changed: boolean }>('/api/auth/password', {
      cookie: user.cookie,
      ip: nextIp(),
      body: { currentPassword: 'ShortPass123!', newPassword: 'ShortNewPass456!' },
    });
    expect(change.status).toBe(200);
    // remember=false issues a browser session cookie (no Max-Age attribute)
    expect(change.res.headers.get('set-cookie')).not.toContain('Max-Age=');
    const [sess] = await handle.db
      .select({ createdAt: sessions.createdAt, expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(eq(sessions.userId, user.userId));
    expect(sess).toBeDefined();
    expect(sess!.expiresAt.getTime() - sess!.createdAt.getTime()).toBe(SESSION_SHORT_MAX_AGE_SEC * 1000);
  });
});
