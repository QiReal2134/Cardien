import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { GXSC_INSTALLED } from '@shared/plugins';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

// Minimal valid 1x1 PNG bytes
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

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

describe('User Avatar Upload & Propagation', () => {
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
        SETUP_TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 500,
      },
    });

    async function json<T = Record<string, unknown>>(
      path: string,
      opts: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
    ): Promise<{ status: number; res: Response; body: Envelope<T> }> {
      const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
      const headers: Record<string, string> = { 'EO-Connecting-IP': '203.0.113.55' };
      if (method !== 'GET') {
        headers.Origin = ORIGIN;
        headers['Sec-Fetch-Site'] = 'same-origin';
        headers['Content-Type'] = 'application/json';
      }
      if (opts.cookie) headers.Cookie = opts.cookie;
      Object.assign(headers, opts.headers ?? {});
      const res = await app.request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      return { status: res.status, res, body: (await res.json()) as Envelope<T> };
    }

    const setup = await json('/api/setup/initialize', {
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        preset: 'legacy',
        adminUsername: 'avataradmin',
        adminPassword: 'AdminPwd123!',
        siteName: '头像测试墙',
        loginWall: 'none',
      },
    });
    expect(setup.status).toBe(200);

    const login = await json<{ user: { id: string; avatarUrl: string | null } }>('/api/auth/login', {
      body: { account: 'avataradmin', password: 'AdminPwd123!' },
    });
    expect(login.status).toBe(200);
    expect(login.body.data?.user.avatarUrl).toBeNull();
    const cookie = extractSessionCookie(login.res);

    return { storage, json, cookie, adminId: login.body.data!.user.id };
  }

  it('sets avatar from approved public upload, propagates to feeds/chat/profile, hides on anonymous posts, and resets', async () => {
    const { storage, json, cookie, adminId } = await createHarness();
    const sha256 = createHash('sha256').update(PNG_BYTES).digest('hex');

    // 1. Upload public image
    const presign = await json<{ mediaId: string; r2Key: string }>('/api/upload/presign', {
      cookie,
      body: {
        sha256,
        mimeType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
        visibility: 'public',
        filename: 'avatar.png',
      },
    });
    expect(presign.status).toBe(200);
    const mediaId = presign.body.data!.mediaId;
    await storage.putObjectBytes(presign.body.data!.r2Key, PNG_BYTES, 'image/png');

    const complete = await json<{ mediaId: string; status: string; url: string }>('/api/upload/complete', {
      cookie,
      body: { mediaId },
    });
    expect(complete.status).toBe(200);
    expect(complete.body.data?.status).toBe('approved');
    const expectedUrl = complete.body.data!.url;
    expect(expectedUrl).toMatch(/^https:\/\/img\.local\.test\//);

    // 2. Reject setting quarantine / non-existent / private media as avatar
    const missingRes = await json('/api/auth/profile', {
      cookie,
      body: { avatarMediaId: 'med_nonexistent' },
    });
    expect(missingRes.status).toBe(400);

    const privPresign = await json<{ mediaId: string; r2Key: string }>('/api/upload/presign', {
      cookie,
      body: {
        sha256,
        mimeType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
        visibility: 'private',
        filename: 'priv.png',
      },
    });
    expect(privPresign.status).toBe(200);
    await storage.putObjectBytes(privPresign.body.data!.r2Key, PNG_BYTES, 'image/png');
    await json('/api/upload/complete', { cookie, body: { mediaId: privPresign.body.data!.mediaId } });

    const privAvatarRes = await json('/api/auth/profile', {
      cookie,
      body: { avatarMediaId: privPresign.body.data!.mediaId },
    });
    expect(privAvatarRes.status).toBe(400);

    // 3. Set valid public avatar
    const setRes = await json<{ updated: boolean; user: { avatarUrl: string | null } }>('/api/auth/profile', {
      cookie,
      body: { avatarMediaId: mediaId },
    });
    expect(setRes.status).toBe(200);
    expect(setRes.body.data?.updated).toBe(true);
    expect(setRes.body.data?.user.avatarUrl).toBe(expectedUrl);

    // 4. Verify propagation to session & user profile
    const sessionRes = await json<{ user: { avatarUrl: string | null } }>('/api/auth/get-session', { cookie });
    expect(sessionRes.body.data?.user.avatarUrl).toBe(expectedUrl);

    const profileRes = await json<{ user: { avatarUrl: string | null } }>(
      `/api/user/profile?id=${encodeURIComponent(adminId)}`,
      { cookie },
    );
    expect(profileRes.body.data?.user.avatarUrl).toBe(expectedUrl);

    // 5. Verify propagation to public post & hiding on anonymous post
    const blockCreate = await json<{ id: string }>('/api/admin/blocks', {
      cookie,
      body: { slug: 'plaza', name: '校园广场' },
    });
    expect(blockCreate.status).toBe(200);
    const blockId = blockCreate.body.data!.id;

    const pubPost = await json('/api/post', {
      cookie,
      body: { blockId, title: '实名帖标题', content: '实名帖子带头像', visibility: 'public', isAnonymous: false },
    });
    expect(pubPost.status).toBe(200);

    const anonPost = await json('/api/post', {
      cookie,
      body: { blockId, title: '匿名帖标题', content: '匿名帖子不泄露头像', visibility: 'public', isAnonymous: true },
    });
    expect(anonPost.status).toBe(200);

    const feedRes = await json<{
      items: Array<{ content: string; isAnonymous: boolean; authorAvatarUrl: string | null }>;
    }>('/api/post', { cookie });
    const items = feedRes.body.data!.items;
    const foundPub = items.find((p) => p.content === '实名帖子带头像');
    const foundAnon = items.find((p) => p.content === '匿名帖子不泄露头像');
    expect(foundPub?.authorAvatarUrl).toBe(expectedUrl);
    expect(foundAnon?.isAnonymous).toBe(true);
    expect(foundAnon?.authorAvatarUrl).toBeNull();

    // 6. Verify propagation to chat (when GXSC chat plugin is installed)
    if (GXSC_INSTALLED) {
      const chatSend = await json('/api/chat/messages', {
        cookie,
        body: { roomId: 'campus_main', content: '聊天室头像测试' },
      });
      expect(chatSend.status).toBe(200);
      const chatList = await json<{ items: Array<{ content: string; authorAvatarUrl: string | null }> }>(
        '/api/chat/messages?roomId=campus_main',
        { cookie },
      );
      const chatMsg = chatList.body.data!.items.find((m) => m.content === '聊天室头像测试');
      expect(chatMsg?.authorAvatarUrl).toBe(expectedUrl);
    }

    // 7. Reset avatar to null
    const resetRes = await json<{ updated: boolean; user: { avatarUrl: string | null } }>('/api/auth/profile', {
      cookie,
      body: { avatarMediaId: null },
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.data?.updated).toBe(true);
    expect(resetRes.body.data?.user.avatarUrl).toBeNull();
  });
});
