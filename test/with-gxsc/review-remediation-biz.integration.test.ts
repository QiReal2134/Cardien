import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import {
  blocks,
  chatMessages,
  forbiddenWords,
  mediaAssets,
  moderationLogs,
  notifications,
  posts,
  toyChallenges,
  toyQuizzes,
  toyTransfers,
  users,
} from '@server/db/schema';
import { DEFAULT_CHAT_ROOM_ID } from '@shared/constants';
import { DEFAULT_USER_PERMISSIONS, PERM } from '@shared/permissions';
import { exportDatabaseBackup } from '@server/services/backup';
import { createKvStore, MemoryKvStore, type ExternalKvBinding } from '@server/services/cache-kv';
import { runModerationPipeline } from '@server/services/moderation/pipeline';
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

async function createHarness(opts: { fetchFn?: typeof fetch; envExtra?: Record<string, unknown> } = {}) {
  const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const kv = new MemoryKvStore({ now: () => clockMs });
  const storage = new MemoryStorageService();
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage,
    smsSender: { send: async () => ({}) },
    fetchFn: opts.fetchFn,
    now: () => clockMs,
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IP_RATE_LIMIT: 500,
      ...(opts.envExtra ?? {}),
    },
  });

  async function req(
    path: string,
    reqOpts: { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const method = reqOpts.method ?? (reqOpts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': reqOpts.ip ?? '203.0.113.20' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      if (!(reqOpts.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
      }
    }
    if (reqOpts.cookie) headers.Cookie = reqOpts.cookie;
    Object.assign(headers, reqOpts.headers ?? {});
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body:
        reqOpts.body === undefined
          ? undefined
          : reqOpts.body instanceof FormData
            ? reqOpts.body
            : JSON.stringify(reqOpts.body),
    });
  }

  async function initSite() {
    const res = await req('/api/setup/initialize', {
      body: {
        siteName: '三初校园墙',
        adminName: '站长',
        preset: 'legacy',
        adminUsername: 'admin01',
        adminPassword: 'Password123!',
        loginWall: 'none',
      },
      headers: { 'x-setup-token': SETUP_TOKEN },
    });
    expect(res.status).toBe(200);
    const loginRes = await req('/api/auth/login', {
      body: { account: 'admin01', password: 'Password123!' },
    });
    expect(loginRes.status).toBe(200);
    return extractSessionCookie(loginRes);
  }

  async function createUserAndLogin(params: {
    id: string;
    username: string;
    name: string;
    permissions?: bigint;
    isVerified?: boolean;
    isBanned?: boolean;
    bannedUntil?: Date | null;
  }) {
    await dbHandle.db.insert(users).values({
      id: params.id,
      username: params.username,
      name: params.name,
      passwordHash: await hashPassword('Password123!'),
      role: 'user',
      permissions: params.permissions ?? DEFAULT_USER_PERMISSIONS,
      isVerified: params.isVerified ?? false,
      isBanned: params.isBanned ?? false,
      bannedUntil: params.bannedUntil ?? null,
    });
    if (params.isBanned) return '';
    const loginRes = await req('/api/auth/login', {
      body: { account: params.username, password: 'Password123!' },
    });
    expect(loginRes.status).toBe(200);
    return extractSessionCookie(loginRes);
  }

  return {
    dbHandle,
    kv,
    storage,
    req,
    initSite,
    createUserAndLogin,
    getNowMs: () => clockMs,
    advanceMs: (ms: number) => {
      clockMs += ms;
    },
  };
}

describe('Review Remediation — Backend Business & Services (#9-1 through #9-7)', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dbHandle.close();
  });

  it('#9-1: authenticated /api/toys/transfer/file enforces per-user & global storage caps and blocks muted users', async () => {
    await h.initSite();
    const userCookie = await h.createUserAndLogin({
      id: 'usr_normal_1',
      username: 'normal1',
      name: '普通同学1',
    });
    const mutedCookie = await h.createUserAndLogin({
      id: 'usr_muted_1',
      username: 'muted1',
      name: '禁言同学1',
      permissions: PERM.ENTER_SITE,
    });

    const threeMb = new Uint8Array(3 * 1024 * 1024);

    // Muted user blocked (403)
    const mutedFd = new FormData();
    mutedFd.set('file', new File([threeMb], 'muted.bin', { type: 'application/octet-stream' }));
    const mutedRes = await h.req('/api/toys/transfer/file', { body: mutedFd, cookie: mutedCookie });
    expect(mutedRes.status).toBe(403);

    // Authenticated user per-user 50 MB cap enforced
    await h.kv.incrWithTtl('toy_transfer_user_bytes:usr_normal_1', 86_400, 48 * 1024 * 1024);
    const overUserFd = new FormData();
    overUserFd.set('file', new File([threeMb], 'over-user.bin', { type: 'application/octet-stream' }));
    const overUserRes = await h.req('/api/toys/transfer/file', { body: overUserFd, cookie: userCookie });
    expect(overUserRes.status).toBe(429);

    // Authenticated user global 200 MB cap enforced
    const user2Cookie = await h.createUserAndLogin({
      id: 'usr_normal_2',
      username: 'normal2',
      name: '普通同学2',
    });
    await h.dbHandle.db.insert(toyTransfers).values({
      id: 'tt_global_auth_fill',
      code: '777888',
      creatorId: 'usr_normal_1',
      fileName: 'big.bin',
      fileMime: 'application/octet-stream',
      fileSize: 198 * 1024 * 1024,
      expiresAt: new Date(h.getNowMs() + 600_000),
      createdAt: new Date(h.getNowMs()),
    });
    const overGlobalFd = new FormData();
    overGlobalFd.set('file', new File([threeMb], 'over-global.bin', { type: 'application/octet-stream' }));
    const overGlobalRes = await h.req('/api/toys/transfer/file', { body: overGlobalFd, cookie: user2Cookie });
    expect(overGlobalRes.status).toBe(429);
  });

  it('#9-2: toys write endpoints enforce mute permissions and persist/return replace-sanitized text', async () => {
    const ownerCookie = await h.initSite();
    const mutedCookie = await h.createUserAndLogin({
      id: 'usr_muted_toys',
      username: 'mutedtoys',
      name: '禁言玩具用户',
      permissions: PERM.ENTER_SITE,
    });

    await h.dbHandle.db.insert(forbiddenWords).values({
      id: 'fw_toys_rep',
      word: '坏词',
      action: 'replace',
      category: 'abuse',
      isEnabled: true,
    });

    const sampleQuestions = Array.from({ length: 10 }, (_, i) => ({
      prompt: i === 0 ? '包含坏词的题目' : `题目 ${i + 1}`,
      options: i === 0 ? ['坏词选项', '正常选项'] : ['A', 'B'],
      correctIndex: 0,
    }));

    // Muted user blocked on quiz & AMA creation
    const mutedQuizRes = await h.req('/api/toys/quiz', {
      cookie: mutedCookie,
      body: { title: '测试考验', questions: sampleQuestions },
    });
    expect(mutedQuizRes.status).toBe(403);

    const mutedAmaRes = await h.req('/api/toys/ama', {
      cookie: mutedCookie,
      body: { theme: '测试主题', description: '简介' },
    });
    expect(mutedAmaRes.status).toBe(403);

    // Owner creates quiz with replace word -> sanitized in response & DB
    const quizRes = await h.req('/api/toys/quiz', {
      cookie: ownerCookie,
      body: { title: '我的坏词考验', questions: sampleQuestions },
    });
    expect(quizRes.status).toBe(201);
    const quizEnv = (await quizRes.json()) as Envelope<{ id: string; code: string; title: string }>;
    expect(quizEnv.data!.title).toBe('我的***考验');

    const [quizRow] = await h.dbHandle.db
      .select()
      .from(toyQuizzes)
      .where(eq(toyQuizzes.id, quizEnv.data!.id))
      .limit(1);
    expect(quizRow!.title).toBe('我的***考验');
    expect(quizRow!.questionsJson[0]!.prompt).toBe('包含***的题目');
    expect(quizRow!.questionsJson[0]!.options[0]).toBe('***选项');

    // Owner creates AMA with replace word -> sanitized in response & DB
    const amaRes = await h.req('/api/toys/ama', {
      cookie: ownerCookie,
      body: { theme: '坏词主题', description: '带有坏词的简介' },
    });
    expect(amaRes.status).toBe(201);
    const amaEnv = (await amaRes.json()) as Envelope<{
      id: string;
      code: string;
      theme: string;
      description: string;
    }>;
    expect(amaEnv.data!.theme).toBe('***主题');
    expect(amaEnv.data!.description).toBe('带有***的简介');

    const [amaRow] = await h.dbHandle.db
      .select()
      .from(toyChallenges)
      .where(eq(toyChallenges.id, amaEnv.data!.id))
      .limit(1);
    expect(amaRow!.theme).toBe('***主题');
    expect(amaRow!.description).toBe('带有***的简介');

    // Ask question and answer with replace word -> response also returns sanitizedText
    const askRes = await h.req('/api/toys/ama/ask', {
      body: { code: amaEnv.data!.code, content: '你好吗？' },
    });
    expect(askRes.status).toBe(201);
    const qId = ((await askRes.json()) as Envelope<{ id: string }>).data!.id;

    const ansRes = await h.req('/api/toys/ama/answer', {
      cookie: ownerCookie,
      body: { questionId: qId, answer: '回复包含坏词' },
    });
    expect(ansRes.status).toBe(200);
    const ansEnv = (await ansRes.json()) as Envelope<{ answer: string }>;
    expect(ansEnv.data!.answer).toBe('回复包含***');

    // Muted user blocked on /ama/answer
    const mutedAnsRes = await h.req('/api/toys/ama/answer', {
      cookie: mutedCookie,
      body: { questionId: qId, answer: '禁言回复' },
    });
    expect(mutedAnsRes.status).toBe(403);
  });

  it('#9-3: ExternalKvStore + AtomicCounterKvStore bypasses L1 for counters and non-L1 prefixes', async () => {
    const backing = new Map<string, string>();
    let getCalls = 0;
    const binding: ExternalKvBinding = {
      async get(key) {
        getCalls += 1;
        return backing.get(key) ?? null;
      },
      async put(key, value) {
        backing.set(key, value);
      },
      async delete(key) {
        backing.delete(key);
      },
    };

    const kv = createKvStore(binding, { now: () => h.getNowMs() }, h.dbHandle.db);

    // feedback:dup:* must not cache null in L1
    expect(await kv.get('feedback:dup:abc')).toBeNull();
    backing.set('feedback:dup:abc', '1');
    expect(await kv.get('feedback:dup:abc')).toBe('1');

    // moderation:aliyun:* counter incremented via AtomicCounterKvStore must reflect remote updates
    expect(await kv.incrWithTtl('moderation:aliyun:text:2026-12-10', 86_400, 1)).toBe(1);
    // Simulate another instance incrementing the same key in remote KV
    backing.set(
      'moderation:aliyun:text:2026-12-10',
      JSON.stringify({ __kvCounter: 1, count: 10, expiresAt: h.getNowMs() + 86_400_000 })
    );
    expect(await kv.incrWithTtl('moderation:aliyun:text:2026-12-10', 86_400, 1)).toBe(11);

    // toy_transfer_ip_bytes:* must not be served from stale L1
    backing.set('toy_transfer_ip_bytes:1.2.3.4', '100');
    expect(await kv.get('toy_transfer_ip_bytes:1.2.3.4')).toBe('100');
    backing.set('toy_transfer_ip_bytes:1.2.3.4', '250');
    expect(await kv.get('toy_transfer_ip_bytes:1.2.3.4')).toBe('250');
    expect(getCalls).toBeGreaterThanOrEqual(4);
  });

  it('#9-4: users with expired timed bans are treated as active across posts, follows, messages, and chat', async () => {
    const viewerCookie = await h.initSite();
    const nowMs = h.getNowMs();
    const expiredUntil = new Date(nowMs - 60_000);
    const activeUntil = new Date(nowMs + 3600_000);

    // Expired timed-ban user (isBanned=true, bannedUntil in the past, never logged back in)
    await h.createUserAndLogin({
      id: 'usr_expired_ban',
      username: 'expiredban',
      name: '解封同学',
      isBanned: true,
      bannedUntil: expiredUntil,
    });
    // Still-banned user
    await h.createUserAndLogin({
      id: 'usr_active_ban',
      username: 'activeban',
      name: '封禁中同学',
      isBanned: true,
      bannedUntil: activeUntil,
    });

    const nowDate = new Date(nowMs);
    await h.dbHandle.db.insert(blocks).values({
      id: 'blk_ban_test',
      slug: 'ban-test',
      name: '封禁测试板块',
      description: '测试',
      isAnonymous: false,
      isPrivate: false,
      sortOrder: 1,
      createdAt: nowDate,
    });
    await h.dbHandle.db.insert(posts).values([
      {
        id: '100000000001',
        authorId: 'usr_expired_ban',
        blockId: 'blk_ban_test',
        title: '解封用户的帖子',
        content: '应该可见',
        visibility: 'public',
        status: 'published',
        createdAt: nowDate,
        updatedAt: nowDate,
      },
      {
        id: '100000000002',
        authorId: 'usr_active_ban',
        blockId: 'blk_ban_test',
        title: '封禁中用户的帖子',
        content: '应该隐藏',
        visibility: 'public',
        status: 'published',
        createdAt: nowDate,
        updatedAt: nowDate,
      },
    ]);

    await h.dbHandle.db.insert(chatMessages).values([
      {
        id: 'chat_exp_1',
        roomId: DEFAULT_CHAT_ROOM_ID,
        authorId: 'usr_expired_ban',
        content: '解封用户聊天',
        moderationStatus: 'approved',
        isDeleted: false,
        createdAt: nowDate,
      },
      {
        id: 'chat_act_1',
        roomId: DEFAULT_CHAT_ROOM_ID,
        authorId: 'usr_active_ban',
        content: '封禁中用户聊天',
        moderationStatus: 'approved',
        isDeleted: false,
        createdAt: nowDate,
      },
    ]);

    // Posts list & detail show expired-ban author's post and hide active-ban author's post
    const listRes = await h.req('/api/post');
    expect(listRes.status).toBe(200);
    const listEnv = (await listRes.json()) as Envelope<{ items: Array<{ id: string }> }>;
    const ids = listEnv.data!.items.map((p) => p.id);
    expect(ids).toContain('100000000001');
    expect(ids).not.toContain('100000000002');

    // Follow & DM succeed for expired-ban user, 404 for active-ban user
    const followExp = await h.req('/api/follow', {
      cookie: viewerCookie,
      body: { targetId: 'usr_expired_ban' },
    });
    expect(followExp.status).toBe(200);

    const followAct = await h.req('/api/follow', {
      cookie: viewerCookie,
      body: { targetId: 'usr_active_ban' },
    });
    expect(followAct.status).toBe(404);

    const dmExp = await h.req('/api/messages', {
      cookie: viewerCookie,
      body: { toUserId: 'usr_expired_ban', content: '欢迎回来' },
    });
    expect(dmExp.status).toBe(201);

    const dmAct = await h.req('/api/messages', {
      cookie: viewerCookie,
      body: { toUserId: 'usr_active_ban', content: '应该失败' },
    });
    expect(dmAct.status).toBe(404);

    // Chat messages include expired-ban author and exclude active-ban author
    const chatRes = await h.req('/api/chat/messages');
    expect(chatRes.status).toBe(200);
    const chatEnv = (await chatRes.json()) as Envelope<{ items: Array<{ id: string }> }>;
    const chatIds = chatEnv.data!.items.map((m) => m.id);
    expect(chatIds).toContain('chat_exp_1');
    expect(chatIds).not.toContain('chat_act_1');
  });

  it('#9-5: exportDatabaseBackup uses repeatable-read snapshot, deterministic order, and includes isVerified & bannedUntil', async () => {
    await h.initSite();
    const banExpiry = new Date(h.getNowMs() + 7200_000);
    await h.createUserAndLogin({
      id: 'usr_bk_verified',
      username: 'bkverified',
      name: '认证用户',
      isVerified: true,
    });
    await h.createUserAndLogin({
      id: 'usr_bk_banned',
      username: 'bkbanned',
      name: '定时封禁用户',
      isBanned: true,
      bannedUntil: banExpiry,
    });

    const payload = await exportDatabaseBackup(
      h.dbHandle.db,
      { id: 'admin', name: '站长' },
      { pageSize: 1 }
    );

    const exportedUsers = payload.tables.users as Array<{
      id: string;
      isVerified?: boolean;
      bannedUntil?: Date | string | null;
    }>;
    // Deterministic ascending order by id
    const userIds = exportedUsers.map((u) => u.id);
    expect(userIds).toEqual([...userIds].sort());

    const verifiedRow = exportedUsers.find((u) => u.id === 'usr_bk_verified');
    expect(verifiedRow?.isVerified).toBe(true);
    expect(verifiedRow?.bannedUntil).toBeNull();

    const bannedRow = exportedUsers.find((u) => u.id === 'usr_bk_banned');
    expect(bannedRow?.bannedUntil).toBeTruthy();
  });

  it('#9-6: Aliyun moderation results appear in reasonSummary and IMS fallback attributes modProvider/stage to aliyun', async () => {
    // Part A: runModerationPipeline includes Aliyun text result in reasonSummary
    const aliyunTextFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          Code: 200,
          RequestId: 'req-ali-1',
          Data: {
            labels: 'ad_compliance',
            reason: JSON.stringify({ riskLevel: 'medium', riskTips: '广告引流', riskWords: ['推广'] }),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const modRes = await runModerationPipeline({
      targetType: 'post',
      title: '标题',
      content: '普通推广文案测试',
      mode: 'normal',
      aliyun: {
        accessKeyId: 'ak_test',
        accessKeySecret: 'sk_test',
        fetchFn: aliyunTextFetch,
      },
    });
    expect(modRes.decision).toBe('review');
    expect(modRes.internalDetail.reasonSummary).toContain('阿里云文本[review]:ad_compliance');

    // Part B: upload /complete attributes modProvider='aliyun-green' and stage='aliyun_image' when Tencent IMS fails and Aliyun succeeds
    const fallbackFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('ims.tencentcloudapi.com')) {
        return new Response('Internal Error', { status: 500 });
      }
      if (url.includes('green-cip')) {
        return new Response(
          JSON.stringify({
            Code: 200,
            RequestId: 'req-ali-img-1',
            Data: { RiskLevel: 'none', Result: [{ Label: 'nonLabel' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200 });
    };

    const h2 = await createHarness({
      fetchFn: fallbackFetch,
      envExtra: {
        TENCENT_SECRET_ID: 'tc_id',
        TENCENT_SECRET_KEY: 'tc_key',
        GREEN_ACCESS_KEY_ID: 'ali_id',
        GREEN_ACCESS_KEY_SECRET: 'ali_key',
      },
    });
    try {
      const adminCookie = await h2.initSite();
      const sha256 = createHash('sha256').update(TINY_PNG).digest('hex');

      const presignRes = await h2.req('/api/upload/presign', {
        cookie: adminCookie,
        body: {
          sha256,
          mimeType: 'image/png',
          sizeBytes: TINY_PNG.byteLength,
          visibility: 'public',
        },
      });
      expect(presignRes.status).toBe(200);
      const presignEnv = (await presignRes.json()) as Envelope<{ mediaId: string; r2Key: string }>;
      h2.storage.putTestObject(presignEnv.data!.r2Key, TINY_PNG, 'image/png');

      const completeRes = await h2.req('/api/upload/complete', {
        cookie: adminCookie,
        body: { mediaId: presignEnv.data!.mediaId },
      });
      expect(completeRes.status).toBe(200);

      const [asset] = await h2.dbHandle.db
        .select({ modProvider: mediaAssets.modProvider, status: mediaAssets.status })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, presignEnv.data!.mediaId))
        .limit(1);
      expect(asset!.status).toBe('approved');
      expect(asset!.modProvider).toBe('aliyun-green');

      const [logRow] = await h2.dbHandle.db
        .select({ stage: moderationLogs.stage })
        .from(moderationLogs)
        .where(eq(moderationLogs.targetId, presignEnv.data!.mediaId))
        .limit(1);
      expect(logRow!.stage).toBe('aliyun_image');
    } finally {
      await h2.dbHandle.close();
    }
  });

  it('#9-7: POST /api/follow deduplicates follow notifications across follow/unfollow toggles', async () => {
    const followerCookie = await h.initSite();
    await h.createUserAndLogin({
      id: 'usr_follow_target',
      username: 'followtarget',
      name: '被关注者',
    });

    const f1 = await h.req('/api/follow', {
      cookie: followerCookie,
      body: { targetId: 'usr_follow_target' },
    });
    expect(f1.status).toBe(200);

    const u1 = await h.req('/api/follow?targetId=usr_follow_target', {
      method: 'DELETE',
      cookie: followerCookie,
    });
    expect(u1.status).toBe(200);

    const f2 = await h.req('/api/follow', {
      cookie: followerCookie,
      body: { targetId: 'usr_follow_target' },
    });
    expect(f2.status).toBe(200);

    const notifRows = await h.dbHandle.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.userId, 'usr_follow_target'), eq(notifications.type, 'follow')));
    expect(notifRows).toHaveLength(1);
  });
});
