import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { blocks, posts, sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS, PERM } from '@shared/permissions';
import { GXSC_INSTALLED } from '@shared/plugins';

const ORIGIN = 'https://wall.school.test';
const TOKEN = 'b'.repeat(48);

let handle: PgliteDbHandle;
let app: ReturnType<typeof createApp>;
let ownerCookie = '';
let plainAdminCookie = '';
let blockAdminCookie = '';
let adminId = '';

async function req(path: string, opts: { method?: string; cookie?: string; body?: unknown } = {}) {
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  const response = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
      'EO-Connecting-IP': '203.0.113.77',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

async function addUser(id: string, permissions: bigint, role: 'user' | 'admin' | 'super_admin') {
  await handle.db.insert(users).values({
    id,
    username: id.replace(/[^a-z0-9_]/g, '_').slice(0, 32),
    name: id,
    passwordHash: 'unused',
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
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(),
  });
  return `cardien_session=${token}`;
}

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  app = createApp({
    db: handle.db,
    storage: new MemoryStorageService(),
    kv: new MemoryKvStore(),
    env: { NODE_ENV: 'production', SETUP_TOKEN: TOKEN, SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 1000 },
  });

  const init = await app.request(`${ORIGIN}/api/setup/initialize`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
      'EO-Connecting-IP': '203.0.113.10',
      'Content-Type': 'application/json',
      'x-setup-token': TOKEN,
    },
    body: JSON.stringify({ preset: 'legacy', adminUsername: 'owner', adminPassword: 'OwnerPwd123!' }),
  });
  expect(init.status).toBe(200);

  // 站长账号即使显式持有全部权限位，也必须能管理板块与站点配置
  ownerCookie = await addUser('owner-2', ALL_PERMISSIONS, 'super_admin');
  // 默认普通管理员（ADMIN_PERMISSIONS 不含 MANAGE_BLOCK / MANAGE_CONFIG）
  adminId = 'plain-admin';
  plainAdminCookie = await addUser(adminId, ADMIN_PERMISSIONS, 'admin');
  // 获授 MANAGE_BLOCK 的普通管理员（即使同时持有 MANAGE_CONFIG 位，站点配置仍仅限站长）
  blockAdminCookie = await addUser('block-admin', ALL_PERMISSIONS, 'admin');
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe('站点不再预置板块', () => {
  it('初始化后板块列表为空', async () => {
    const list = await req('/api/block/list');
    expect(list.status).toBe(200);
    expect(list.body.data.blocks).toEqual([]);
  });

  it('无板块时发帖被拒绝', async () => {
    const cookie = await addUser('no-block-user', DEFAULT_USER_PERMISSIONS, 'user');
    const created = await req('/api/post', {
      cookie,
      body: { title: '无板块发帖', content: '不应成功' },
    });
    expect(created.status).toBe(400);
    expect(created.body.error.code).toBe('INVALID_BLOCK');
  });
});

describe('板块管理按 MANAGE_BLOCK 授权，站点配置仅限站长', () => {
  it('未获授 MANAGE_BLOCK 的普通管理员无法新建板块', async () => {
    const res = await req('/api/admin/blocks', {
      cookie: plainAdminCookie,
      body: { slug: 'hijack', name: '越权板块' },
    });
    expect(res.status).toBe(403);
  });

  it('获授 MANAGE_BLOCK 的普通管理员可新建、编辑、删除板块', async () => {
    const created = await req('/api/admin/blocks', {
      cookie: blockAdminCookie,
      body: { slug: 'admin-club', name: '社团活动', description: '', sortOrder: 20 },
    });
    expect(created.status).toBe(200);
    const blockId = created.body.data.id;

    const updated = await req('/api/admin/blocks', {
      method: 'PATCH',
      cookie: blockAdminCookie,
      body: { id: blockId, name: '校园社团', sortOrder: 15 },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.name).toBe('校园社团');

    const deleted = await req('/api/admin/blocks', {
      method: 'DELETE',
      cookie: blockAdminCookie,
      body: { id: blockId },
    });
    expect(deleted.status).toBe(200);
  });

  it('普通管理员即使持有 MANAGE_CONFIG 权限位也无法修改站点配置', async () => {
    const res = await req('/api/admin/config', {
      method: 'PUT',
      cookie: blockAdminCookie,
      body: { siteName: 'hijacked' },
    });
    expect(res.status).toBe(403);
  });

  it('普通管理员仍可进行用户管理与内容审核', async () => {
    expect((await req('/api/admin/users', { cookie: plainAdminCookie })).status).toBe(200);
    expect((await req('/api/admin/review-queue', { cookie: plainAdminCookie })).status).toBe(200);
    expect((await req('/api/admin/forbidden-words', { cookie: plainAdminCookie })).status).toBe(200);
  });

  it('ADMIN_PERMISSIONS 预设不含板块管理与站点配置', () => {
    expect(ADMIN_PERMISSIONS & PERM.MANAGE_BLOCK).toBe(0n);
    expect(ADMIN_PERMISSIONS & PERM.MANAGE_CONFIG).toBe(0n);
    expect(ADMIN_PERMISSIONS & PERM.MANAGE_USER).toBe(PERM.MANAGE_USER);
    expect(ADMIN_PERMISSIONS & PERM.MODERATE_POST).toBe(PERM.MODERATE_POST);
  });

  it('站长可新建、编辑、删除板块', async () => {
    const created = await req('/api/admin/blocks', {
      cookie: ownerCookie,
      body: { slug: 'campus', name: '校园日常', description: '', sortOrder: 10 },
    });
    expect(created.status).toBe(200);
    const blockId = created.body.data.id;

    const updated = await req('/api/admin/blocks', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: blockId, name: '校园生活', sortOrder: 5 },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.name).toBe('校园生活');

    const list = await req('/api/block/list');
    expect(list.body.data.blocks.map((b: any) => b.slug)).toEqual(['campus']);

    const deleted = await req('/api/admin/blocks', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { id: blockId },
    });
    expect(deleted.status).toBe(200);

    const after = await req('/api/block/list');
    expect(after.body.data.blocks).toEqual([]);
  });

  it('板块下仍有内容时拒绝删除', async () => {
    const created = await req('/api/admin/blocks', {
      cookie: ownerCookie,
      body: { slug: 'busy', name: '有内容板块' },
    });
    expect(created.status).toBe(200);
    const blockId = created.body.data.id;

    await handle.db.insert(posts).values({
      id: '910000000001',
      authorId: adminId,
      blockId,
      title: '占位帖',
      content: '内容',
      status: 'published',
      visibility: 'public',
    });

    const deleted = await req('/api/admin/blocks', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { id: blockId },
    });
    expect(deleted.status).toBe(409);
    expect(deleted.body.error.code).toBe('CONFLICT');

    const [stillThere] = await handle.db.select().from(blocks).where(eq(blocks.id, blockId));
    expect(stillThere).toBeTruthy();
  });
});

describe('文案由站长配置', () => {
  it('站长可改聊天室名称、举报理由与反馈分类文案，并在前台生效', async () => {
    const saved = await req('/api/admin/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        chatRoomName: '树洞',
        reportReasonLabels: { spam: '广告引流' },
        feedbackCategoryLabels: { bug: '功能异常' },
      },
    });
    expect(saved.status).toBe(200);

    if (GXSC_INSTALLED) {
      const rooms = await req('/api/chat/rooms');
      expect(rooms.body.data.rooms[0].name).toBe('树洞');
    }

    const cfg = await req('/api/config');
    expect(cfg.body.data.reportReasonLabels.spam).toBe('广告引流');
    // 未覆盖的键回落到默认文案
    expect(cfg.body.data.reportReasonLabels.abuse).toBeTruthy();
    expect(cfg.body.data.feedbackCategoryLabels.bug).toBe('功能异常');
  });
});
