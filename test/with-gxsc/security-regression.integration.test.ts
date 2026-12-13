/* ==========================================================================
   Security Regression Suite · 关键安全边界回归（投票 / 置顶 / 私信 / 后台用户管理）
   断言以「期望的正确行为」为准；若实现尚未修复，对应用例会失败并暴露缺口。
   ========================================================================== */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import {
  blockMembers,
  blocks,
  customTitles,
  directMessages,
  notifications,
  phoneVerificationCodes,
  posts,
  sessions,
  userCustomTitles,
  users,
} from '@server/db/schema';
import { envSchema, validateStartupEnv } from '@server/env';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { hashPassword, randomId, randomToken, sha256Hex } from '@server/services/password';
import { isSafeHttpOrRelativeUrl } from '@shared/schemas/admin';
import {
  ADMIN_PERMISSIONS,
  BLOCK_PERM,
  DEFAULT_USER_PERMISSIONS,
  PERM,
} from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'b'.repeat(48);
const PUBLIC_BLOCK_ID = 'b_public';
const PRIVATE_BLOCK_ID = 'b_private';

let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

async function addUser(
  id: string,
  permissions: bigint,
  role: 'user' | 'admin' | 'super_admin' = 'user',
): Promise<string> {
  await handle.db.insert(users).values({
    id,
    username: id.replace(/[^a-z0-9_]/g, '_').slice(0, 32),
    name: id,
    passwordHash: 'unused-hash',
    permissions,
    role,
    level: 1,
    exp: 0,
  });
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'),
    tokenHash: sha256Hex(token),
    userId: id,
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: new Date(),
  });
  return `cardien_session=${token}`;
}

async function addPost(
  id: string,
  authorId: string,
  extra: Partial<typeof posts.$inferInsert> = {},
): Promise<void> {
  await handle.db.insert(posts).values({
    id,
    authorId,
    blockId: PUBLIC_BLOCK_ID,
    title: `post-${id}`,
    content: `content-${id}`,
    mediaIds: [],
    status: 'published',
    visibility: 'public',
    ...extra,
  });
}

/** 运行时支持对象形式的投票选项（schema 声明为 string[]，此处按实际存储结构写入） */
function makePoll(question: string, labels: string[]): typeof posts.$inferInsert['pollJson'] {
  return {
    question,
    options: labels.map((label) => ({ label, votes: 0, count: 0 })),
  } as unknown as typeof posts.$inferInsert['pollJson'];
}

async function req(
  path: string,
  opts: {
    method?: string;
    cookie?: string;
    body?: unknown;
    ip?: string;
  } = {},
): Promise<{ status: number; body: Envelope<any> }> {
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = {
    'EO-Connecting-IP': opts.ip ?? '203.0.113.77',
  };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (method !== 'GET' && method !== 'HEAD') {
    headers.Origin = ORIGIN;
    headers['Sec-Fetch-Site'] = 'same-origin';
    headers['Content-Type'] = 'application/json';
  }
  const res = await app.request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const body = (await res.json()) as Envelope<any>;
  return { status: res.status, body };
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
      IP_RATE_LIMIT: 5000,
    },
  });

  const init = await app.request(`${ORIGIN}/api/setup/initialize`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
      'EO-Connecting-IP': '198.51.100.1',
      'Content-Type': 'application/json',
      'x-setup-token': SETUP_TOKEN,
    },
    body: JSON.stringify({
      preset: 'legacy',
      adminUsername: 'bootstrap_admin',
      adminPassword: 'AdminPwd123!',
      loginWall: 'none',
    }),
  });
  expect(init.status).toBe(200);

  await handle.db.insert(blocks).values([
    {
      id: PUBLIC_BLOCK_ID,
      slug: 'discussion',
      name: '讨论',
      description: '',
      isAnonymous: false,
      isPrivate: false,
      sortOrder: 1,
    },
    {
      id: PRIVATE_BLOCK_ID,
      slug: 'private',
      name: '内部',
      description: '',
      isAnonymous: false,
      isPrivate: true,
      sortOrder: 2,
    },
  ]);

  /* 关闭登录墙与夜间/严格审核，保证用例只验证目标安全边界 */
  const ownerCookie = await addUser(
    'sec-owner',
    ADMIN_PERMISSIONS | PERM.MANAGE_BLOCK | PERM.MANAGE_CONFIG,
    'super_admin',
  );
  await addUser('vote-author', DEFAULT_USER_PERMISSIONS);
  await addUser('pin-author', DEFAULT_USER_PERMISSIONS);
  const cfg = await req('/api/admin/config', {
    method: 'PUT',
    cookie: ownerCookie,
    body: { moderationMode: 'normal', loginWall: 'none' },
  });
  expect(cfg.status).toBe(200);
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

/* --------------------------------------------------------------------------
   POST /api/vote/cast
   -------------------------------------------------------------------------- */
describe('POST /api/vote/cast · 投票边界', () => {
  it('未登录投票返回 401', async () => {
    const r = await req('/api/vote/cast', { body: { postId: '9001', optionIndex: 0 } });
    expect(r.status).toBe(401);
  });

  it('投票成功累加票数并返回 votedIndex；重复投票 409 且不重复计票', async () => {
    const voter = await addUser('vote-user', DEFAULT_USER_PERMISSIONS);
    await addPost('9001', 'vote-author', {
      pollJson: makePoll('午饭吃什么', ['面', '饭']),
    });

    const first = await req('/api/vote/cast', {
      cookie: voter,
      body: { postId: '9001', optionIndex: 1 },
    });
    expect(first.status).toBe(200);
    expect(first.body.data?.votedIndex).toBe(1);
    expect(first.body.data?.poll?.totalVotes).toBe(1);
    expect(first.body.data?.poll?.options?.[1]?.votes).toBe(1);

    const second = await req('/api/vote/cast', {
      cookie: voter,
      body: { postId: '9001', optionIndex: 0 },
    });
    expect(second.status).toBe(409);
    expect(second.body.error?.code).toBe('ALREADY_VOTED');

    const [row] = await handle.db.select({ pollJson: posts.pollJson }).from(posts).where(eq(posts.id, '9001'));
    const poll = row?.pollJson as unknown as { options: Array<{ votes: number }> };
    expect(poll.options[0]?.votes).toBe(0);
    expect(poll.options[1]?.votes).toBe(1);
  });

  it('刷新后详情与列表都能还原 hasVoted / votedIndex（H16 契约）', async () => {
    const voter = await addUser('vote-user-persist', DEFAULT_USER_PERMISSIONS);
    await addPost('9201', 'vote-author', {
      pollJson: makePoll('晚饭吃什么', ['面', '饭', '粥']),
    });

    const cast = await req('/api/vote/cast', {
      cookie: voter,
      body: { postId: '9201', optionIndex: 2 },
    });
    expect(cast.status).toBe(200);

    /* 详情接口：顶层与 post DTO 都要带上投票态 */
    const detail = await req('/api/post?id=9201', { cookie: voter });
    expect(detail.status).toBe(200);
    expect(detail.body.data?.hasVoted).toBe(true);
    expect(detail.body.data?.votedIndex).toBe(2);
    expect(detail.body.data?.post?.hasVoted).toBe(true);
    expect(detail.body.data?.post?.votedIndex).toBe(2);

    /* 列表接口：投票态必须随列表一起返回，否则前端刷新后结果不显示且反复 409 */
    const list = await req('/api/post?limit=50&offset=0', { cookie: voter });
    expect(list.status).toBe(200);
    const listed = (list.body.data?.items ?? list.body.data ?? []) as Array<{
      id: string;
      hasVoted?: boolean;
      votedIndex?: number | null;
    }>;
    const target = listed.find((it) => it.id === '9201');
    expect(target).toBeTruthy();
    expect(target?.hasVoted).toBe(true);
    expect(target?.votedIndex).toBe(2);

    /* 未投票用户看到的投票态必须是 false / null */
    const stranger = await addUser('vote-user-stranger', DEFAULT_USER_PERMISSIONS);
    const strangerDetail = await req('/api/post?id=9201', { cookie: stranger });
    expect(strangerDetail.body.data?.hasVoted).toBe(false);
    expect(strangerDetail.body.data?.votedIndex).toBeNull();
  });

  it('越界选项返回 400 INVALID_OPTION；无投票帖返回 404', async () => {
    const voter = await addUser('vote-user-2', DEFAULT_USER_PERMISSIONS);
    await addPost('9002', 'vote-author', {
      pollJson: makePoll('Q', ['A']),
    });
    await addPost('9003', 'vote-author');

    const bad = await req('/api/vote/cast', {
      cookie: voter,
      body: { postId: '9002', optionIndex: 5 },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.code).toBe('INVALID_OPTION');

    const noPoll = await req('/api/vote/cast', {
      cookie: voter,
      body: { postId: '9003', optionIndex: 0 },
    });
    expect(noPoll.status).toBe(404);
  });

  it('封禁作者的投票帖不可参与（404）', async () => {
    const voter = await addUser('vote-user-3', DEFAULT_USER_PERMISSIONS);
    await addUser('banned-author', DEFAULT_USER_PERMISSIONS);
    await handle.db.update(users).set({ isBanned: true }).where(eq(users.id, 'banned-author'));
    await addPost('9004', 'banned-author', {
      pollJson: makePoll('Q', ['A']),
    });

    const r = await req('/api/vote/cast', {
      cookie: voter,
      body: { postId: '9004', optionIndex: 0 },
    });
    expect(r.status).toBe(404);
  });

  it('被剥夺 CREATE_VOTE 权限的账号返回 403', async () => {
    const muted = await addUser('vote-no-perm', DEFAULT_USER_PERMISSIONS & ~PERM.CREATE_VOTE);
    await addPost('9005', 'vote-author', {
      pollJson: makePoll('Q', ['A']),
    });
    const r = await req('/api/vote/cast', {
      cookie: muted,
      body: { postId: '9005', optionIndex: 0 },
    });
    expect(r.status).toBe(403);
  });
});

/* --------------------------------------------------------------------------
   POST /api/post/pin
   -------------------------------------------------------------------------- */
describe('POST /api/post/pin · 置顶权限边界', () => {
  it('普通用户无法置顶（统一 404，不泄露帖子存在性）', async () => {
    await addPost('9101', 'pin-author');
    const plain = await addUser('pin-plain', DEFAULT_USER_PERMISSIONS);

    const r = await req('/api/post/pin', { cookie: plain, body: { id: '9101' } });
    expect(r.status).toBe(404);

    const [row] = await handle.db.select({ isPinned: posts.isPinned }).from(posts).where(eq(posts.id, '9101'));
    expect(row?.isPinned).toBe(false);
  });

  it('板块版主（BLOCK_PERM.PIN_POST）可置顶并再次取消', async () => {
    const mod = await addUser('pin-block-mod', DEFAULT_USER_PERMISSIONS);
    await handle.db.insert(blockMembers).values({
      blockId: PUBLIC_BLOCK_ID,
      userId: 'pin-block-mod',
      permissions: BLOCK_PERM.VIEW | BLOCK_PERM.PIN_POST,
    });
    await addPost('9102', 'pin-author');

    const on = await req('/api/post/pin', { cookie: mod, body: { id: '9102' } });
    expect(on.status).toBe(200);
    expect(on.body.data?.pinned).toBe(true);
    const [afterOn] = await handle.db.select({ isPinned: posts.isPinned }).from(posts).where(eq(posts.id, '9102'));
    expect(afterOn?.isPinned).toBe(true);

    const off = await req('/api/post/pin', { cookie: mod, body: { id: '9102' } });
    expect(off.status).toBe(200);
    expect(off.body.data?.pinned).toBe(false);
    const [afterOff] = await handle.db.select({ isPinned: posts.isPinned }).from(posts).where(eq(posts.id, '9102'));
    expect(afterOff?.isPinned).toBe(false);
  });

  it('仅持有板块 VIEW 权限的成员不能置顶', async () => {
    const viewer = await addUser('pin-block-viewer', DEFAULT_USER_PERMISSIONS);
    await handle.db.insert(blockMembers).values({
      blockId: PUBLIC_BLOCK_ID,
      userId: 'pin-block-viewer',
      permissions: BLOCK_PERM.VIEW,
    });
    await addPost('9103', 'pin-author');

    const r = await req('/api/post/pin', { cookie: viewer, body: { id: '9103' } });
    expect(r.status).toBe(404);
  });

  it('私密帖与私有板块帖子不可被置顶', async () => {
    const siteMod = await addUser('pin-site-mod', DEFAULT_USER_PERMISSIONS | PERM.PIN_POST);
    await addPost('9104', 'pin-author', { visibility: 'private' });
    await addPost('9105', 'pin-author', { blockId: PRIVATE_BLOCK_ID });

    const priv = await req('/api/post/pin', { cookie: siteMod, body: { id: '9104' } });
    expect(priv.status).toBe(404);

    const inPrivateBlock = await req('/api/post/pin', { cookie: siteMod, body: { id: '9105' } });
    expect(inPrivateBlock.status).toBe(404);
  });

  it('不存在或非数字 ID 一律 404', async () => {
    const siteMod = await addUser('pin-site-mod-2', DEFAULT_USER_PERMISSIONS | PERM.PIN_POST);
    const missing = await req('/api/post/pin', { cookie: siteMod, body: { id: '999999999' } });
    expect(missing.status).toBe(404);

    const malformed = await req('/api/post/pin', { cookie: siteMod, body: { id: 'c_abc' } });
    expect(malformed.status).toBe(404);
  });
});

/* --------------------------------------------------------------------------
   私信链路
   -------------------------------------------------------------------------- */
describe('私信链路 · 发送 / 会话 / 已读 / 隐私', () => {
  it('发送私信后会话、未读数、通知与已读回写全部打通', async () => {
    const sender = await addUser('dm-sender', DEFAULT_USER_PERMISSIONS);
    const receiver = await addUser('dm-receiver', DEFAULT_USER_PERMISSIONS);

    const sent = await req('/api/messages', {
      cookie: sender,
      body: { toUserId: 'dm-receiver', content: '你好，这是一条测试私信' },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data?.message?.content).toBe('你好，这是一条测试私信');

    const unread = await req('/api/messages/unread', { cookie: receiver });
    expect(unread.status).toBe(200);
    expect(unread.body.data?.unreadMessages).toBe(1);

    const conv = await req('/api/messages/conversations', { cookie: receiver });
    expect(conv.status).toBe(200);
    const item = (conv.body.data?.items as Array<Record<string, unknown>>).find(
      (i) => i.peerId === 'dm-sender',
    );
    expect(item).toBeDefined();
    expect(item?.unreadCount).toBe(1);

    const notifRows = await handle.db
      .select({ id: notifications.id, type: notifications.type })
      .from(notifications)
      .where(and(eq(notifications.userId, 'dm-receiver'), eq(notifications.type, 'dm')));
    expect(notifRows.length).toBe(1);

    const thread = await req('/api/messages/with/dm-sender', { cookie: receiver });
    expect(thread.status).toBe(200);
    expect((thread.body.data?.items as unknown[]).length).toBe(1);

    const [dmRow] = await handle.db
      .select({ isRead: directMessages.isRead })
      .from(directMessages)
      .where(eq(directMessages.recipientId, 'dm-receiver'));
    expect(dmRow?.isRead).toBe(true);

    const unreadAfter = await req('/api/messages/unread', { cookie: receiver });
    expect(unreadAfter.body.data?.unreadMessages).toBe(0);
  });

  it('不能给自己发私信；收件人不存在返回 404；未登录返回 401', async () => {
    const sender = await addUser('dm-self', DEFAULT_USER_PERMISSIONS);

    const self = await req('/api/messages', {
      cookie: sender,
      body: { toUserId: 'dm-self', content: '自言自语' },
    });
    expect(self.status).toBe(400);

    const missing = await req('/api/messages', {
      cookie: sender,
      body: { toUserId: 'dm-nobody', content: '在吗' },
    });
    expect(missing.status).toBe(404);

    const guest = await req('/api/messages', {
      body: { toUserId: 'dm-self', content: '在吗' },
    });
    expect(guest.status).toBe(401);
  });

  it('被禁言（无 CREATE_COMMENT）账号不能发私信', async () => {
    const muted = await addUser('dm-muted', DEFAULT_USER_PERMISSIONS & ~PERM.CREATE_COMMENT);
    await addUser('dm-target', DEFAULT_USER_PERMISSIONS);

    const r = await req('/api/messages', {
      cookie: muted,
      body: { toUserId: 'dm-target', content: '禁言后仍可发送？' },
    });
    expect(r.status).toBe(403);
  });

  it('普通用户读取他人资料不得泄露用户名与角色，封禁用户不可见', async () => {
    const peer = await addUser('dm-privacy-peer', DEFAULT_USER_PERMISSIONS);
    const reader = await addUser('dm-privacy-reader', DEFAULT_USER_PERMISSIONS);

    const r = await req('/api/messages/with/dm-privacy-peer', { cookie: reader });
    expect(r.status).toBe(200);
    const peerDto = r.body.data?.peer as Record<string, unknown>;
    expect(peerDto.username).toBeUndefined();
    expect(peerDto.role).toBeUndefined();
    expect(peerDto.name).toBe('dm-privacy-peer');

    await handle.db.update(users).set({ isBanned: true }).where(eq(users.id, 'dm-privacy-peer'));
    const banned = await req('/api/messages/with/dm-privacy-peer', { cookie: reader });
    expect(banned.status).toBe(404);
    expect(peer).toBeTruthy();
  });

  it('内容经清洗后入库（禁止原样写入未净化文本）', async () => {
    const sender = await addUser('dm-clean-sender', DEFAULT_USER_PERMISSIONS);
    await addUser('dm-clean-receiver', DEFAULT_USER_PERMISSIONS);

    const r = await req('/api/messages', {
      cookie: sender,
      body: { toUserId: 'dm-clean-receiver', content: '  含控制符\u0007的私信  ' },
    });
    expect(r.status).toBe(201);
    const [row] = await handle.db
      .select({ content: directMessages.content })
      .from(directMessages)
      .where(eq(directMessages.recipientId, 'dm-clean-receiver'));
    expect(row?.content).not.toContain('\u0007');
    expect(row?.content.startsWith(' ')).toBe(false);
  });
});

/* --------------------------------------------------------------------------
   PATCH /api/admin/users 越权
   -------------------------------------------------------------------------- */
describe('PATCH /api/admin/users · 越权与封禁踢会话', () => {
  it('普通用户访问后台用户管理一律 403', async () => {
    const plain = await addUser('adm-plain', DEFAULT_USER_PERMISSIONS);
    await addUser('adm-target-1', DEFAULT_USER_PERMISSIONS);

    const r = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: plain,
      body: { id: 'adm-target-1', isBanned: true },
    });
    expect(r.status).toBe(403);
  });

  it('普通管理员不能提权：改角色 / 改权限掩码 / 授予管理称号均 403', async () => {
    const admin = await addUser('adm-plain-admin', ADMIN_PERMISSIONS, 'admin');
    await addUser('adm-target-2', DEFAULT_USER_PERMISSIONS);

    const role = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-target-2', role: 'admin' },
    });
    expect(role.status).toBe(403);

    const perms = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-target-2', permissions: '268435455' },
    });
    expect(perms.status).toBe(403);

    const title = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-target-2', specialTitle: 'Admin' },
    });
    expect(title.status).toBe(403);

    const [target] = await handle.db.select().from(users).where(eq(users.id, 'adm-target-2'));
    expect(target?.role).toBe('user');
    expect(target?.specialTitle).toBeNull();
  });

  it('普通管理员不能修改站长或后台账号', async () => {
    const admin = await addUser('adm-plain-admin-2', ADMIN_PERMISSIONS, 'admin');
    await addUser('adm-owner-2', ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG, 'super_admin');
    await addUser('adm-other-admin', ADMIN_PERMISSIONS, 'admin');

    const owner = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-owner-2', isBanned: true },
    });
    expect(owner.status).toBe(403);

    const otherAdmin = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-other-admin', isBanned: true },
    });
    expect(otherAdmin.status).toBe(403);
  });

  it('站长封禁用户会清空其全部会话，被封禁者立即失效', async () => {
    const owner = await addUser('adm-owner-3', ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG, 'super_admin');
    const victimCookie = await addUser('adm-victim', DEFAULT_USER_PERMISSIONS);

    const ban = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: owner,
      body: { id: 'adm-victim', isBanned: true },
    });
    expect(ban.status).toBe(200);
    expect(ban.body.data?.isBanned).toBe(true);

    const left = await handle.db.select().from(sessions).where(eq(sessions.userId, 'adm-victim'));
    expect(left.length).toBe(0);

    const afterBan = await req('/api/vote/cast', {
      cookie: victimCookie,
      body: { postId: '9001', optionIndex: 0 },
    });
    expect(afterBan.status).toBe(401);
  });

  it('站长不能封禁自己，也不能把自己降级（防自锁）', async () => {
    const owner = await addUser('adm-owner-4', ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG, 'super_admin');

    const selfBan = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: owner,
      body: { id: 'adm-owner-4', isBanned: true },
    });
    expect(selfBan.status).toBe(400);
    expect(selfBan.body.error?.code).toBe('INVALID_OPERATION');

    const selfDemote = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: owner,
      body: { id: 'adm-owner-4', role: 'user' },
    });
    expect(selfDemote.status).toBe(400);
    expect(selfDemote.body.error?.code).toBe('INVALID_OPERATION');

    const [row] = await handle.db.select().from(users).where(eq(users.id, 'adm-owner-4'));
    expect(row?.role).toBe('super_admin');
    expect(row?.isBanned).toBe(false);
  });

  it('普通管理员封禁普通用户后同样踢掉会话', async () => {
    const admin = await addUser('adm-plain-admin-3', ADMIN_PERMISSIONS, 'admin');
    const victimCookie = await addUser('adm-victim-2', DEFAULT_USER_PERMISSIONS);

    const ban = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-victim-2', isBanned: true },
    });
    expect(ban.status).toBe(200);

    const left = await handle.db.select().from(sessions).where(eq(sessions.userId, 'adm-victim-2'));
    expect(left.length).toBe(0);

    const afterBan = await req('/api/messages', {
      cookie: victimCookie,
      body: { toUserId: 'adm-plain-admin-3', content: '封禁后还能发吗' },
    });
    expect(afterBan.status).toBe(401);
  });

  it('普通管理员不能自解禁言、自刷经验/等级或给自己授予/收回称号（仅站长可自助编辑）', async () => {
    const owner = await addUser('adm-owner-5', ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG, 'super_admin');
    const admin = await addUser('adm-self-op', ADMIN_PERMISSIONS, 'admin');

    // 站长先禁言该普通管理员
    const muteRes = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: owner,
      body: { id: 'adm-self-op', isMuted: true },
    });
    expect(muteRes.status).toBe(200);

    // 普通管理员试图自解禁言 / 自刷 EXP / 自升等级 -> 403
    const selfUnmute = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-self-op', isMuted: false },
    });
    expect(selfUnmute.status).toBe(403);

    const selfExp = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: admin,
      body: { id: 'adm-self-op', exp: 9999, level: 6 },
    });
    expect(selfExp.status).toBe(403);

    const createdTitle = await req('/api/admin/titles', {
      cookie: admin,
      body: { name: '自授测试称号', color: '#0052D9' },
    });
    expect(createdTitle.status).toBe(201);
    const titleId = createdTitle.body.data!.id as string;

    const selfGrant = await req('/api/admin/titles/grant', {
      cookie: admin,
      body: { titleId, userIds: ['adm-self-op'] },
    });
    expect(selfGrant.status).toBe(403);

    // 站长仍可编辑自身 EXP/名称
    const ownerSelfEdit = await req('/api/admin/users', {
      method: 'PATCH',
      cookie: owner,
      body: { id: 'adm-owner-5', exp: 1500 },
    });
    expect(ownerSelfEdit.status).toBe(200);
  });

  it('快审队列对非站长（含 manageUsers 权限的普通管理员）隐藏匿名帖真实作者身份', async () => {
    const owner = await addUser('adm-owner-6', ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG, 'super_admin');
    const admin = await addUser('adm-anon-mod', ADMIN_PERMISSIONS, 'admin');
    await addUser('anon-author-1', DEFAULT_USER_PERMISSIONS);

    await addPost('9051', 'anon-author-1', {
      isAnonymous: true,
      status: 'pending',
      title: '匿名待审帖',
    });

    const adminQueue = await req('/api/admin/review-queue?status=pending&limit=50', { cookie: admin });
    expect(adminQueue.status).toBe(200);
    const adminItem = (adminQueue.body.data!.items as Array<Record<string, unknown>>).find((i) => i.id === '9051');
    expect(adminItem).toBeTruthy();
    expect(adminItem?.authorId).toBeNull();
    expect(adminItem?.authorNickname).toBeNull();
    expect(adminItem?.authorUsername).toBeNull();

    const ownerQueue = await req('/api/admin/review-queue?status=pending&limit=50', { cookie: owner });
    expect(ownerQueue.status).toBe(200);
    const ownerItem = (ownerQueue.body.data!.items as Array<Record<string, unknown>>).find((i) => i.id === '9051');
    expect(ownerItem?.authorId).toBe('anon-author-1');
    expect(ownerItem?.authorNickname).toBe('anon-author-1');
    expect(ownerItem?.authorUsername).toBe('anon_author_1');
  });

  it('hide -> approve 循环不会重复发放帖子 EXP', async () => {
    const admin = await addUser('adm-hide-loop', ADMIN_PERMISSIONS, 'admin');
    const authorCookie = await addUser('exp-loop-author', DEFAULT_USER_PERMISSIONS);

    const created = await req('/api/post', {
      cookie: authorCookie,
      body: { title: '循环审核测 EXP', content: '正常内容文本', blockId: PUBLIC_BLOCK_ID },
    });
    expect(created.status).toBe(200);
    const postId = created.body.data!.id as string;

    const [beforeHide] = await handle.db.select().from(users).where(eq(users.id, 'exp-loop-author'));
    const expAfterCreate = Number(beforeHide?.exp ?? 0);
    expect(expAfterCreate).toBeGreaterThan(0);

    const hideRes = await req('/api/admin/post-status', {
      cookie: admin,
      body: { id: postId, action: 'hide', reason: '复审' },
    });
    expect(hideRes.status).toBe(200);

    const approveRes = await req('/api/admin/post-status', {
      cookie: admin,
      body: { id: postId, action: 'approve' },
    });
    expect(approveRes.status).toBe(200);

    const [afterApprove] = await handle.db.select().from(users).where(eq(users.id, 'exp-loop-author'));
    expect(Number(afterApprove?.exp ?? 0)).toBe(expAfterCreate);
  });

  it('站点配置拒绝 posterSlides 与 credits.avatarUrl 中的 javascript: 协议', async () => {
    const owner = await addUser(
      'adm-owner-7',
      ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG | PERM.MANAGE_BLOCK,
      'super_admin',
    );

    const badSlide = await req('/api/admin/config', {
      method: 'PUT',
      cookie: owner,
      body: { posterSlides: [{ url: '/poster.png', link: 'javascript:alert(1)' }] },
    });
    expect(badSlide.status).toBe(400);

    const badCredit = await req('/api/admin/config', {
      method: 'PUT',
      cookie: owner,
      body: { credits: [{ name: '测试', description: '', avatarUrl: 'javascript:alert(1)' }] },
    });
    expect(badCredit.status).toBe(400);
  });

  it('isSafeHttpOrRelativeUrl 拒绝反斜杠相对路径（防 /\\evil.com 协议相对跳转）', () => {
    expect(isSafeHttpOrRelativeUrl('/poster.png')).toBe(true);
    expect(isSafeHttpOrRelativeUrl('https://example.com/a.png')).toBe(true);
    expect(isSafeHttpOrRelativeUrl('//evil.com')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('/\\evil.com')).toBe(false);
    expect(isSafeHttpOrRelativeUrl('/foo\\bar')).toBe(false);
  });

  it('envSchema 校验 GREEN_FAIL_POLICY 并由 validateStartupEnv 校验 GREEN_ENDPOINT', () => {
    const parsedDefault = envSchema.parse({});
    expect(parsedDefault.GREEN_FAIL_POLICY).toBe('review');

    const parsedPass = envSchema.parse({ GREEN_FAIL_POLICY: 'PASS' });
    expect(parsedPass.GREEN_FAIL_POLICY).toBe('pass');

    expect(() => envSchema.parse({ GREEN_FAIL_POLICY: 'block' })).toThrow();

    const prodCheck = validateStartupEnv(
      envSchema.parse({
        NODE_ENV: 'production',
        SETUP_TOKEN: 'a'.repeat(48),
        GREEN_ENDPOINT: 'http://green-cip.cn-shanghai.aliyuncs.com',
      }),
      { initialized: true, hasSuperAdmin: true },
    );
    expect(prodCheck.errors.some((e) => e.includes('GREEN_ENDPOINT'))).toBe(true);
  });

  it('GET /api/bootstrap 的 inviteRequired 跟随站点 requireInviteCode 配置', async () => {
    const owner = await addUser(
      'adm-bootstrap-invite',
      ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG,
      'super_admin',
    );

    const putFalse = await req('/api/admin/config', {
      method: 'PUT',
      cookie: owner,
      body: { requireInviteCode: false },
    });
    expect(putFalse.status).toBe(200);

    const resFalse = await app.request(`${ORIGIN}/api/bootstrap`, {
      headers: { 'EO-Connecting-IP': '203.0.113.81' },
    });
    expect(resFalse.status).toBe(200);
    const bodyFalse = (await resFalse.json()) as { inviteRequired: boolean };
    expect(bodyFalse.inviteRequired).toBe(false);

    const putTrue = await req('/api/admin/config', {
      method: 'PUT',
      cookie: owner,
      body: { requireInviteCode: true },
    });
    expect(putTrue.status).toBe(200);

    const resTrue = await app.request(`${ORIGIN}/api/bootstrap`, {
      headers: { 'EO-Connecting-IP': '203.0.113.82' },
    });
    expect(resTrue.status).toBe(200);
    const bodyTrue = (await resTrue.json()) as { inviteRequired: boolean };
    expect(bodyTrue.inviteRequired).toBe(true);
  });

  it('etag 中间件对 /api/checkin/status、/api/notifications、/api/user/profile 跳过 ETag', async () => {
    const cookie = await addUser('etag-user', DEFAULT_USER_PERMISSIONS);
    for (const path of ['/api/checkin/status', '/api/notifications', '/api/user/profile']) {
      const res = await app.request(`${ORIGIN}${path}`, {
        headers: {
          Cookie: cookie,
          'EO-Connecting-IP': '203.0.113.83',
        },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('etag')).toBeNull();
    }
  });

  it('POST /api/auth/register 在 409 冲突时不消耗短信验证码尝试次数，且过期封禁用户可找回密码', async () => {
    const phone = '13900139001';
    const existingCookie = await addUser('reg_dup_user', DEFAULT_USER_PERMISSIONS);
    expect(existingCookie).toBeTruthy();

    await handle.db
      .update(users)
      .set({
        phone,
        isBanned: true,
        bannedUntil: new Date(Date.now() - 60_000),
      })
      .where(eq(users.id, 'reg_dup_user'));

    const owner = await addUser(
      'adm-reg-invite-toggle',
      ADMIN_PERMISSIONS | PERM.MANAGE_CONFIG,
      'super_admin',
    );
    const cfgRes = await req('/api/admin/config', {
      method: 'PUT',
      cookie: owner,
      body: { requireInviteCode: false },
    });
    expect(cfgRes.status).toBe(200);

    const code = '123456';
    const now = new Date();
    await handle.db.insert(phoneVerificationCodes).values({
      phone,
      codeHash: sha256Hex(`${phone}:${code}`),
      attempts: 0,
      expiresAt: new Date(Date.now() + 300_000),
      consumedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    // 409 handle 冲突不应消耗 attempts
    const dupHandle = await req('/api/auth/register', {
      body: {
        name: '新昵称',
        username: 'reg_dup_user',
        phone: '13900139002',
        smsCode: '000000',
        password: 'Password123!',
      },
      ip: '203.0.113.84',
    });
    expect(dupHandle.status).toBe(409);

    // 409 phone 冲突不应消耗 attempts
    const dupPhone = await req('/api/auth/register', {
      body: {
        name: '新昵称二',
        username: 'fresh_handle_99',
        phone,
        smsCode: '000000',
        password: 'Password123!',
      },
      ip: '203.0.113.85',
    });
    expect(dupPhone.status).toBe(409);

    const [codeRow] = await handle.db
      .select()
      .from(phoneVerificationCodes)
      .where(eq(phoneVerificationCodes.phone, phone));
    expect(codeRow?.attempts).toBe(0);

    // 过期封禁用户可通过 /api/auth/reset-password 重置密码
    const resetRes = await req('/api/auth/reset-password', {
      body: {
        phone,
        code,
        newPassword: 'NewPassword123!',
      },
      ip: '203.0.113.86',
    });
    expect(resetRes.status).toBe(200);
  });

  it('POST /api/auth/login 返回 customTitles 且 POST /api/auth/profile 保留今日签到运势', async () => {
    const uid = 'login_title_user';
    const pwdHash = await hashPassword('LoginPass123!');
    await handle.db.insert(users).values({
      id: uid,
      username: uid,
      name: '称号用户',
      passwordHash: pwdHash,
      permissions: DEFAULT_USER_PERMISSIONS,
      role: 'user',
      level: 1,
      exp: 0,
    });
    await handle.db.insert(customTitles).values({
      id: 'ct_login_test',
      name: '测试称号',
      color: '#ff6b6b',
      createdBy: uid,
    });
    await handle.db.insert(userCustomTitles).values({
      userId: uid,
      titleId: 'ct_login_test',
      grantedBy: uid,
    });

    const loginRes = await app.request(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.87',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ account: uid, password: 'LoginPass123!' }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';')[0]!;
    const loginBody = (await loginRes.json()) as Envelope<{
      user: { customTitles: Array<{ id: string; name: string }> };
    }>;
    expect(loginBody.data?.user.customTitles).toEqual([
      { id: 'ct_login_test', name: '测试称号', color: '#ff6b6b' },
    ]);

    const checkinRes = await req('/api/checkin', {
      method: 'POST',
      cookie,
      body: {},
      ip: '203.0.113.87',
    });
    expect(checkinRes.status).toBe(200);

    const profileRes = await req('/api/auth/profile', {
      method: 'POST',
      cookie,
      body: { name: '称号用户改名' },
      ip: '203.0.113.87',
    });
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.data?.user?.todayLuck).not.toBeNull();
    expect(profileRes.body.data?.user?.lastCheckinAt).not.toBeNull();
  });
});
