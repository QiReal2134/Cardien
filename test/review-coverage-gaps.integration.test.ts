import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import {
  blocks,
  forbiddenWords,
  notifications,
  posts,
  sessions,
  users,
  votes,
} from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPassword, randomId, randomToken, sha256Hex } from '@server/services/password';
import { validateHandleWithRules, validateNicknameWithRules } from '@server/services/profile';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'e'.repeat(48);

describe('Coverage gaps: backend routes & profile service', () => {
  let handle: PgliteDbHandle;
  let app: ReturnType<typeof createApp>;
  let ownerCookie = '';
  let adminCookie = '';
  let userCookie = '';
  let otherUserCookie = '';
  const ownerId = 'u_owner_cov';
  const adminId = 'u_admin_cov';
  const userId = 'u_user_cov';
  const otherUserId = 'u_other_cov';

  async function seedUser(
    id: string,
    username: string,
    name: string,
    role: 'super_admin' | 'admin' | 'user',
    permissions: bigint,
  ): Promise<string> {
    await handle.db.insert(users).values({
      id,
      username,
      name,
      passwordHash: await hashPassword('Password123!'),
      role,
      permissions,
      level: 3,
      exp: 100,
    });
    const token = randomToken();
    await handle.db.insert(sessions).values({
      id: randomId('s'),
      tokenHash: sha256Hex(token),
      userId: id,
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    });
    return `cardien_session=${token}`;
  }

  async function req(
    path: string,
    opts: { method?: string; cookie?: string; body?: unknown; ip?: string } = {},
  ) {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': opts.ip ?? '203.0.113.77',
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  beforeAll(async () => {
    handle = await createPgliteDb({ applySchema: true });
    app = createApp({
      db: handle.db,
      kv: new MemoryKvStore(),
      storage: new MemoryStorageService(),
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 1000,
      },
    });

    const init = await app.request(`${ORIGIN}/api/setup/initialize`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.77',
        'Content-Type': 'application/json',
        'x-setup-token': SETUP_TOKEN,
      },
      body: JSON.stringify({
        adminUsername: 'initowner',
        adminPassword: 'Password123!',
        loginWall: 'none',
      }),
    });
    expect(init.status).toBe(200);

    ownerCookie = await seedUser(ownerId, 'cov_owner', '站长甲', 'super_admin', ALL_PERMISSIONS);
    adminCookie = await seedUser(adminId, 'cov_admin', '管理员甲', 'admin', ADMIN_PERMISSIONS);
    userCookie = await seedUser(userId, 'cov_user', '同学甲', 'user', DEFAULT_USER_PERMISSIONS);
    otherUserCookie = await seedUser(otherUserId, 'cov_other', '同学乙', 'user', DEFAULT_USER_PERMISSIONS);
  });

  afterAll(async () => {
    await handle?.close?.();
  });

  it('POST & DELETE /api/recommend/pin enforces permissions, prevents duplicate pins, and unpins cleanly', async () => {
    const voteId = 'vote_cov_1';
    const blockId = 'blk_cov_1';
    const postId = '100001';

    await handle.db.insert(votes).values({
      id: voteId,
      title: '测试投票',
      optionsJson: ['选项A', '选项B'],
      authorId: ownerId,
    });
    await handle.db.insert(blocks).values({
      id: blockId,
      slug: 'cov-general',
      name: '综合',
      isPrivate: false,
      isAnonymous: false,
    });
    await handle.db.insert(posts).values({
      id: postId,
      authorId: userId,
      blockId,
      title: '置顶测试帖',
      content: '正文内容',
      visibility: 'public',
      status: 'published',
      isPinned: true,
    });

    // Unauthenticated & non-admin rejected
    expect((await req('/api/recommend/pin', { body: { targetType: 'vote', targetId: voteId } })).status).toBe(401);
    expect(
      (await req('/api/recommend/pin', { cookie: userCookie, body: { targetType: 'vote', targetId: voteId } })).status,
    ).toBe(403);

    // Past expiresAt rejected
    const pastRes = await req('/api/recommend/pin', {
      cookie: adminCookie,
      body: { targetType: 'vote', targetId: voteId, expiresAt: '2020-01-01T00:00:00.000Z' },
    });
    expect(pastRes.status).toBe(400);

    // Admin pins vote
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const pinRes = await req('/api/recommend/pin', {
      cookie: adminCookie,
      body: { targetType: 'vote', targetId: voteId, expiresAt: futureIso },
    });
    expect(pinRes.status).toBe(200);
    expect(pinRes.body.data.pinned).toBe(true);

    // Duplicate pin returns 409 ALREADY_PINNED
    const dupRes = await req('/api/recommend/pin', {
      cookie: adminCookie,
      body: { targetType: 'vote', targetId: voteId },
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('ALREADY_PINNED');

    // Non-admin cannot unpin vote or post
    expect(
      (await req(`/api/recommend/pin?targetType=vote&targetId=${voteId}`, { method: 'DELETE', cookie: userCookie }))
        .status,
    ).toBe(403);
    expect(
      (await req(`/api/recommend/pin?targetType=post&targetId=${postId}`, { method: 'DELETE', cookie: userCookie }))
        .status,
    ).toBe(404);

    // Admin unpins vote & post
    const unpinVote = await req(`/api/recommend/pin?targetType=vote&targetId=${voteId}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    expect(unpinVote.status).toBe(200);
    expect(unpinVote.body.data.pinned).toBe(false);

    const unpinPost = await req(`/api/recommend/pin?targetType=post&targetId=${postId}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    expect(unpinPost.status).toBe(200);
    expect(unpinPost.body.data.pinned).toBe(false);
  });

  it('POST /api/admin/titles/revoke revokes granted title and enforces op-level hierarchy', async () => {
    const createTitle = await req('/api/admin/titles', {
      cookie: ownerCookie,
      body: { name: '测试勋章', color: '#2563eb' },
    });
    expect(createTitle.status).toBe(201);
    const titleId = createTitle.body.data.id as string;

    // Grant to user and owner
    const grantRes = await req('/api/admin/titles/grant', {
      cookie: ownerCookie,
      body: { titleId, userIds: [userId, ownerId] },
    });
    expect(grantRes.status).toBe(200);

    // Unauth & normal user rejected
    expect((await req('/api/admin/titles/revoke', { body: { titleId, userIds: [userId] } })).status).toBe(401);
    expect(
      (await req('/api/admin/titles/revoke', { cookie: userCookie, body: { titleId, userIds: [userId] } })).status,
    ).toBe(403);

    // Admin cannot revoke from super_admin (op hierarchy)
    const opDenied = await req('/api/admin/titles/revoke', {
      cookie: adminCookie,
      body: { titleId, userIds: [ownerId] },
    });
    expect(opDenied.status).toBe(403);

    // Owner revokes from normal user
    const revokeRes = await req('/api/admin/titles/revoke', {
      cookie: ownerCookie,
      body: { titleId, userIds: [userId] },
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.data.revoked).toBeGreaterThanOrEqual(1);
  });

  it('POST /api/admin/forbidden-words/test evaluates AC rules and campus privacy patterns', async () => {
    const addWord = await req('/api/admin/forbidden-words', {
      cookie: adminCookie,
      body: { word: '违禁测试词', action: 'block', category: 'spam' },
    });
    expect(addWord.status).toBe(200);

    expect((await req('/api/admin/forbidden-words/test', { body: { content: 'hi' } })).status).toBe(401);
    expect(
      (await req('/api/admin/forbidden-words/test', { cookie: userCookie, body: { content: 'hi' } })).status,
    ).toBe(403);

    const hitRes = await req('/api/admin/forbidden-words/test', {
      cookie: adminCookie,
      body: { content: '这里包含违禁测试词' },
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.body.data.decision).toBe('block');
    expect(hitRes.body.data.matchedWords).toContain('违禁测试词');

    const privacyRes = await req('/api/admin/forbidden-words/test', {
      cookie: adminCookie,
      body: { content: '联系我 13812345678' },
    });
    expect(privacyRes.status).toBe(200);
    expect(privacyRes.body.data.decision).toBe('review');
    expect(privacyRes.body.data.privacyHits.length).toBeGreaterThan(0);
  });

  it('POST /api/notifications/read marks single or all own notifications read without affecting other users', async () => {
    await handle.db.insert(notifications).values([
      { id: 'n_cov_1', userId, type: 'dm', title: 'A', body: '1', isRead: false },
      { id: 'n_cov_2', userId, type: 'system', title: 'B', body: '2', isRead: false },
      { id: 'n_cov_other', userId: otherUserId, type: 'dm', title: 'C', body: '3', isRead: false },
    ]);

    expect((await req('/api/notifications/read', { body: {} })).status).toBe(401);

    // Mark single own notification read
    const single = await req('/api/notifications/read', { cookie: userCookie, body: { id: 'n_cov_1' } });
    expect(single.status).toBe(200);

    // Attempt to mark other user's notification read does not touch it
    await req('/api/notifications/read', { cookie: userCookie, body: { id: 'n_cov_other' } });
    const otherUnread = await req('/api/messages/unread', { cookie: otherUserCookie });
    expect(otherUnread.body.data.unreadNotifications).toBe(1);

    // Mark all own notifications read
    const allRes = await req('/api/notifications/read', { cookie: userCookie, body: {} });
    expect(allRes.status).toBe(200);
    const userUnread = await req('/api/messages/unread', { cookie: userCookie });
    expect(userUnread.body.data.unreadNotifications).toBe(0);
  });

  it('validateNicknameWithRules & validateHandleWithRules reject reserved names, phone numbers, and forbidden words', () => {
    const rules = [{ id: 'r1', word: '代考', action: 'block' as const, category: 'spam', enabled: true }];

    expect(validateNicknameWithRules('', rules).ok).toBe(false);
    expect(validateNicknameWithRules('a'.repeat(25), rules).ok).toBe(false);
    expect(validateNicknameWithRules('管 理 员', rules)).toMatchObject({ ok: false, code: 'RESERVED_NAME' });
    expect(validateNicknameWithRules('ａｄｍｉｎ', rules)).toMatchObject({ ok: false, code: 'RESERVED_NAME' });
    expect(validateNicknameWithRules('专业代考', rules)).toMatchObject({ ok: false, code: 'FORBIDDEN_WORD' });
    expect(validateNicknameWithRules('阳光少年', rules)).toEqual({ ok: true, name: '阳光少年' });

    expect(validateHandleWithRules('13812345678', rules)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(validateHandleWithRules('admin', rules)).toMatchObject({ ok: false, code: 'RESERVED_NAME' });
    expect(validateHandleWithRules('代考号', rules)).toMatchObject({ ok: false, code: 'FORBIDDEN_WORD' });
    expect(validateHandleWithRules('Good_User_1', rules)).toEqual({ ok: true, username: 'good_user_1' });
  });
});

describe('Coverage gaps: Pinia site & dm stores', () => {
  const storageMap = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => storageMap.clear(),
  };

  beforeEach(() => {
    storageMap.clear();
    setActivePinia(createPinia());
    vi.stubGlobal('window', {
      localStorage: localStorageStub,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal('document', { hidden: false, title: '' });
  });

  it('useSiteStore manages toasts (max 4), config merge, and clears unread when logged out', async () => {
    const { useSiteStore } = await import('@web/stores/site');
    const site = useSiteStore();

    for (let i = 1; i <= 5; i += 1) {
      site.notify(`msg-${i}`, 'info', 0);
    }
    expect(site.toasts).toHaveLength(4);
    expect(site.toasts[0]!.message).toBe('msg-2');
    site.dismissToast(site.toasts[0]!.id);
    expect(site.toasts).toHaveLength(3);

    site.applyConfig({ siteName: '三初测试墙' });
    expect(site.config.siteName).toBe('三初测试墙');

    site.syncUnreadCounts(3, 5);
    expect(site.unreadMessages).toBe(3);
    expect(site.unreadNotifications).toBe(5);
    await site.refreshUnread(true);
    expect(site.unreadMessages).toBe(0);
    expect(site.unreadNotifications).toBe(0);
  });

  it('useDmStore establishes baseline on first tick, pops fresh DMs on next tick, and rolls back markRead on error', async () => {
    const { api } = await import('@web/api/client');
    const { useAuthStore } = await import('@web/stores/auth');
    const { useSiteStore } = await import('@web/stores/site');
    const { useDmStore } = await import('@web/stores/dm');

    const auth = useAuthStore();
    auth.applySessionUser({
      id: 'u1',
      username: 'alice',
      name: 'Alice',
      role: 'user',
      level: 1,
      exp: 0,
      permissions: '0',
    } as any);

    const site = useSiteStore();
    const dm = useDmStore();

    const unreadSpy = vi
      .spyOn(api, 'getUnreadCounts')
      .mockResolvedValueOnce({ unreadMessages: 1, unreadNotifications: 1 })
      .mockResolvedValueOnce({ unreadMessages: 2, unreadNotifications: 2 });
    const listSpy = vi
      .spyOn(api, 'listNotifications')
      .mockResolvedValueOnce({
        items: [
          {
            id: 'n-old',
            type: 'dm',
            title: 'Bob 发来私信',
            body: 'old msg',
            link: '/messages?peer=u2',
            isRead: false,
            createdAt: '2026-12-10T10:00:00.000Z',
          },
        ],
      } as any)
      .mockResolvedValueOnce({
        items: [
          {
            id: 'n-old',
            type: 'dm',
            title: 'Bob 发来私信',
            body: 'old msg',
            link: '/messages?peer=u2',
            isRead: false,
            createdAt: '2026-12-10T10:00:00.000Z',
          },
          {
            id: 'n-new',
            type: 'dm',
            title: 'Carol 发来私信',
            body: 'hello!',
            link: '/messages?peer=u3',
            isRead: false,
            createdAt: '2026-12-10T10:05:00.000Z',
          },
        ],
      } as any);

    dm.start();
    await dm.tick();
    // First tick builds baseline only: no popup for pre-existing unread DM
    expect(dm.popups).toHaveLength(0);

    await dm.tick();
    expect(dm.popups).toHaveLength(1);
    expect(dm.popups[0]).toMatchObject({ id: 'n-new', peerId: 'u3', peerName: 'Carol', content: 'hello!' });

    // markRead rolls back unreadNotifications on failure
    site.unreadNotifications = 2;
    const markSpy = vi.spyOn(api, 'markNotificationsRead').mockRejectedValueOnce(new Error('network'));
    await dm.markRead('n-new');
    expect(site.unreadNotifications).toBe(2);

    dm.stop();
    expect(dm.running).toBe(false);
    expect(dm.popups).toHaveLength(0);

    unreadSpy.mockRestore();
    listSpy.mockRestore();
    markSpy.mockRestore();
  });
});
