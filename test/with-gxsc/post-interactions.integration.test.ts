import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { mediaAssets, notifications, pinnedItems, posts } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

const WEBP_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x01, 0x02, 0x03, 0x04,
]);

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

interface CommentDto {
  id: string;
  content: string;
  authorId?: string | null;
  authorName?: string | null;
  isAnonymous?: boolean;
  replyToId?: string | null;
  replyToName?: string | null;
  replies?: CommentDto[];
}

function extractSessionCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') || '';
  const m = /cardien_session=([^;]+)/.exec(sc);
  if (!m) throw new Error(`Missing cardien_session cookie in Set-Cookie: ${sc}`);
  return `cardien_session=${m[1]}`;
}

async function createTestHarness() {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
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
    fetchFn: (async () =>
      new Response(JSON.stringify({ errcode: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IMG_CDN_ORIGIN: 'https://img.school.test',
      IP_RATE_LIMIT: 500,
    },
  });

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      cookie?: string;
      ip?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.10' };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Origin'] = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (opts.cookie) headers['Cookie'] = opts.cookie;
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
    const body = (await res.json()) as Envelope<T>;
    return { status: res.status, res, body };
  }

  return {
    dbHandle,
    db: dbHandle.db,
    kv,
    storage,
    smsCodes,
    json,
    req,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
    close: () => dbHandle.close(),
  };
}

describe('帖子互动增强：评论回复 / 可见性修改 / 删除 / 管理员强制隐藏', () => {
  let h: Awaited<ReturnType<typeof createTestHarness>>;
  let adminCookie = '';
  let aliceCookie = '';
  let aliceId = '';
  let bobCookie = '';
  let bobId = '';
  let charlieCookie = '';
  let charlieId = '';
  let blockSlug = 'discussion';

  async function createPost(cookie: string, ip: string, title: string, extra: Record<string, unknown> = {}) {
    /* 发帖限流 10 次/分钟：推进时钟避免用例之间互相干扰 */
    h.advanceMs(61_000);
    const res = await h.json<{ id: string }>('/api/post', {
      cookie,
      ip,
      body: { block: blockSlug, title, content: `${title} 正文内容`, ...extra },
    });
    expect(res.status).toBe(200);
    return res.body.data!.id;
  }

  async function createComment(
    cookie: string,
    ip: string,
    postId: string,
    content: string,
    extra: Record<string, unknown> = {},
  ) {
    const res = await h.json<{ id: string; comment: CommentDto; status?: string }>('/api/post/comments', {
      cookie,
      ip,
      body: { postId, content, ...extra },
    });
    expect(res.status).toBe(200);
    return res.body.data!;
  }

  beforeAll(async () => {
    h = await createTestHarness();

    const init = await h.json('/api/setup/initialize', {
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        siteName: '互动测试墙',
        preset: 'legacy',
        adminUsername: 'admin2024',
        adminPassword: 'SupAdmin123!',
        loginWall: 'none',
      },
    });
    expect(init.status).toBe(200);

    const adminLogin = await h.json('/api/auth/login', {
      body: { account: 'admin2024', password: 'SupAdmin123!' },
    });
    expect(adminLogin.status).toBe(200);
    adminCookie = extractSessionCookie(adminLogin.res);

    const cfg = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { moderationMode: 'normal', loginWall: 'none' },
    });
    expect(cfg.status).toBe(200);

    const block = await h.json('/api/admin/blocks', {
      cookie: adminCookie,
      body: { slug: blockSlug, name: '讨论', description: '', isAnonymous: false, isPrivate: false, sortOrder: 1 },
    });
    expect(block.status).toBe(200);

    const invRes = await h.json<{ invite: { code: string } }>('/api/auth/invites', {
      cookie: adminCookie,
      body: { maxUses: 10, note: 'interaction-seed' },
    });
    expect(invRes.status).toBe(200);
    const inviteCode = invRes.body.data!.invite.code;

    const registerUser = async (username: string, nickname: string, phone: string, ip: string) => {
      const sms = await h.json('/api/auth/sms/send', { body: { phone }, ip });
      expect(sms.status).toBe(200);
      const code = h.smsCodes.get(phone);
      if (!code) throw new Error(`missing sms code for ${phone}`);
      const r = await h.json<{ user: { id: string } }>('/api/auth/register', {
        ip,
        body: { username, nickname, phone, smsCode: code, password: 'UserPass123!', inviteCode },
      });
      expect(r.status).toBe(200);
      return { id: r.body.data!.user.id, cookie: extractSessionCookie(r.res) };
    };

    ({ id: aliceId, cookie: aliceCookie } = await registerUser('alice01', '爱丽丝', '13800000001', '203.0.113.21'));
    ({ id: bobId, cookie: bobCookie } = await registerUser('bob002', '鲍勃', '13800000002', '203.0.113.22'));
    ({ id: charlieId, cookie: charlieCookie } = await registerUser('charlie3', '查理', '13800000003', '203.0.113.23'));
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  });

  describe('评论回复', () => {
    it('回复挂到根评论下，并返回 replyToId / replyToName，评论总数累加', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '回复测试帖');
      const root = await createComment(bobCookie, '203.0.113.22', postId, '一级评论');
      const reply = await createComment(charlieCookie, '203.0.113.23', postId, '二级回复', {
        replyToId: root.id,
      });

      expect(reply.comment.replyToId).toBe(root.id);
      expect(reply.comment.replyToName).toBe('鲍勃');

      const list = await h.json<{ items: CommentDto[]; total: number }>(
        `/api/post/comments?postId=${postId}`,
        { cookie: aliceCookie },
      );
      expect(list.status).toBe(200);
      expect(list.body.data!.total).toBe(2);
      expect(list.body.data!.items).toHaveLength(1);
      expect(list.body.data!.items[0]!.id).toBe(root.id);
      expect(list.body.data!.items[0]!.replies).toHaveLength(1);
      expect(list.body.data!.items[0]!.replies![0]!.id).toBe(reply.id);
    });

    it('回复「回复」仍归并到同一根评论，并标记被回复者', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '楼中楼测试帖');
      const root = await createComment(bobCookie, '203.0.113.22', postId, '根评论');
      const r1 = await createComment(charlieCookie, '203.0.113.23', postId, '回复根评论', {
        replyToId: root.id,
      });
      h.advanceMs(1000);
      const r2 = await createComment(aliceCookie, '203.0.113.21', postId, '回复楼中楼', {
        replyToId: r1.id,
      });

      const list = await h.json<{ items: CommentDto[] }>(`/api/post/comments?postId=${postId}`, {
        cookie: aliceCookie,
      });
      const item = list.body.data!.items[0]!;
      expect(item.id).toBe(root.id);
      expect(item.replies!.map((r) => r.id)).toEqual([r1.id, r2.id]);
      expect(item.replies![1]!.replyToId).toBe(r1.id);
      expect(item.replies![1]!.replyToName).toBe('查理');
    });

    it('回复其他帖子的评论 / 不存在的评论一律 404', async () => {
      const postA = await createPost(aliceCookie, '203.0.113.21', '帖子A');
      const postB = await createPost(aliceCookie, '203.0.113.21', '帖子B');
      const commentA = await createComment(bobCookie, '203.0.113.22', postA, 'A 的评论');

      const cross = await h.json('/api/post/comments', {
        cookie: charlieCookie,
        ip: '203.0.113.23',
        body: { postId: postB, content: '跨帖回复', replyToId: commentA.id },
      });
      expect(cross.status).toBe(404);

      const missing = await h.json('/api/post/comments', {
        cookie: charlieCookie,
        ip: '203.0.113.23',
        body: { postId: postB, content: '回复不存在的评论', replyToId: 'c_00000000000000000000' },
      });
      expect(missing.status).toBe(404);
    });

    it('回复会通知被回复者，匿名回复不暴露回复者身份', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '通知测试帖');
      const root = await createComment(bobCookie, '203.0.113.22', postId, '被回复的评论');

      await createComment(charlieCookie, '203.0.113.23', postId, '实名回复', { replyToId: root.id });
      const notifs = await h.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, bobId), eq(notifications.type, 'reply')));
      expect(notifs.length).toBeGreaterThan(0);
      expect(notifs[0]!.actorId).toBe(charlieId);

      await createComment(aliceCookie, '203.0.113.21', postId, '匿名回复', {
        replyToId: root.id,
        isAnonymous: true,
      });
      const anonNotifs = await h.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, bobId), eq(notifications.type, 'reply')));
      const anon = anonNotifs.find((n) => n.title.includes('匿名用户'));
      expect(anon).toBeTruthy();
      expect(anon!.actorId).toBeNull();
    });
  });

  describe('作者修改可见范围', () => {
    it('非作者不能修改（403）', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '越权测试帖');
      const res = await h.json('/api/post', {
        method: 'PATCH',
        cookie: bobCookie,
        ip: '203.0.113.22',
        body: { id: postId, visibility: 'private' },
      });
      expect(res.status).toBe(403);
    });

    it('公开 → 仅自己：他人不可见，白名单清空', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '转私密测试帖');

      const patch = await h.json<{ visibility: string }>('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId, visibility: 'private' },
      });
      expect(patch.status).toBe(200);
      expect(patch.body.data!.visibility).toBe('private');

      const bobView = await h.json(`/api/post?id=${postId}`, { cookie: bobCookie, ip: '203.0.113.22' });
      expect(bobView.status).toBe(404);

      const aliceView = await h.json<{ post: { visibility: string }; isOwner: boolean }>(
        `/api/post?id=${postId}`,
        { cookie: aliceCookie, ip: '203.0.113.21' },
      );
      expect(aliceView.status).toBe(200);
      expect(aliceView.body.data!.post.visibility).toBe('private');
      expect(aliceView.body.data!.isOwner).toBe(true);
    });

    it('指定可见：白名单用户可见，其他用户 404；无效用户 400', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '指定可见测试帖');

      const okPatch = await h.json('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId, visibility: 'selected', allowedUserIds: ['bob002'] },
      });
      expect(okPatch.status).toBe(200);

      const bobView = await h.json(`/api/post?id=${postId}`, { cookie: bobCookie, ip: '203.0.113.22' });
      expect(bobView.status).toBe(200);
      const charlieView = await h.json(`/api/post?id=${postId}`, { cookie: charlieCookie, ip: '203.0.113.23' });
      expect(charlieView.status).toBe(404);

      const badTarget = await h.json('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId, visibility: 'selected', allowedUserIds: ['不存在的用户'] },
      });
      expect(badTarget.status).toBe(400);

      const emptyTargets = await h.json('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId, visibility: 'selected', allowedUserIds: [] },
      });
      expect(emptyTargets.status).toBe(400);
    });

    it('改私密时把公开图片迁出公开 CDN 目录', async () => {
      const mediaId = 'm_visibility_test';
      const publicKey = 'approved/public/2026/01/vis-test.webp';
      h.storage.putTestObject(publicKey, WEBP_BYTES);
      await h.db.insert(mediaAssets).values({
        id: mediaId,
        uploaderId: aliceId,
        r2Key: publicKey,
        sha256: 'a'.repeat(64),
        mimeType: 'image/webp',
        sizeBytes: WEBP_BYTES.byteLength,
        visibility: 'public',
        status: 'approved',
      });

      const postId = await createPost(aliceCookie, '203.0.113.21', '带图转私密帖', { mediaIds: [mediaId] });

      const patch = await h.json('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId, visibility: 'private' },
      });
      expect(patch.status).toBe(200);

      const asset = (await h.db.select().from(mediaAssets).where(eq(mediaAssets.id, mediaId)))[0]!;
      expect(asset.visibility).toBe('private');
      expect(asset.r2Key).toBe('approved/private/2026/01/vis-test.webp');
      expect(h.storage.hasObject(publicKey)).toBe(false);
      expect(h.storage.hasObject('approved/private/2026/01/vis-test.webp')).toBe(true);
    });
  });

  describe('作者删除帖子', () => {
    it('非作者不能删除（403）', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '删除越权帖');
      const res = await h.json('/api/post', {
        method: 'DELETE',
        cookie: bobCookie,
        ip: '203.0.113.22',
        body: { id: postId },
      });
      expect(res.status).toBe(403);
    });

    it('作者删除后详情 404、评论一并下架、置顶记录清除、重复删除幂等', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '待删除帖');
      await createComment(bobCookie, '203.0.113.22', postId, '将被下架的评论');
      await h.db.insert(pinnedItems).values({
        id: 'pin_test_1',
        targetType: 'post',
        targetId: postId,
        pinnedBy: aliceId,
      });

      const del = await h.json<{ deleted: boolean }>('/api/post', {
        method: 'DELETE',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId },
      });
      expect(del.status).toBe(200);
      expect(del.body.data!.deleted).toBe(true);

      const detail = await h.json(`/api/post?id=${postId}`, { cookie: aliceCookie, ip: '203.0.113.21' });
      expect(detail.status).toBe(404);

      const rootRow = (await h.db.select().from(posts).where(eq(posts.id, postId)))[0]!;
      expect(rootRow.isDeleted).toBe(true);

      const commentRows = await h.db.select().from(posts).where(eq(posts.parentId, postId));
      expect(commentRows.length).toBe(1);
      expect(commentRows[0]!.isDeleted).toBe(true);

      const pins = await h.db.select().from(pinnedItems).where(eq(pinnedItems.targetId, postId));
      expect(pins).toHaveLength(0);

      const again = await h.json<{ alreadyDeleted?: boolean }>('/api/post', {
        method: 'DELETE',
        cookie: aliceCookie,
        ip: '203.0.113.21',
        body: { id: postId },
      });
      expect(again.status).toBe(200);
      expect(again.body.data!.alreadyDeleted).toBe(true);
    });
  });

  describe('管理员强制隐藏并送复审', () => {
    it('普通用户不能执行隐藏（403）', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '隐藏越权帖');
      const res = await h.json('/api/admin/post-status', {
        cookie: bobCookie,
        ip: '203.0.113.22',
        body: { id: postId, action: 'hide' },
      });
      expect(res.status).toBe(403);
    });

    it('管理员隐藏后前台不可见、进入复审队列、作者仍可见并收到通知', async () => {
      const postId = await createPost(aliceCookie, '203.0.113.21', '待隐藏帖');

      const hide = await h.json<{ status: string; updated: boolean }>('/api/admin/post-status', {
        cookie: adminCookie,
        body: { id: postId, action: 'hide', reason: '涉嫌违规，先隐藏复审' },
      });
      expect(hide.status).toBe(200);
      expect(hide.body.data!.updated).toBe(true);
      expect(hide.body.data!.status).toBe('pending');

      const row = (await h.db.select().from(posts).where(eq(posts.id, postId)))[0]!;
      expect(row.status).toBe('pending');
      expect(row.reviewReason).toContain('隐藏');

      const bobDetail = await h.json(`/api/post?id=${postId}`, { cookie: bobCookie, ip: '203.0.113.22' });
      expect(bobDetail.status).toBe(404);

      const feed = await h.json<{ items: Array<{ id: string }> }>('/api/post?limit=50', {
        cookie: bobCookie,
        ip: '203.0.113.22',
      });
      expect(feed.body.data!.items.some((p) => p.id === postId)).toBe(false);

      const queue = await h.json<{ items: Array<{ id: string; status: string }> }>(
        '/api/admin/review-queue?status=pending&limit=50',
        { cookie: adminCookie },
      );
      expect(queue.status).toBe(200);
      expect(queue.body.data!.items.some((i) => i.id === postId)).toBe(true);

      const authorDetail = await h.json<{ post: { status: string } }>(`/api/post?id=${postId}`, {
        cookie: aliceCookie,
        ip: '203.0.113.21',
      });
      expect(authorDetail.status).toBe(200);
      expect(authorDetail.body.data!.post.status).toBe('pending');

      const notifs = await h.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, aliceId), eq(notifications.link, `/post/${postId}`)));
      expect(notifs.some((n) => n.title.includes('隐藏'))).toBe(true);
    });
  });
});
