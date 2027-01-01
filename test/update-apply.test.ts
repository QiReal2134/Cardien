import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import {
  isUpdateDirWritable,
  readUpdateStatus,
  requestUpdate,
  resolveUpdateStateDir,
  UPDATE_REQUEST_FILE,
  UPDATE_STATUS_FILE,
} from '@server/services/update-apply';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS } from '@shared/permissions';
import { GAME_INSTALLED } from '@shared/plugins';

const ORIGIN = 'https://wall.school.test';
const TOKEN = 'd'.repeat(48);

const createdTempDirs: string[] = [];

async function makeStateDir() {
  const dir = await mkdtemp(join(tmpdir(), 'cardien-update-'));
  createdTempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(createdTempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
});

describe('update-apply · 状态目录与触发', () => {
  it('resolveUpdateStateDir 空值回退默认目录', () => {
    expect(resolveUpdateStateDir('')).toBe('/var/lib/cardien/update');
    expect(resolveUpdateStateDir('  ')).toBe('/var/lib/cardien/update');
    expect(resolveUpdateStateDir('/data/upd')).toBe('/data/upd');
  });

  it('无 status.json 时返回 idle', async () => {
    const dir = await makeStateDir();
    const status = await readUpdateStatus(dir);
    expect(status.state).toBe('idle');
    expect(status.stale).toBe(false);
  });

  it('status.json 损坏时回退 idle 而不抛错', async () => {
    const dir = await makeStateDir();
    await writeFile(join(dir, UPDATE_STATUS_FILE), '{ not json', 'utf8');
    const status = await readUpdateStatus(dir);
    expect(status.state).toBe('idle');
  });

  it('写入触发文件并可被读回', async () => {
    const dir = await makeStateDir();
    const result = await requestUpdate({ dir, requestedBy: '站长', targetTag: 'v2.6.0' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const raw = JSON.parse(await readFile(join(dir, UPDATE_REQUEST_FILE), 'utf8')) as {
      id: string;
      requestedBy: string;
      targetTag: string;
    };
    expect(raw.id).toBe(result.request.id);
    expect(raw.requestedBy).toBe('站长');
    expect(raw.targetTag).toBe('v2.6.0');
  });

  it.each(['gxsc', 'game'] as const)('persists %s separately and serializes updates', async component => {
    const dir = await makeStateDir();
    const result = await requestUpdate({ dir, requestedBy: 'owner', component, targetTag: 'v1.2.0' });
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(join(dir, UPDATE_REQUEST_FILE), 'utf8'))).toMatchObject({ component, targetTag: 'v1.2.0' });
    expect(await readUpdateStatus(dir)).toMatchObject({ component, toVersion: '1.2.0', state: 'queued' });
    expect(await requestUpdate({ dir, requestedBy: 'owner', component: 'core' })).toMatchObject({ ok: false, reason: 'in_progress' });
  });

  it('已有 running 任务时拒绝重复触发', async () => {
    const dir = await makeStateDir();
    await writeFile(
      join(dir, UPDATE_STATUS_FILE),
      JSON.stringify({ state: 'running', step: 'deps', updatedAt: new Date().toISOString() }),
      'utf8'
    );
    const result = await requestUpdate({ dir, requestedBy: '站长' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('in_progress');
  });

  it('并发调用 requestUpdate 串行化，仅第一个成功', async () => {
    const dir = await makeStateDir();
    const [r1, r2] = await Promise.all([
      requestUpdate({ dir, requestedBy: '站长1', targetTag: 'v2.6.0' }),
      requestUpdate({ dir, requestedBy: '站长2', targetTag: 'v2.6.0' }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.reason).toBe('in_progress');
    }
  });

  it('running 但长时间无进展（stale）时允许重新触发', async () => {
    const dir = await makeStateDir();
    const old = new Date(Date.now() - 30 * 60_000).toISOString();
    await writeFile(
      join(dir, UPDATE_STATUS_FILE),
      JSON.stringify({ state: 'running', step: 'deps', updatedAt: old }),
      'utf8'
    );
    const status = await readUpdateStatus(dir);
    expect(status.stale).toBe(true);

    const result = await requestUpdate({ dir, requestedBy: '站长' });
    expect(result.ok).toBe(true);
  });

  it('running/queued 缺少或非法 updatedAt 时视为 stale 且可恢复触发', async () => {
    for (const payload of [
      { state: 'running', step: 'deps' },
      { state: 'queued', step: 'init', updatedAt: 'not-a-date' },
    ]) {
      const dir = await makeStateDir();
      await writeFile(join(dir, UPDATE_STATUS_FILE), JSON.stringify(payload), 'utf8');
      const status = await readUpdateStatus(dir);
      expect(status.stale).toBe(true);

      const result = await requestUpdate({ dir, requestedBy: '站长' });
      expect(result.ok).toBe(true);
    }
  });

  it('成功/失败状态原样读出且带日志尾部', async () => {
    const dir = await makeStateDir();
    await writeFile(
      join(dir, UPDATE_STATUS_FILE),
      JSON.stringify({
        state: 'failed',
        step: 'update',
        message: '更新失败（退出码 1）',
        logTail: 'line1\nline2 "quoted"',
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );
    const status = await readUpdateStatus(dir);
    expect(status.state).toBe('failed');
    expect(status.message).toContain('退出码 1');
    expect(status.logTail).toContain('"quoted"');
  });

  it('目录不可写时返回 not_configured', async () => {
    /* 在普通文件下建子目录必然失败（ENOTDIR），跨平台都成立 */
    const base = await makeStateDir();
    const blocker = join(base, 'blocker');
    await writeFile(blocker, 'not a directory', 'utf8');

    const result = await requestUpdate({
      dir: join(blocker, 'update'),
      requestedBy: '站长',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not_configured');
  });

  it('isUpdateDirWritable 对可写目录返回 true 且不残留探针文件', async () => {
    const dir = await makeStateDir();
    expect(await isUpdateDirWritable(dir)).toBe(true);
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(dir);
    expect(files.filter((f) => f.startsWith('.probe-'))).toHaveLength(0);
  });
});

describe('一键更新路由 · 鉴权与触发', () => {
  let handle: PgliteDbHandle;
  let app: ReturnType<typeof createApp>;
  let stateDir = '';
  let ownerCookie = '';
  let adminCookie = '';

  async function addUser(id: string, permissions: bigint, role: 'admin' | 'super_admin') {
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
    stateDir = await makeStateDir();
    handle = await createPgliteDb({ applySchema: true });
    app = createApp({
      db: handle.db,
      storage: new MemoryStorageService(),
      kv: new MemoryKvStore(),
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN: TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 1000,
        UPDATE_STATE_DIR: stateDir,
      },
    });

    const init = await app.request(`${ORIGIN}/api/setup/initialize`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.99',
        'Content-Type': 'application/json',
        'x-setup-token': TOKEN,
      },
      body: JSON.stringify({ adminUsername: 'owner', adminPassword: 'OwnerPwd123!' }),
    });
    expect(init.status).toBe(200);

    ownerCookie = await addUser('owner-3', ALL_PERMISSIONS, 'super_admin');
    adminCookie = await addUser('admin-2', ADMIN_PERMISSIONS, 'admin');
  });

  afterAll(async () => {
    await handle?.close?.();
  });

  async function req(
    path: string,
    opts: { method?: string; cookie?: string; body?: unknown; ip?: string } = {}
  ) {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const response = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': opts.ip ?? '203.0.113.99',
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: response.status, body: (await response.json()) as any };
  }

  it('未登录 401 / 普通管理员 403', async () => {
    expect((await req('/api/admin/update-status')).status).toBe(401);
    expect((await req('/api/admin/update-status', { cookie: adminCookie })).status).toBe(403);
    expect(
      (await req('/api/admin/update-apply', { cookie: adminCookie, body: {} })).status
    ).toBe(403);
  });

  it('站长读取状态：configured=true 且初始 idle', async () => {
    const res = await req('/api/admin/update-status', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    expect(res.body.data.configured).toBe(true);
    expect(res.body.data.status.state).toBe('idle');
  });

  it('rejects arbitrary components before enqueuing', async () => {
    const res = await req('/api/admin/update-apply', { cookie: ownerCookie, ip: '203.0.113.101', body: { component: 'other' } });
    expect(res.status).toBe(400);
  });

  it('仅允许站长提交已安装的 Game，状态和请求都保留组件名', async () => {
    const body = { component: 'game', targetTag: 'v1.2.0' };
    expect((await req('/api/admin/update-apply', { cookie: adminCookie, body })).status).toBe(403);
    const res = await req('/api/admin/update-apply', { cookie: ownerCookie, ip: '203.0.113.102', body });
    expect(res.status).toBe(GAME_INSTALLED ? 202 : 400);
    if (GAME_INSTALLED) {
      expect(res.body.data.request).toMatchObject(body);
      expect(await readUpdateStatus(stateDir)).toMatchObject({ component: 'game', state: 'queued' });
      await writeFile(join(stateDir, UPDATE_STATUS_FILE), JSON.stringify({ state: 'success', component: 'game' }));
    }
  });

  it('站长触发更新返回 202 并写入触发文件', async () => {
    const res = await req('/api/admin/update-apply', {
      cookie: ownerCookie,
      body: { targetTag: 'v9.9.9' },
    });
    expect(res.status).toBe(202);
    expect(res.body.data.triggered).toBe(true);

    const raw = JSON.parse(await readFile(join(stateDir, UPDATE_REQUEST_FILE), 'utf8')) as {
      targetTag: string;
    };
    expect(raw.targetTag).toBe('v9.9.9');
  });

  it('非法目标版本号返回 400', async () => {
    const res = await req('/api/admin/update-apply', {
      cookie: ownerCookie,
      body: { targetTag: 'rm -rf /' },
    });
    expect(res.status).toBe(400);
  });

  it('已有 running 任务时返回 409', async () => {
    await writeFile(
      join(stateDir, UPDATE_STATUS_FILE),
      JSON.stringify({ state: 'running', step: 'deps', updatedAt: new Date().toISOString() }),
      'utf8'
    );
    const res = await req('/api/admin/update-apply', {
      cookie: ownerCookie,
      body: {},
      ip: '203.0.113.100',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UPDATE_IN_PROGRESS');
  });

  it('状态目录不可写时返回 503 UPDATE_UNAVAILABLE', async () => {
    const base = await makeStateDir();
    const blocker = join(base, 'blocker');
    await writeFile(blocker, 'not a directory', 'utf8');

    const brokenApp = createApp({
      db: handle.db,
      storage: new MemoryStorageService(),
      kv: new MemoryKvStore(),
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN: TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 1000,
        UPDATE_STATE_DIR: join(blocker, 'update'),
      },
    });
    const response = await brokenApp.request(`${ORIGIN}/api/admin/update-apply`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.101',
        Cookie: ownerCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    const body = (await response.json()) as any;
    expect(response.status).toBe(503);
    expect(body.error.code).toBe('UPDATE_UNAVAILABLE');
  });
});
