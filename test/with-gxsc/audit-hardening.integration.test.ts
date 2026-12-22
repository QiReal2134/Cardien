import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import journal from '../../drizzle/meta/_journal.json';
import { and, eq, sql } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, extractRows, type PgliteDbHandle } from '@server/db/client';
import {
  blocks,
  chatMessages,
  customTitles,
  forbiddenWords,
  mediaAssets,
  notifications,
  posts,
  sessions,
  userCustomTitles,
  users,
} from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import {
  ADMIN_CAPABILITY_PERMS,
  ADMIN_PERMISSIONS,
  ALL_PERMISSIONS,
  DEFAULT_USER_PERMISSIONS,
  PERM,
  hasPerm,
  parsePerm,
} from '@shared/permissions';
import { parseEnvContent, reconcileBaselineMigrations } from '../../scripts/migrate-runtime';
import {
  assertSafeLegacyMediaUrl,
  assertSafeLegacyMediaUrlWithDns,
  isPrivateOrReservedIp,
} from '../../scripts/migrate-from-v1';

const ORIGIN = 'https://audit.school.test';
const SETUP_TOKEN = 'a'.repeat(48);

describe('Wave 2 Audit Hardening Regression Suite (AUD-007 ~ AUD-048)', () => {
  let handle: PgliteDbHandle;
  let storage: MemoryStorageService;
  let app: ReturnType<typeof createApp>;
  let clockMs = Date.now();

  let ownerCookie = '';
  let adminCookie = '';
  let aliceCookie = '';
  let bobCookie = '';
  let charlieCookie = '';
  let daveCookie = '';

  const ownerId = 'aud_owner_1';
  const adminId = 'aud_admin_1';
  const aliceId = 'aud_alice';
  const bobId = 'aud_bob';
  const charlieId = 'aud_charlie';
  const daveId = 'aud_dave';

  async function addUser(opts: {
    id: string;
    username: string;
    name: string;
    phone?: string;
    role?: 'user' | 'admin' | 'super_admin';
    permissions?: bigint;
    specialTitle?: string | null;
  }) {
    await handle.db.insert(users).values({
      id: opts.id,
      username: opts.username,
      name: opts.name,
      phone: opts.phone ?? null,
      passwordHash: 'unused',
      role: opts.role ?? 'user',
      permissions: opts.permissions ?? DEFAULT_USER_PERMISSIONS,
      specialTitle: opts.specialTitle ?? null,
      level: 3,
      exp: 200,
    });
    const token = randomToken();
    await handle.db.insert(sessions).values({
      id: randomId('s'),
      tokenHash: sha256Hex(token),
      userId: opts.id,
      expiresAt: new Date(clockMs + 86_400_000),
      createdAt: new Date(clockMs),
    });
    return `cardien_session=${token}`;
  }

  async function req(
    path: string,
    opts: {
      method?: string;
      cookie?: string;
      body?: unknown;
      ip?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = {
      'EO-Connecting-IP': opts.ip ?? '203.0.113.55',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(method !== 'GET' && method !== 'HEAD'
        ? { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }
        : {}),
      ...(opts.headers ?? {}),
    };
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body };
  }

  beforeAll(async () => {
    handle = await createPgliteDb({ applySchema: true });
    storage = new MemoryStorageService();
    app = createApp({
      db: handle.db,
      storage,
      kv: new MemoryKvStore({ now: () => clockMs }),
      now: () => clockMs,
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 5000,
      },
    });

    const init = await req('/api/setup/initialize', {
      method: 'POST',
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        siteName: '审计回归测试墙',
        preset: 'legacy',
        adminUsername: 'root_init',
        adminPassword: 'OwnerPwd123!',
        loginWall: 'none',
      },
    });
    expect(init.status).toBe(200);

    // 移除初始化的第二个 super_admin 以便单独测试单站长自锁防护；或直接复用 ownerId
    ownerCookie = await addUser({
      id: ownerId,
      username: 'aud_owner',
      name: '站长一号',
      role: 'super_admin',
      permissions: ALL_PERMISSIONS,
      specialTitle: 'dev',
    });
    adminCookie = await addUser({
      id: adminId,
      username: 'aud_admin',
      name: '管理员一号',
      role: 'admin',
      permissions: ADMIN_PERMISSIONS | PERM.PIN_POST,
      specialTitle: 'Admin',
    });
    aliceCookie = await addUser({
      id: aliceId,
      username: 'aud_alice',
      name: '爱丽丝',
      phone: '13911112222',
    });
    bobCookie = await addUser({
      id: bobId,
      username: 'aud_bob',
      name: '鲍勃',
      phone: '13933334444',
    });
    charlieCookie = await addUser({
      id: charlieId,
      username: 'aud_charlie',
      name: '查理',
    });
    daveCookie = await addUser({
      id: daveId,
      username: 'aud_dave',
      name: '戴夫',
    });

    await handle.db.insert(blocks).values({
      id: 'b_aud_pub',
      slug: 'aud-pub',
      name: '综合广场',
      description: '',
      isAnonymous: false,
      isPrivate: false,
      sortOrder: 1,
    });

    await handle.db.insert(forbiddenWords).values([
      { id: 'fw_aud_block', word: '绝对违禁词', category: 'spam', action: 'block', isEnabled: true },
      { id: 'fw_aud_review', word: '待审关键词', category: 'sensitive', action: 'review', isEnabled: true },
    ]);
  }, 60_000);

  afterAll(async () => {
    await handle?.close();
  });

  it('AUD-008 & AUD-029: role demotion unconditionally strips ADMIN_CAPABILITY_PERMS + PIN_POST + Admin/dev title; promotion grants ADMIN_PERMISSIONS', async () => {
    const tempAdminId = 'aud_demote_target';
    await addUser({
      id: tempAdminId,
      username: 'aud_demote',
      name: '待降级管理',
      role: 'admin',
      permissions: ADMIN_PERMISSIONS | PERM.PIN_POST,
      specialTitle: 'Admin',
    });

    // 即使客户端把旧权限位一起传回，降级为 user 仍必须彻底剥离管理位与 Admin 称号
    const demote = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        id: tempAdminId,
        role: 'user',
        permissions: (ADMIN_PERMISSIONS | PERM.PIN_POST).toString(),
      },
    });
    expect(demote.status).toBe(200);
    const [afterDemote] = await handle.db.select().from(users).where(eq(users.id, tempAdminId));
    expect(afterDemote.role).toBe('user');
    expect(afterDemote.specialTitle).toBeNull();
    expect(parsePerm(afterDemote.permissions) & ADMIN_CAPABILITY_PERMS).toBe(0n);
    expect(hasPerm(afterDemote.permissions, PERM.PIN_POST)).toBe(false);

    // 提拔为 admin 且未显式传 permissions 时自动补齐 ADMIN_PERMISSIONS
    const promote = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: tempAdminId, role: 'admin' },
    });
    expect(promote.status).toBe(200);
    const [afterPromote] = await handle.db.select().from(users).where(eq(users.id, tempAdminId));
    expect(afterPromote.role).toBe('admin');
    expect(hasPerm(afterPromote.permissions, PERM.ACCESS_ADMIN)).toBe(true);
    expect(hasPerm(afterPromote.permissions, PERM.MODERATE_POST)).toBe(true);
    expect(hasPerm(afterPromote.permissions, PERM.MANAGE_USER)).toBe(true);

    // AUD-029: 站长不能移除自身的 MANAGE_CONFIG / MANAGE_USER 等核心管理位
    const selfStrip = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        id: ownerId,
        permissions: (DEFAULT_USER_PERMISSIONS | PERM.ACCESS_ADMIN).toString(),
      },
    });
    expect(selfStrip.status).toBe(400);
  });

  it('AUD-011: blocks cross-user public media attach (403) and prevents PATCH /api/post from privatizing another user or shared media', async () => {
    const mediaId = 'med_aud_alice_1';
    const quarantineKey = 'quarantine/2026/12/med_aud_alice_1.png';
    await storage.putObjectBytes(
      quarantineKey,
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]),
      'image/png',
    );
    const promoted = await storage.promoteFromQuarantine(quarantineKey, 'public', 'image/png');
    const pubKey = promoted.key;
    await handle.db.insert(mediaAssets).values({
      id: mediaId,
      uploaderId: aliceId,
      r2Key: pubKey,
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
      sizeBytes: 12,
      visibility: 'public',
      status: 'approved',
    });

    // Bob 尝试盗用 Alice 的公开图片发帖 -> 403 FORBIDDEN
    const steal = await req('/api/post', {
      cookie: bobCookie,
      body: {
        blockId: 'b_aud_pub',
        title: '盗图测试',
        content: '尝试绑定他人图片',
        mediaIds: [mediaId],
      },
    });
    expect(steal.status).toBe(403);

    // Alice 自己发两篇公开帖引用同一图片，把第一篇改为私密时不得破坏第二篇公开帖的图片可见性
    const p1 = await req('/api/post', {
      cookie: aliceCookie,
      body: { blockId: 'b_aud_pub', title: '共享图1', content: '公开帖1', mediaIds: [mediaId] },
    });
    const p2 = await req('/api/post', {
      cookie: aliceCookie,
      body: { blockId: 'b_aud_pub', title: '共享图2', content: '公开帖2', mediaIds: [mediaId] },
    });
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);

    const priv1 = await req('/api/post', {
      method: 'PATCH',
      cookie: aliceCookie,
      body: { id: p1.body.data.post.id, visibility: 'private' },
    });
    expect(priv1.status).toBe(200);
    const [assetAfter] = await handle.db.select().from(mediaAssets).where(eq(mediaAssets.id, mediaId));
    expect(assetAfter.visibility).toBe('public');
    expect(assetAfter.r2Key).toBe(pubKey);
  });

  it('AUD-012: disables non-admin phone lookup in DMs & selected-visibility posts and returns allowedCount instead of allowedUserIds', async () => {
    // 普通用户不能通过手机号向 Bob 发私信
    const dmByPhone = await req('/api/messages', {
      cookie: aliceCookie,
      body: { toAccount: '13933334444', content: '通过手机号找你' },
    });
    expect(dmByPhone.status).toBe(404);

    // 普通用户创建帖子并尝试通过手机号设置指定可见 -> 400
    const post = await req('/api/post', {
      cookie: aliceCookie,
      body: { blockId: 'b_aud_pub', title: '可见性测试', content: '正文内容测试' },
    });
    expect(post.status).toBe(200);
    const postId = post.body.data.post.id;

    const patchByPhone = await req('/api/post', {
      method: 'PATCH',
      cookie: aliceCookie,
      body: { id: postId, visibility: 'selected', allowedUserIds: ['13933334444'] },
    });
    expect(patchByPhone.status).toBe(400);

    // 通过用户名设置指定可见应成功，且响应返回 allowedCount 而非原始 allowedUserIds
    const patchByHandle = await req('/api/post', {
      method: 'PATCH',
      cookie: aliceCookie,
      body: { id: postId, visibility: 'selected', allowedUserIds: ['aud_bob'] },
    });
    expect(patchByHandle.status).toBe(200);
    expect(patchByHandle.body.data.allowedCount).toBe(1);
    expect(patchByHandle.body.data.allowedUserIds).toBeUndefined();
  });

  it('AUD-013 & AUD-020: pending reply suppresses notification until admin approval, and review-queue exposes comment targetType/parentId/authorNickname', async () => {
    const rootPost = await req('/api/post', {
      cookie: aliceCookie,
      body: { blockId: 'b_aud_pub', title: '待审回复母帖', content: '母帖内容' },
    });
    expect(rootPost.status).toBe(200);
    const rootId = rootPost.body.data.post.id;
    await handle.db.update(posts).set({ status: 'published' }).where(eq(posts.id, rootId));

    // Bob 匿名发表含「待审关键词」的评论 -> 进入 pending，此时 Alice 不应提前收到通知
    const pendingComment = await req('/api/post/comments', {
      cookie: bobCookie,
      body: {
        postId: rootId,
        content: '这是一条包含待审关键词的回复',
        isAnonymous: true,
      },
    });
    expect(pendingComment.status).toBe(200);
    const commentId = pendingComment.body.data.comment.id;
    expect(pendingComment.body.data.comment.status).toBe('pending');

    const notifBefore = await handle.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, aliceId), eq(notifications.link, `/post/${rootId}`)));
    expect(notifBefore).toHaveLength(0);

    // AUD-020: /api/admin/review-queue 正确返回 targetType='comment'、parentId，且仅站长可见匿名真实 authorNickname
    const queue = await req('/api/admin/review-queue?status=pending', { cookie: adminCookie });
    expect(queue.status).toBe(200);
    const qItem = queue.body.data.items.find((x: any) => x.id === commentId);
    expect(qItem).toBeTruthy();
    expect(qItem.targetType).toBe('comment');
    expect(qItem.parentId).toBe(rootId);
    expect(qItem.authorNickname).toBeNull();

    const ownerQueue = await req('/api/admin/review-queue?status=pending', { cookie: ownerCookie });
    expect(ownerQueue.status).toBe(200);
    const ownerItem = ownerQueue.body.data.items.find((x: any) => x.id === commentId);
    expect(ownerItem?.authorNickname).toBe('鲍勃');

    // 管理员放行后补发 reply 通知给 Alice
    const approve = await req('/api/admin/post-status', {
      method: 'POST',
      cookie: adminCookie,
      body: { id: commentId, action: 'approve' },
    });
    expect(approve.status).toBe(200);

    const notifAfter = await handle.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, aliceId), eq(notifications.link, `/post/${rootId}`)));
    expect(notifAfter).toHaveLength(1);
    expect(notifAfter[0].type).toBe('reply');
  });

  it('AUD-014: moderates pollOptions against campus patterns & forbidden words', async () => {
    const res = await req('/api/post', {
      cookie: aliceCookie,
      body: {
        blockId: 'b_aud_pub',
        title: '校园日常投票',
        content: '大家投一票吧',
        pollQuestion: '你选哪个？',
        pollOptions: ['正常选项A', '刷单兼职日结联系13800138000'],
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.post.status).toBe('pending');
  });

  it('AUD-015, AUD-016, AUD-040, AUD-048: rejects self-report (400), protects official chat messages from auto-recall, and sets recalled_at on chat auto-recall', async () => {
    // 1. 禁止自举报
    const myPost = await req('/api/post', {
      cookie: aliceCookie,
      body: { blockId: 'b_aud_pub', title: '自举报测试', content: '我的正常帖子' },
    });
    expect(myPost.status).toBe(200);
    const selfReport = await req('/api/report', {
      cookie: aliceCookie,
      body: { targetType: 'post', targetId: myPost.body.data.post.id, reasonCode: 'spam' },
    });
    expect(selfReport.status).toBe(400);

    // 2. 官方管理员聊天消息不会被 3 名普通用户举报自动撤回
    const adminMsgId = 'chat_aud_admin_1';
    await handle.db.insert(chatMessages).values({
      id: adminMsgId,
      roomId: 'public',
      authorId: adminId,
      content: '管理员公告消息',
      moderationStatus: 'approved',
      isDeleted: false,
      createdAt: new Date(clockMs),
    });

    for (const [idx, cookie] of [aliceCookie, bobCookie, charlieCookie].entries()) {
      const rep = await req('/api/report', {
        cookie,
        ip: `203.0.113.${60 + idx}`,
        body: { targetType: 'chat_message', targetId: adminMsgId, reasonCode: 'spam' },
      });
      expect(rep.status).toBe(200);
      expect(rep.body.data.autoFolded).toBe(false);
    }
    const [adminMsgRow] = await handle.db.select().from(chatMessages).where(eq(chatMessages.id, adminMsgId));
    expect(adminMsgRow.isDeleted).toBe(false);

    // 3. 普通用户聊天消息达到 3 人举报后自动撤回，且写入 recalled_at（AUD-040）
    const userMsgId = 'chat_aud_user_1';
    const oldCreatedAt = new Date(clockMs - 3_600_000);
    await handle.db.insert(chatMessages).values({
      id: userMsgId,
      roomId: 'public',
      authorId: aliceId,
      content: '普通用户聊天消息',
      moderationStatus: 'approved',
      isDeleted: false,
      createdAt: oldCreatedAt,
    });
    for (const [idx, cookie] of [bobCookie, charlieCookie, daveCookie].entries()) {
      const rep = await req('/api/report', {
        cookie,
        ip: `203.0.113.${70 + idx}`,
        body: { targetType: 'chat_message', targetId: userMsgId, reasonCode: 'abuse' },
      });
      expect(rep.status).toBe(200);
      if (idx === 2) expect(rep.body.data.autoFolded).toBe(true);
    }
    const [userMsgRow] = await handle.db.select().from(chatMessages).where(eq(chatMessages.id, userMsgId));
    expect(userMsgRow.isDeleted).toBe(true);
    expect(userMsgRow.recalledAt).toBeTruthy();
  });

  it('AUD-018, AUD-027, AUD-042: custom titles CRUD + admin holder protection + /api/recommend exposes authorCustomTitles/authorRole/viewCount + root_comment_id preserves nested replies', async () => {
    // 1. 站长创建称号并授予管理员与普通用户
    const createdTitle = await req('/api/admin/titles', {
      cookie: ownerCookie,
      body: { name: '校园之星', color: '#0052D9' },
    });
    expect(createdTitle.status).toBe(201);
    const titleId = createdTitle.body.data.id;

    const grant = await req('/api/admin/titles/grant', {
      cookie: ownerCookie,
      body: { titleId, userIds: [ownerId, aliceId] },
    });
    expect(grant.status).toBe(200);

    // AUD-027: 普通管理员不能修改或删除已授予站长/管理员的称号 -> 403
    const patchByAdmin = await req('/api/admin/titles', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: titleId, name: '被篡改称号', color: '#C93E37' },
    });
    expect(patchByAdmin.status).toBe(403);

    const delByAdmin = await req('/api/admin/titles', {
      method: 'DELETE',
      cookie: adminCookie,
      body: { id: titleId },
    });
    expect(delByAdmin.status).toBe(403);

    // AUD-018: GET /api/recommend 顶层暴露 authorCustomTitles、authorRole、viewCount
    const ownerPost = await req('/api/post', {
      cookie: ownerCookie,
      body: { blockId: 'b_aud_pub', title: '站长推荐帖', content: '用于校验 recommend DTO 字段' },
    });
    expect(ownerPost.status).toBe(200);
    const recPostId = ownerPost.body.data.post.id;
    await handle.db.update(posts).set({ status: 'published', viewCount: 42 }).where(eq(posts.id, recPostId));

    const rec = await req('/api/recommend?limit=20', { cookie: aliceCookie });
    expect(rec.status).toBe(200);
    const item = rec.body.data.items.find((p: any) => p.id === recPostId);
    expect(item).toBeTruthy();
    expect(item.authorRole).toBe('super_admin');
    expect(item.viewCount).toBe(42);
    expect(item.authorCustomTitles).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: titleId, name: '校园之星', color: '#0052D9' })]),
    );

    // AUD-042: 多级回复记录 root_comment_id，且中间回复被删除后子回复仍归属根评论不丢失
    const rootCmt = await req('/api/post/comments', {
      cookie: aliceCookie,
      body: { postId: recPostId, content: '一级评论' },
    });
    expect(rootCmt.status).toBe(200);
    const c1 = rootCmt.body.data.comment.id;
    await handle.db.update(posts).set({ status: 'published' }).where(eq(posts.id, c1));
    clockMs += 1000;

    const r1 = await req('/api/post/comments', {
      cookie: bobCookie,
      body: { postId: recPostId, replyToId: c1, content: '二级回复' },
    });
    expect(r1.status).toBe(200);
    const c2 = r1.body.data.comment.id;
    await handle.db.update(posts).set({ status: 'published' }).where(eq(posts.id, c2));
    clockMs += 1000;

    const r2 = await req('/api/post/comments', {
      cookie: charlieCookie,
      body: { postId: recPostId, replyToId: c2, content: '三级回复' },
    });
    expect(r2.status).toBe(200);
    const c3 = r2.body.data.comment.id;
    await handle.db.update(posts).set({ status: 'published' }).where(eq(posts.id, c3));

    const [c3Row] = await handle.db.select().from(posts).where(eq(posts.id, c3));
    expect(c3Row.rootCommentId).toBe(c1);

    // 软删除中间的 c2 后，c3 依然出现在 c1 的 replies 中
    await handle.db.update(posts).set({ isDeleted: true }).where(eq(posts.id, c2));
    const commentsRes = await req(`/api/post/comments?postId=${recPostId}`, { cookie: aliceCookie });
    expect(commentsRes.status).toBe(200);
    const rootEntry = commentsRes.body.data.items.find((x: any) => x.id === c1);
    expect(rootEntry).toBeTruthy();
    expect(rootEntry.replies.some((x: any) => x.id === c3)).toBe(true);

    // 清理称号表防止影响其他断言
    await handle.db.delete(userCustomTitles).where(eq(userCustomTitles.titleId, titleId));
    await handle.db.delete(customTitles).where(eq(customTitles.id, titleId));
  });

  it('AUD-028: @handle rename blocks reserved/Traditional/forbidden handles and enforces 30-day cooldown', async () => {
    // 1. 繁体保留词「管理員」应被拦截
    const reserved = await req('/api/auth/profile', {
      cookie: daveCookie,
      body: { username: '管理員' },
    });
    expect(reserved.status).toBe(400);

    // 2. 违禁词作为 @handle 应被拦截
    const forbidden = await req('/api/auth/profile', {
      cookie: daveCookie,
      body: { username: '绝对违禁词' },
    });
    expect(forbidden.status).toBe(400);

    // 3. 合法改名成功，紧接着在 30 天内再次改名应返回 429 冷却限制
    const okRename = await req('/api/auth/profile', {
      cookie: daveCookie,
      body: { username: 'dave_new_handle' },
    });
    expect(okRename.status).toBe(200);

    const tooSoon = await req('/api/auth/profile', {
      cookie: daveCookie,
      body: { username: 'dave_second_try' },
    });
    expect(tooSoon.status).toBe(429);
  });

  it('AUD-007, AUD-031, AUD-033: migrate-runtime parseEnvContent & reconcileBaselineMigrations, and migrate-from-v1 SSRF/DNS guards', async () => {
    // 1. AUD-031: 安全键值解析不展开 $VAR / 反引号，正确处理引号与注释
    const envParsed = parseEnvContent(`
      # comment line
      DATABASE_URL="postgresql://cardien:p$ss\`word@127.0.0.1:5432/cardien"
      export SMS_WEBHOOK_TOKEN='tok#123;rm -rf /'
      EMPTY_VAL=
    `);
    expect(envParsed.DATABASE_URL).toBe('postgresql://cardien:p$ss`word@127.0.0.1:5432/cardien');
    expect(envParsed.SMS_WEBHOOK_TOKEN).toBe('tok#123;rm -rf /');
    expect(envParsed.EMPTY_VAL).toBe('');

    // 2. AUD-007: 对已由 applySchema 初始化的库校准 drizzle.__drizzle_migrations 基线（且二次执行幂等）
    const migDb = await createPgliteDb({ applySchema: true });
    try {
      const first = await reconcileBaselineMigrations(migDb.db);
      expect(first.baselined).toBe(journal.entries.length);
      expect(first.tags).toEqual(journal.entries.map(entry => entry.tag));
      expect(first.tags).toContain('0001_initial_pg');
      expect(first.tags).toContain('0011_audit_hardening');
      expect(first.tags).toContain('0017_audit_remediation');
      expect(first.tags).toContain('0018_reply_fk_set_null');
      expect(first.tags).toContain('0019_game_level_devil');
      expect(first.tags).toContain('0020_christmas');
      expect(first.tags).toContain('0021_tree_guests');
      expect(first.tags).toContain('0022_blog_platform_features');

      const second = await reconcileBaselineMigrations(migDb.db);
      expect(second.baselined).toBe(0);

      const rows = extractRows<{ cnt: number }>(
        await migDb.db.execute(sql`SELECT COUNT(*)::int AS cnt FROM "drizzle"."__drizzle_migrations"`),
      );
      expect(Number(rows[0]?.cnt)).toBe(first.baselined);
    } finally {
      await migDb.close();
    }

    // 3. AUD-033: IPv6 fc/fd 仅在 IPv6 地址判定（不误杀 fcdn.example.com），且 DNS 解析到内网 IP 被阻断
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe90::1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
    expect(() => assertSafeLegacyMediaUrl('https://fcdn.example.com/photo.png')).not.toThrow();
    expect(() => assertSafeLegacyMediaUrl('http://[fe80::1]/a.png')).toThrow();
    await expect(
      assertSafeLegacyMediaUrlWithDns('https://rebind.example.com/a.png', async () => [
        { address: '127.0.0.1' },
      ]),
    ).rejects.toThrow();
    await expect(
      assertSafeLegacyMediaUrlWithDns('https://fcdn.example.com/a.png', async () => [
        { address: '93.184.216.34' },
      ]),
    ).resolves.toBeInstanceOf(URL);
  });

  it('称号库独立权限位 + op 等级：仅 manageTitles 可用，且只能操作 op 更低的账号', async () => {
    /* 1. 仅有 MANAGE_USER（无 MANAGE_TITLE）的后台账号不得访问称号库 */
    const noTitleCapCookie = await addUser({
      id: 'aud_title_nocap',
      username: 'aud_title_nocap',
      name: '无称号权限',
      role: 'admin',
      permissions: ADMIN_PERMISSIONS & ~PERM.MANAGE_TITLE,
    });
    const deniedList = await req('/api/admin/titles', { cookie: noTitleCapCookie });
    expect(deniedList.status).toBe(403);

    /* 同级管理员（op 相同但不是自己）与二号站长，用于越权断言 */
    const peerAdminId = 'aud_peer_admin';
    await addUser({
      id: peerAdminId,
      username: 'aud_peer_admin',
      name: '同级管理员',
      role: 'admin',
      permissions: ADMIN_PERMISSIONS,
      specialTitle: 'Admin',
    });
    const secondOwnerId = 'aud_owner_2';
    await addUser({
      id: secondOwnerId,
      username: 'aud_owner_2',
      name: '站长二号',
      role: 'super_admin',
      permissions: ALL_PERMISSIONS,
      specialTitle: 'dev',
    });

    /* 2. 管理员可建称号，但授予同级管理员 / 站长必须 403 */
    const created = await req('/api/admin/titles', {
      cookie: adminCookie,
      body: { name: 'op测试称号', color: '#0052D9' },
    });
    expect(created.status).toBe(201);
    const titleId = created.body.data.id;

    const grantPeerAdmin = await req('/api/admin/titles/grant', {
      cookie: adminCookie,
      body: { titleId, userIds: [peerAdminId] },
    });
    expect(grantPeerAdmin.status).toBe(403);

    const grantOwner = await req('/api/admin/titles/grant', {
      cookie: adminCookie,
      body: { titleId, userIds: [ownerId] },
    });
    expect(grantOwner.status).toBe(403);

    /* 3. 授予 op 更低的普通用户放行 */
    const grantPlain = await req('/api/admin/titles/grant', {
      cookie: adminCookie,
      body: { titleId, userIds: [charlieId] },
    });
    expect(grantPlain.status).toBe(200);
    expect(grantPlain.body.data.granted).toBe(1);

    /* 4. 站长授予同级管理员（op 更低）放行；随后另一管理员不得再改删此称号 */
    const grantAdminByOwner = await req('/api/admin/titles/grant', {
      cookie: ownerCookie,
      body: { titleId, userIds: [peerAdminId] },
    });
    expect(grantAdminByOwner.status).toBe(200);

    const patchByAdmin = await req('/api/admin/titles', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: titleId, name: '越权改名' },
    });
    expect(patchByAdmin.status).toBe(403);

    const delByAdmin = await req('/api/admin/titles', {
      method: 'DELETE',
      cookie: adminCookie,
      body: { id: titleId },
    });
    expect(delByAdmin.status).toBe(403);

    /* 4b. 仅被 op 更低的普通用户持有时，管理员可正常改删 */
    const ownTitle = await req('/api/admin/titles', {
      cookie: adminCookie,
      body: { name: '仅普通用户持有', color: '#008858' },
    });
    expect(ownTitle.status).toBe(201);
    const ownTitleId = ownTitle.body.data.id;
    await req('/api/admin/titles/grant', {
      cookie: adminCookie,
      body: { titleId: ownTitleId, userIds: [daveId] },
    });
    const patchOwn = await req('/api/admin/titles', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: ownTitleId, name: '合法改名' },
    });
    expect(patchOwn.status).toBe(200);
    const delOwn = await req('/api/admin/titles', {
      method: 'DELETE',
      cookie: adminCookie,
      body: { id: ownTitleId },
    });
    expect(delOwn.status).toBe(200);

    /* 5. 用户管理同样受 op 约束：管理员不可改同级管理员 / 站长 */
    const patchPeerAdmin = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: peerAdminId, isBanned: true },
    });
    expect(patchPeerAdmin.status).toBe(403);

    const patchOwner = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: ownerId, isBanned: true },
    });
    expect(patchOwner.status).toBe(403);

    /* 6. 站长之间互不可改（同级拒绝） */
    const patchOtherOwner = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: secondOwnerId, isBanned: true },
    });
    expect(patchOtherOwner.status).toBe(403);

    /* 7. 管理员改 op 更低的普通用户仍然放行 */
    const patchPlain = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { id: charlieId, level: 4 },
    });
    expect(patchPlain.status).toBe(200);

    await handle.db.delete(userCustomTitles).where(eq(userCustomTitles.titleId, titleId));
    await handle.db.delete(customTitles).where(eq(customTitles.id, titleId));
  });
});
