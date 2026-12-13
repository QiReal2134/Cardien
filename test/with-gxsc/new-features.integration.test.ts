import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { auditLogs, notifications, posts } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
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

async function createHarness() {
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
    opts: { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.20' };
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
      preset: 'legacy',
      adminUsername: 'admin2024',
      adminPassword: 'AdminPwd123!',
      siteName: '新功能测试墙',
      loginWall: 'none',
    },
  });
  expect(setup.status).toBe(200);

  const login = await json<{ user: { id: string } }>('/api/auth/login', {
    body: { account: 'admin2024', password: 'AdminPwd123!' },
  });
  expect(login.status).toBe(200);
  const adminCookie = extractSessionCookie(login.res);
  const adminId = login.body.data!.user.id;

  const invite = await json<{ invite: { code: string } }>('/api/auth/invites', {
    cookie: adminCookie,
    body: { maxUses: 10 },
  });
  expect(invite.status).toBe(200);
  const inviteCode = invite.body.data!.invite.code;

  const blk = await json('/api/admin/blocks', {
    cookie: adminCookie,
    body: { slug: 'general', name: '综合', description: '', isAnonymous: false, isPrivate: false, sortOrder: 1 },
  });
  expect(blk.status).toBe(200);

  const cfg = await json('/api/admin/config', {
    method: 'PUT',
    cookie: adminCookie,
    body: { moderationMode: 'normal' },
  });
  expect(cfg.status).toBe(200);

  async function registerUser(phone: string, username: string, nickname: string, password = 'UserPwd123!') {
    const send = await json('/api/auth/sms/send', { body: { phone, purpose: 'register' } });
    expect(send.status).toBe(200);
    const code = smsCodes.get(phone)!;
    const reg = await json<{ user: { id: string; username: string } }>('/api/auth/register', {
      body: { phone, smsCode: code, username, nickname, password, inviteCode },
    });
    expect(reg.status).toBe(200);
    return {
      id: reg.body.data!.user.id,
      username: reg.body.data!.user.username,
      cookie: extractSessionCookie(reg.res),
    };
  }

  return {
    db: dbHandle.db,
    close: () => dbHandle.close(),
    json,
    adminCookie,
    adminId,
    smsCodes,
    registerUser,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
    nowMs: () => clockMs,
  };
}

describe('v2.9+ new features integration', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it('supports SMS self-service password reset without leaking unregistered phones', async () => {
    const alice = await h.registerUser('13800138001', 'alice_reset', 'Alice', 'OldPass123!');

    // Unregistered phone returns 200 without actually sending SMS
    const unknownSend = await h.json<{ sent: boolean }>('/api/auth/sms/send', {
      body: { phone: '13999999999', purpose: 'reset' },
    });
    expect(unknownSend.status).toBe(200);
    expect(unknownSend.body.data?.sent).toBe(true);
    expect(h.smsCodes.has('13999999999')).toBe(false);

    // Advance past resend cooldown and request reset code for Alice
    h.advanceMs(120_000);
    const sendReset = await h.json<{ sent: boolean }>('/api/auth/sms/send', {
      body: { phone: '13800138001', purpose: 'reset' },
    });
    expect(sendReset.status).toBe(200);
    const resetCode = h.smsCodes.get('13800138001')!;
    expect(resetCode).toMatch(/^\d{6}$/);

    // Wrong code fails
    const badReset = await h.json('/api/auth/reset-password', {
      body: { phone: '13800138001', code: '000000', newPassword: 'NewPass123!' },
    });
    expect(badReset.status).toBe(400);

    // Valid code resets password and invalidates existing sessions
    const okReset = await h.json<{ reset: boolean }>('/api/auth/reset-password', {
      body: { phone: '13800138001', code: resetCode, newPassword: 'NewPass123!' },
    });
    expect(okReset.status).toBe(200);
    expect(okReset.body.data?.reset).toBe(true);

    // Old session should be invalidated
    const sessionCheck = await h.json<{ user: unknown }>('/api/auth/get-session', {
      cookie: alice.cookie,
    });
    expect(sessionCheck.body.data?.user).toBeNull();

    // Old password fails, new password succeeds
    const oldLogin = await h.json('/api/auth/login', {
      body: { account: '13800138001', password: 'OldPass123!' },
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await h.json('/api/auth/login', {
      body: { account: '13800138001', password: 'NewPass123!' },
    });
    expect(newLogin.status).toBe(200);

    // Reusing same code fails
    const reuse = await h.json('/api/auth/reset-password', {
      body: { phone: '13800138001', code: resetCode, newPassword: 'Another123!' },
    });
    expect(reuse.status).toBe(400);
  });

  it('supports follow/unfollow, follow lists, and enriched user profile', async () => {
    const alice = await h.registerUser('13800138002', 'alice_f', 'Alice');
    const bob = await h.registerUser('13800138003', 'bob_f', 'Bob');

    // Create a public post for Bob
    const postRes = await h.json<{ id: string }>('/api/post', {
      cookie: bob.cookie,
      body: { title: 'Bob 的日常', content: '今天天气真不错', block: 'general' },
    });
    expect(postRes.status).toBe(200);

    // Prevent self-follow
    const selfFollow = await h.json('/api/follow', {
      cookie: alice.cookie,
      body: { targetId: alice.id },
    });
    expect(selfFollow.status).toBe(400);

    // Alice follows Bob
    const followRes = await h.json<{ following: boolean }>('/api/follow', {
      cookie: alice.cookie,
      body: { targetId: bob.id },
    });
    expect(followRes.status).toBe(200);
    expect(followRes.body.data?.following).toBe(true);

    // Notification created for Bob
    const ntfs = await h.db.select().from(notifications).where(eq(notifications.userId, bob.id));
    expect(ntfs.some((n) => n.type === 'follow' && n.actorId === alice.id)).toBe(true);

    // Profile hides username from non-admin viewers, while exposing follower/following counts, isFollowing, and recentPosts
    const profileRes = await h.json<{
      username?: string;
      followerCount: number;
      followingCount: number;
      isFollowing: boolean;
      recentPosts: Array<{ id: string }>;
    }>(`/api/user/profile?id=${bob.id}`, { cookie: alice.cookie });
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.data?.username).toBeUndefined();
    expect(profileRes.body.data?.followerCount).toBe(1);
    expect(profileRes.body.data?.followingCount).toBe(0);
    expect(profileRes.body.data?.isFollowing).toBe(true);
    expect(profileRes.body.data?.recentPosts.some((p) => p.id === postRes.body.data!.id)).toBe(true);

    // Self-profile still includes username
    const selfProfileRes = await h.json<{ username?: string }>(`/api/user/profile?id=${bob.id}`, {
      cookie: bob.cookie,
    });
    expect(selfProfileRes.status).toBe(200);
    expect(selfProfileRes.body.data?.username).toBe('bob_f');

    // GET /api/follows returns followers/following
    const listRes = await h.json<{
      followerCount: number;
      followingCount: number;
      followers: Array<{ id: string }>;
      following: Array<{ id: string }>;
    }>(`/api/follows?userId=${bob.id}`, { cookie: alice.cookie });
    expect(listRes.status).toBe(200);
    expect(listRes.body.data?.followerCount).toBe(1);
    expect(listRes.body.data?.followers.map((u) => u.id)).toContain(alice.id);

    // Unfollow via query param
    const unfollowRes = await h.json<{ following: boolean }>(`/api/follow?targetId=${bob.id}`, {
      method: 'DELETE',
      cookie: alice.cookie,
    });
    expect(unfollowRes.status).toBe(200);
    expect(unfollowRes.body.data?.following).toBe(false);

    const afterProfile = await h.json<{ followerCount: number; isFollowing: boolean }>(
      `/api/user/profile?id=${bob.id}`,
      { cookie: alice.cookie },
    );
    expect(afterProfile.body.data?.followerCount).toBe(0);
    expect(afterProfile.body.data?.isFollowing).toBe(false);
  });

  it('supports multi-select polls and poll expiration', async () => {
    const alice = await h.registerUser('13800138004', 'alice_poll', 'Alice');
    const bob = await h.registerUser('13800138005', 'bob_poll', 'Bob');

    const expiresAt = new Date(h.nowMs() + 3600_000).toISOString();
    const multiPollPost = await h.json<{ id: string }>('/api/post', {
      cookie: alice.cookie,
      body: {
        title: '周末活动投票',
        content: '可以多选',
        block: 'general',
        pollOptions: ['爬山', '桌游', '看电影'],
        pollMultiple: true,
        pollExpiresAt: expiresAt,
      },
    });
    expect(multiPollPost.status).toBe(200);
    const pollPostId = multiPollPost.body.data!.id;

    // Multi-select vote works
    const voteRes = await h.json<{ votedIndex: number; votedIndices: number[]; poll: { totalVotes: number } }>(
      '/api/vote/cast',
      {
        cookie: alice.cookie,
        body: { postId: pollPostId, optionIndices: [0, 2] },
      },
    );
    expect(voteRes.status).toBe(200);
    expect(voteRes.body.data?.votedIndices).toEqual([0, 2]);
    expect(voteRes.body.data?.poll.totalVotes).toBe(2);

    // GET /api/post reflects votedIndices
    const detail = await h.json<{ votedIndices: number[] }>(`/api/post?id=${pollPostId}`, {
      cookie: alice.cookie,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.data?.votedIndices).toEqual([0, 2]);

    // Advance past expiration -> Bob cannot vote
    h.advanceMs(3600_001);
    const expiredVote = await h.json('/api/vote/cast', {
      cookie: bob.cookie,
      body: { postId: pollPostId, optionIndex: 1 },
    });
    expect(expiredVote.status).toBe(400);

    // Single-select poll rejects multiple indices
    const singlePollPost = await h.json<{ id: string }>('/api/post', {
      cookie: alice.cookie,
      body: {
        title: '单选投票',
        content: '只能选一个',
        block: 'general',
        pollOptions: ['A', 'B'],
        pollMultiple: false,
      },
    });
    expect(singlePollPost.status).toBe(200);
    const badMulti = await h.json('/api/vote/cast', {
      cookie: bob.cookie,
      body: { postId: singlePollPost.body.data!.id, optionIndices: [0, 1] },
    });
    expect(badMulti.status).toBe(400);
  });

  it('supports author post editing with moderation and audit logging', async () => {
    const alice = await h.registerUser('13800138006', 'alice_edit', 'Alice');
    const bob = await h.registerUser('13800138007', 'bob_edit', 'Bob');

    const fwRes = await h.json('/api/admin/forbidden-words', {
      cookie: h.adminCookie,
      body: { word: '违禁词测试', category: 'abuse', action: 'block' },
    });
    expect(fwRes.status).toBe(200);

    const created = await h.json<{ id: string }>('/api/post', {
      cookie: alice.cookie,
      body: { title: '原标题', content: '原正文内容', block: 'general' },
    });
    expect(created.status).toBe(200);
    const postId = created.body.data!.id;

    // Non-author cannot edit
    const forbiddenEdit = await h.json('/api/post', {
      method: 'PATCH',
      cookie: bob.cookie,
      body: { id: postId, title: '越权修改' },
    });
    expect(forbiddenEdit.status).toBe(403);

    // Forbidden word blocks edit without overwriting post
    const blockedEdit = await h.json('/api/post', {
      method: 'PATCH',
      cookie: alice.cookie,
      body: { id: postId, content: '包含违禁词测试的正文' },
    });
    expect(blockedEdit.status).toBe(400);

    // Valid edit succeeds
    const okEdit = await h.json<{ title: string; content: string; status: string }>('/api/post', {
      method: 'PATCH',
      cookie: alice.cookie,
      body: { id: postId, title: '新标题', content: '更新后的正文内容' },
    });
    expect(okEdit.status).toBe(200);
    expect(okEdit.body.data?.title).toBe('新标题');
    expect(okEdit.body.data?.content).toBe('更新后的正文内容');
    expect(okEdit.body.data?.status).toBe('published');

    const [dbPost] = await h.db.select().from(posts).where(eq(posts.id, postId)).limit(1);
    expect(dbPost?.title).toBe('新标题');
    expect(dbPost?.content).toBe('更新后的正文内容');

    const audits = await h.db.select().from(auditLogs).where(eq(auditLogs.targetId, postId));
    expect(audits.some((a) => a.action === 'edit_post')).toBe(true);

    // Visibility-only PATCH continues to work
    const visEdit = await h.json<{ visibility: string }>('/api/post', {
      method: 'PATCH',
      cookie: alice.cookie,
      body: { id: postId, visibility: 'private' },
    });
    expect(visEdit.status).toBe(200);
    expect(visEdit.body.data?.visibility).toBe('private');
  });

  it('requires invite code for quiz access and allows owner to edit quiz title', async () => {
    const alice = await h.registerUser('13800138008', 'alice_quiz', 'Alice');
    const bob = await h.registerUser('13800138009', 'bob_quiz', 'Bob');

    const questions = Array.from({ length: 10 }, (_, i) => ({
      prompt: `Question ${i + 1}`,
      options: ['A', 'B'],
      correctIndex: 0,
    }));

    const created = await h.json<{ id: string; code: string; title: string }>('/api/toys/quiz', {
      cookie: alice.cookie,
      body: { title: 'Alice Original Quiz', questions },
    });
    expect(created.status).toBe(201);
    const quizId = created.body.data!.id;
    const quizCode = created.body.data!.code;

    // Owner sees own quiz in /api/toys/quizzes; non-owner & unauthenticated do not
    const ownerList = await h.json<{ quizzes: Array<{ id: string; code: string }> }>('/api/toys/quizzes', {
      cookie: alice.cookie,
    });
    expect(ownerList.status).toBe(200);
    expect(ownerList.body.data?.quizzes.some((q) => q.id === quizId && q.code === quizCode)).toBe(true);

    const bobList = await h.json<{ quizzes: Array<{ id: string }> }>('/api/toys/quizzes', {
      cookie: bob.cookie,
    });
    expect(bobList.status).toBe(200);
    expect(bobList.body.data?.quizzes.some((q) => q.id === quizId)).toBe(false);

    const anonList = await h.json<{ quizzes: Array<{ id: string }> }>('/api/toys/quizzes');
    expect(anonList.status).toBe(200);
    expect(anonList.body.data?.quizzes).toEqual([]);

    // Submitting via invite code updates leaderboard without leaking quizCode in /api/toys/quizzes
    const submitRes = await h.json<{ score: number }>('/api/toys/quiz/submit', {
      cookie: bob.cookie,
      body: { code: quizCode, answers: Array(10).fill(0) },
    });
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.data?.score).toBe(100);

    const lbList = await h.json<{ leaderboard: Array<Record<string, unknown>> }>('/api/toys/quizzes', {
      cookie: bob.cookie,
    });
    expect(lbList.status).toBe(200);
    expect(lbList.body.data?.leaderboard.length).toBeGreaterThan(0);
    expect(lbList.body.data?.leaderboard.every((row) => row.quizCode === undefined)).toBe(true);

    // GET /api/toys/quiz?code=... returns isOwner accurately
    const ownerGet = await h.json<{ isOwner: boolean; quiz: { title: string } }>(
      `/api/toys/quiz?code=${quizCode}`,
      { cookie: alice.cookie },
    );
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.data?.isOwner).toBe(true);

    const bobGet = await h.json<{ isOwner: boolean }>(`/api/toys/quiz?code=${quizCode}`, {
      cookie: bob.cookie,
    });
    expect(bobGet.status).toBe(200);
    expect(bobGet.body.data?.isOwner).toBe(false);

    // PATCH /api/toys/quiz/:id requires auth & ownership, checks forbidden words, and updates title
    const unauthPatch = await h.json(`/api/toys/quiz/${quizId}`, {
      method: 'PATCH',
      body: { title: 'Unauth' },
    });
    expect(unauthPatch.status).toBe(401);

    const bobPatch = await h.json(`/api/toys/quiz/${quizId}`, {
      method: 'PATCH',
      cookie: bob.cookie,
      body: { title: 'Hijacked Title' },
    });
    expect(bobPatch.status).toBe(403);

    const fwRes = await h.json('/api/admin/forbidden-words', {
      cookie: h.adminCookie,
      body: { word: '违禁词测试', category: 'abuse', action: 'block' },
    });
    expect(fwRes.status).toBe(200);

    const blockedPatch = await h.json(`/api/toys/quiz/${quizId}`, {
      method: 'PATCH',
      cookie: alice.cookie,
      body: { title: '包含违禁词测试的标题' },
    });
    expect(blockedPatch.status).toBe(400);

    const okPatch = await h.json<{ id: string; code: string; title: string }>(
      `/api/toys/quiz/${quizId}`,
      {
        method: 'PATCH',
        cookie: alice.cookie,
        body: { title: 'Alice Updated Quiz Title' },
      },
    );
    expect(okPatch.status).toBe(200);
    expect(okPatch.body.data?.title).toBe('Alice Updated Quiz Title');

    const afterGet = await h.json<{ quiz: { title: string } }>(`/api/toys/quiz?code=${quizCode}`, {
      cookie: bob.cookie,
    });
    expect(afterGet.status).toBe(200);
    expect(afterGet.body.data?.quiz.title).toBe('Alice Updated Quiz Title');
  });
});
