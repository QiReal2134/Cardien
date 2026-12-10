import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { mediaAssets, users } from '@server/db/schema';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

// Minimal valid 1x1 PNG (>12 bytes)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cf' +
    'c000000301010018dd8db00000000049454e44ae426082',
  'hex'
);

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

async function createHarness() {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  const kv = new MemoryKvStore();
  const storage = new MemoryStorageService();
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage,
    smsSender: { send: async () => ({}) },
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IP_RATE_LIMIT: 500,
    },
  });

  async function req(
    path: string,
    opts: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const method = reqOptsMethod(opts);
    const headers: Record<string, string> = { 'EO-Connecting-IP': '203.0.113.50' };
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
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  function reqOptsMethod(opts: { method?: string; body?: unknown }) {
    return opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  }

  async function initSite() {
    const res = await req('/api/setup/initialize', {
      body: {
        siteName: '三初校园墙',
        adminName: '站长',
        adminUsername: 'owner01',
        adminPassword: 'Password123!',
        loginWall: 'none',
      },
      headers: { 'x-setup-token': SETUP_TOKEN },
    });
    expect(res.status).toBe(200);
    const loginRes = await req('/api/auth/login', {
      body: { account: 'owner01', password: 'Password123!' },
    });
    expect(loginRes.status).toBe(200);
    return extractSessionCookie(loginRes);
  }

  async function createUser(params: {
    id: string;
    username: string;
    role: 'user' | 'admin';
    permissions: bigint;
  }) {
    await dbHandle.db.insert(users).values({
      id: params.id,
      username: params.username,
      name: params.username,
      passwordHash: await hashPassword('Password123!'),
      role: params.role,
      permissions: params.permissions,
    });
    const loginRes = await req('/api/auth/login', {
      body: { account: params.username, password: 'Password123!' },
    });
    expect(loginRes.status).toBe(200);
    return extractSessionCookie(loginRes);
  }

  return { dbHandle, storage, req, initSite, createUser };
}

describe('Poster Upload Integration Tests (purpose=poster)', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dbHandle.close();
  });

  it('rejects unauthenticated, normal user, and non-owner admin (even with ALL_PERMISSIONS) with 401/403', async () => {
    await h.initSite();
    const userCookie = await h.createUser({
      id: 'usr_poster_1',
      username: 'posteruser',
      role: 'user',
      permissions: DEFAULT_USER_PERMISSIONS,
    });
    const adminCookie = await h.createUser({
      id: 'usr_poster_adm',
      username: 'posteradmin',
      role: 'admin',
      permissions: ALL_PERMISSIONS,
    });
    const plainAdminCookie = await h.createUser({
      id: 'usr_poster_adm2',
      username: 'posteradmin2',
      role: 'admin',
      permissions: ADMIN_PERMISSIONS,
    });

    const sha256 = createHash('sha256').update(TINY_PNG).digest('hex');
    const payload = {
      sha256,
      mimeType: 'image/png',
      sizeBytes: TINY_PNG.byteLength,
      visibility: 'public',
      purpose: 'poster',
    };

    expect((await h.req('/api/upload/presign', { body: payload })).status).toBe(401);
    expect((await h.req('/api/upload/presign', { cookie: userCookie, body: payload })).status).toBe(403);
    expect((await h.req('/api/upload/presign', { cookie: adminCookie, body: payload })).status).toBe(403);
    expect((await h.req('/api/upload/presign', { cookie: plainAdminCookie, body: payload })).status).toBe(403);
  });

  it('rejects private visibility and invalid MIME types for poster uploads', async () => {
    const ownerCookie = await h.initSite();
    const sha256 = createHash('sha256').update(TINY_PNG).digest('hex');

    const privateRes = await h.req('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256,
        mimeType: 'image/png',
        sizeBytes: TINY_PNG.byteLength,
        visibility: 'private',
        purpose: 'poster',
      },
    });
    expect(privateRes.status).toBe(400);

    const svgRes = await h.req('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256,
        mimeType: 'image/svg+xml',
        sizeBytes: 256,
        visibility: 'public',
        purpose: 'poster',
      },
    });
    expect(svgRes.status).toBe(400);
  });

  it('allows super_admin to presign + complete poster upload and save resulting URL into site_config posterSlides', async () => {
    const ownerCookie = await h.initSite();
    const sha256 = createHash('sha256').update(TINY_PNG).digest('hex');

    const presignRes = await h.req('/api/upload/presign', {
      cookie: ownerCookie,
      body: {
        sha256,
        mimeType: 'image/png',
        sizeBytes: TINY_PNG.byteLength,
        visibility: 'public',
        purpose: 'poster',
      },
    });
    expect(presignRes.status).toBe(200);
    const presignEnv = (await presignRes.json()) as Envelope<{ mediaId: string; r2Key: string }>;
    h.storage.putTestObject(presignEnv.data!.r2Key, TINY_PNG, 'image/png');

    const completeRes = await h.req('/api/upload/complete', {
      cookie: ownerCookie,
      body: { mediaId: presignEnv.data!.mediaId },
    });
    expect(completeRes.status).toBe(200);
    const completeEnv = (await completeRes.json()) as Envelope<{
      mediaId: string;
      status: string;
      url: string | null;
    }>;
    expect(completeEnv.data!.status).toBe('approved');
    expect(completeEnv.data!.url).toMatch(/^https:\/\/img\.local\.test\/approved\/public\//);

    const [asset] = await h.dbHandle.db
      .select({ modDetail: mediaAssets.modDetail })
      .from(mediaAssets)
      .where(eq(mediaAssets.id, presignEnv.data!.mediaId))
      .limit(1);
    expect((asset!.modDetail as Record<string, unknown>)?.purpose).toBe('poster');

    // Resulting URL is accepted by PUT /api/admin/config posterSlides
    const cfgRes = await h.req('/api/admin/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        posterEnabled: true,
        posterSlides: [{ url: completeEnv.data!.url!, link: '/post/123456' }],
      },
    });
    expect(cfgRes.status).toBe(200);
  });
});
