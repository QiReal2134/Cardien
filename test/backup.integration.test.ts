import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { auditLogs, sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS, PERM } from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

function extractSessionCookie(res: Response): string {
  const match = /cardien_session=([^;]+)/.exec(res.headers.get('set-cookie') || '');
  if (!match) throw new Error('Missing session cookie');
  return `cardien_session=${match[1]}`;
}

describe('GET /api/admin/backup integration', () => {
  const handles: PgliteDbHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
  });

  async function createHarness() {
    const dbHandle = await createPgliteDb({ applySchema: true });
    handles.push(dbHandle);
    const kv = new MemoryKvStore();
    const storage = new MemoryStorageService();
    let nowMs = Date.UTC(2026, 5, 15, 0, 5, 9);

    const app = createApp({
      db: dbHandle.db,
      kv,
      storage,
      now: () => nowMs,
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 500,
      },
    });

    async function request(
      path: string,
      opts: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
    ) {
      const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
      const headers: Record<string, string> = { 'EO-Connecting-IP': '203.0.113.77' };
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

    // Initialize site with super_admin
    const initRes = await request('/api/setup/initialize', {
      method: 'POST',
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        adminUsername: 'owner_backup',
        adminNickname: '站长备份',
        adminPassword: 'OwnerPass123!',
      },
    });
    expect(initRes.status).toBe(200);

    const loginOwnerRes = await request('/api/auth/login', {
      method: 'POST',
      body: { account: 'owner_backup', password: 'OwnerPass123!' },
    });
    expect(loginOwnerRes.status).toBe(200);
    const ownerCookie = extractSessionCookie(loginOwnerRes);

    // Insert a regular user and a regular admin (without manageConfig) + their sessions
    const pwHash = await hashPassword('TestPass123!');
    const nowDate = new Date(nowMs);
    const expiresAt = new Date(nowMs + 7 * 86_400_000);

    await dbHandle.db.insert(users).values({
      id: 'u_normal_backup',
      username: 'normal_user',
      name: '普通同学',
      passwordHash: pwHash,
      role: 'user',
      permissions: DEFAULT_USER_PERMISSIONS,
      createdAt: nowDate,
      updatedAt: nowDate,
    });
    await dbHandle.db.insert(users).values({
      id: 'u_admin_backup',
      username: 'mod_admin',
      name: '普通版主',
      passwordHash: pwHash,
      role: 'admin',
      permissions: ADMIN_PERMISSIONS & ~PERM.MANAGE_CONFIG,
      createdAt: nowDate,
      updatedAt: nowDate,
    });

    const userTok = randomToken(32);
    const adminTok = randomToken(32);
    await dbHandle.db.insert(sessions).values({
      id: 's_normal_backup',
      userId: 'u_normal_backup',
      tokenHash: sha256Hex(userTok),
      expiresAt,
      createdAt: nowDate,
    });
    await dbHandle.db.insert(sessions).values({
      id: 's_admin_backup',
      userId: 'u_admin_backup',
      tokenHash: sha256Hex(adminTok),
      expiresAt,
      createdAt: nowDate,
    });
    const userCookie = `cardien_session=${userTok}`;
    const adminCookie = `cardien_session=${adminTok}`;

    return { dbHandle, request, ownerCookie, adminCookie, userCookie };
  }

  it('enforces manageConfig (super_admin) authorization', async () => {
    const { request, userCookie, adminCookie } = await createHarness();

    const unauth = await request('/api/admin/backup');
    expect(unauth.status).toBe(401);

    const regular = await request('/api/admin/backup', { cookie: userCookie });
    expect(regular.status).toBe(403);

    const adminWithoutCap = await request('/api/admin/backup', { cookie: adminCookie });
    expect(adminWithoutCap.status).toBe(403);
  });

  it('releases the snapshot on cancel without marking a partial export complete', async () => {
    const { dbHandle, request, ownerCookie } = await createHarness();
    const res = await request('/api/admin/backup', { cookie: ownerCookie });
    const reader = res.body!.getReader();
    const header = await reader.read();
    expect(new TextDecoder().decode(header.value)).toContain('cardien-backup-v1');
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    const logs = await dbHandle.db.select().from(auditLogs).where(eq(auditLogs.action, 'download_backup'));
    expect(logs).toHaveLength(1);
    expect(logs[0].detail).not.toHaveProperty('counts');
  });

  it('exports sanitized backup JSON, sets download/security headers, writes audit log, and rate limits', async () => {
    const { dbHandle, request, ownerCookie } = await createHarness();

    const res = await request('/api/admin/backup', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="cardien-backup-20260615-080509.json"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const rawText = await res.text();
    const payload = JSON.parse(rawText) as {
      format: string;
      exportedBy: { id: string; name: string };
      counts: Record<string, number>;
      tables: Record<string, Array<Record<string, unknown>>>;
    };

    expect(payload.format).toBe('cardien-backup-v1');
    expect(payload.exportedBy.name).toBe('站长');
    expect(payload.counts.users).toBe(3);

    // Sensitive tables and credential fields must be excluded
    expect(payload.tables.sessions).toBeUndefined();
    expect(payload.tables.authLockout).toBeUndefined();
    expect(payload.tables.phoneVerificationCodes).toBeUndefined();
    for (const u of payload.tables.users ?? []) {
      expect(u).not.toHaveProperty('passwordHash');
      expect(u).not.toHaveProperty('password_hash');
      expect(typeof u.permissions).toBe('string');
      expect(BigInt(String(u.permissions)) & ALL_PERMISSIONS).toBe(BigInt(String(u.permissions)));
    }

    // Active sessions must exist in DB but never appear in backup JSON
    const sessionRows = await dbHandle.db.select({ tokenHash: sessions.tokenHash }).from(sessions);
    expect(sessionRows.length).toBeGreaterThan(0);
    for (const s of sessionRows) {
      expect(rawText).not.toContain(s.tokenHash);
    }

    // Audit log recorded
    const logs = await dbHandle.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'download_backup'));
    expect(logs.length).toBe(1);
    expect(logs[0]?.targetId).toBe('backup');
    expect(logs[0]?.detail).toMatchObject({ counts: payload.counts });
    expect(payload.tables.audit_logs).not.toContainEqual(expect.objectContaining({ id: logs[0].id }));

    // Rate limit: 5 allowed per 300s, 6th returns 429 with Retry-After
    for (let i = 0; i < 4; i += 1) {
      const okRes = await request('/api/admin/backup', { cookie: ownerCookie });
      expect(okRes.status).toBe(200);
      await okRes.body?.cancel();
    }
    const limited = await request('/api/admin/backup', { cookie: ownerCookie });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
