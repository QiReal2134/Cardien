import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { sessions, users } from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import {
  checkForUpdate,
  compareSemver,
  isNewerVersion,
  normalizeRepo,
  parseSemver,
  readCurrentVersion,
} from '@server/services/update-check';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS } from '@shared/permissions';
import { GAME_INSTALLED } from '@shared/plugins';
import type { UpdateComponent } from '@shared/updates';

const ORIGIN = 'https://wall.school.test';
const TOKEN = 'c'.repeat(48);

describe('update-check · 语义化版本比对', () => {
  it('解析 v 前缀与预发布标识', () => {
    expect(parseSemver('v2.3.0')).toEqual({ major: 2, minor: 3, patch: 0, prerelease: '' });
    expect(parseSemver('2.3.0-beta.1')?.prerelease).toBe('beta.1');
    expect(parseSemver('not-a-version')).toBeNull();
    expect(parseSemver('v2.3.0../../evil')).toBeNull();
    expect(parseSemver('2.3.0;id')).toBeNull();
    expect(parseSemver(42)).toBeNull();
  });

  it('compareSemver 按主次补丁与预发布排序', () => {
    expect(compareSemver(parseSemver('2.4.0')!, parseSemver('2.3.9')!)).toBeGreaterThan(0);
    expect(compareSemver(parseSemver('2.3.0')!, parseSemver('2.3.0')!)).toBe(0);
    /* 正式版高于预发布版 */
    expect(compareSemver(parseSemver('2.3.0')!, parseSemver('2.3.0-rc.1')!)).toBeGreaterThan(0);
  });

  it('isNewerVersion 仅在严格更新时为真，无法解析时 Fail-Closed', () => {
    expect(isNewerVersion('2.4.0', '2.3.0')).toBe(true);
    expect(isNewerVersion('2.3.0', '2.3.0')).toBe(false);
    expect(isNewerVersion('2.2.0', '2.3.0')).toBe(false);
    expect(isNewerVersion('bad', '2.3.0')).toBe(false);
  });

  it('normalizeRepo 拒绝非法仓库并回退默认值', () => {
    expect(normalizeRepo('QiReal2134/Cardien')).toBe('QiReal2134/Cardien');
    expect(normalizeRepo('https://evil.example/x')).toBe('QiReal2134/Cardien');
    expect(normalizeRepo('')).toBe('QiReal2134/Cardien');
  });

  it('readCurrentVersion 读到 package.json 的版本号', async () => {
    const version = await readCurrentVersion();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('update-check · checkForUpdate', () => {
  it('发现新版本时返回 hasUpdate 与产物地址', async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/QiReal2134/Cardien/releases/tag/v9.9.9',
          name: 'Cardien v9.9.9',
          published_at: '2026-12-06T10:00:00Z',
          body: 'notes',
          assets: [
            { name: 'cardien-core-web-dist-v9.9.9.tar.gz.sha256' },
            {
              name: 'cardien-core-web-dist-v9.9.9.tar.gz',
              browser_download_url:
                'https://github.com/QiReal2134/Cardien/releases/download/v9.9.9/cardien-core-web-dist-v9.9.9.tar.gz',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as unknown as typeof fetch;

    const result = await checkForUpdate({ fetchFn, currentVersion: '2.3.0', pluginInstalled: false, gameInstalled: false });
    expect(result.reachable).toBe(true);
    expect(result.latestVersion).toBe('9.9.9');
    expect(result.hasUpdate).toBe(true);
    expect(result.assetUrl).toContain('cardien-core-web-dist-v9.9.9.tar.gz');
    expect(result.error).toBeNull();
  });

  it('checks the plugin repository and requires the installed core version plus a checksum', async () => {
    const core = await readCurrentVersion();
    const name = 'cardien-web-dist-v' + core + '-gxsc-v1.2.0.tar.gz';
    const url = 'https://github.com/QiReal2134/GXSC-plugin/releases/download/v1.2.0/' + name;
    const assets = [{ name, browser_download_url: url }];
    const fetchFn: typeof fetch = async input => {
      expect(String(input)).toBe('https://api.github.com/repos/QiReal2134/GXSC-plugin/releases/latest');
      return Response.json({ tag_name: 'v1.2.0', assets });
    };
    const opts = { fetchFn, component: 'gxsc' as const, pluginInstalled: true, gameInstalled: false, currentVersion: '1.0.0' };
    expect((await checkForUpdate(opts)).assetUrl).toBeNull();
    assets.push({ name: name + '.sha256', browser_download_url: url + '.sha256' });
    expect(await checkForUpdate(opts)).toMatchObject({ component: 'gxsc', hasUpdate: true, assetUrl: url });
    expect((await checkForUpdate({ ...opts, pluginInstalled: false })).reachable).toBe(false);
  });

  it.each([
    ['core', 'Cardien', true, 'cardien-web-dist-v9.0.0-gxsc-v1.5.0-game-v1.0.0.tar.gz'],
    ['gxsc', 'GXSC-plugin', true, 'cardien-web-dist-v2.24.0-gxsc-v9.0.0-game-v1.0.0.tar.gz'],
    ['game', 'Game-plugin', true, 'cardien-web-dist-v2.24.0-gxsc-v1.5.0-game-v9.0.0.tar.gz'],
    ['game', 'Game-plugin', false, 'cardien-web-dist-v2.24.0-game-v9.0.0.tar.gz'],
    ['core', 'Cardien', false, 'cardien-web-dist-v9.0.0-game-v1.0.0.tar.gz'],
  ] as const)('只匹配保留 Game 的精确组合 %s / %s / GXSC=%s', async (component, repo, pluginInstalled, name) => {
    const url = `https://github.com/QiReal2134/${repo}/releases/download/v9.0.0/`;
    const names = [name.replace(/-game-v[^/]+\.tar\.gz$/, '.tar.gz')];
    const fetchFn: typeof fetch = async input => {
      expect(String(input)).toBe(`https://api.github.com/repos/QiReal2134/${repo}/releases/latest`);
      return Response.json({
        tag_name: 'v9.0.0',
        assets: names.map(name => ({ name, browser_download_url: url + name })),
      });
    };
    const opts = {
      component, pluginInstalled, gameInstalled: true, fetchFn,
      readVersion: async (id: UpdateComponent) => ({ core: '2.24.0', gxsc: '1.5.0', game: '1.0.0' })[id],
    };
    names.push(names[0] + '.sha256');
    expect(await checkForUpdate(opts)).toMatchObject({ hasUpdate: true, assetUrl: null });
    names.push(name);
    expect((await checkForUpdate(opts)).assetUrl).toBeNull();
    names.push(name + '.sha256');
    expect(await checkForUpdate(opts)).toMatchObject({ component, hasUpdate: true, assetUrl: url + name });
  });

  it('Game 未安装或已安装组件版本缺失时不发起网络请求', async () => {
    const opts = {
      pluginInstalled: false, currentVersion: '2.24.0', readVersion: async () => '',
      fetchFn: async () => { throw new Error('unexpected request'); },
    };
    for (const settings of [{ component: 'game' as const, gameInstalled: false }, { gameInstalled: true }]) {
      expect(await checkForUpdate({ ...opts, ...settings })).toMatchObject({
        reachable: false, assetUrl: null, error: '组件未安装或版本不可读',
      });
    }
  });

  it('同版本时 hasUpdate 为 false', async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ tag_name: 'v2.3.0' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const result = await checkForUpdate({ fetchFn, currentVersion: '2.3.0' });
    expect(result.reachable).toBe(true);
    expect(result.hasUpdate).toBe(false);
  });

  it('网络异常收敛为 reachable=false 且不抛出', async () => {
    const fetchFn = (async () => {
      throw new Error('ENOTFOUND api.github.com');
    }) as unknown as typeof fetch;

    const result = await checkForUpdate({ fetchFn, currentVersion: '2.3.0' });
    expect(result.reachable).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.hasUpdate).toBe(false);
  });

  it('GitHub 返回 403 时提示限流', async () => {
    const fetchFn = (async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch;
    const result = await checkForUpdate({ fetchFn, currentVersion: '2.3.0' });
    expect(result.reachable).toBe(false);
    expect(result.error).toContain('限流');
  });
});

describe('GET /api/admin/update-check · 鉴权', () => {
  let handle: PgliteDbHandle;
  let app: ReturnType<typeof createApp>;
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
    handle = await createPgliteDb({ applySchema: true });
    app = createApp({
      db: handle.db,
      storage: new MemoryStorageService(),
      kv: new MemoryKvStore(),
      env: { NODE_ENV: 'production', SETUP_TOKEN: TOKEN, SITE_ORIGIN: ORIGIN, IP_RATE_LIMIT: 1000 },
      fetchFn: (async () =>
        new Response(JSON.stringify({ tag_name: 'v9.9.9' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });

    const init = await app.request(`${ORIGIN}/api/setup/initialize`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.88',
        'Content-Type': 'application/json',
        'x-setup-token': TOKEN,
      },
      body: JSON.stringify({ adminUsername: 'owner', adminPassword: 'OwnerPwd123!' }),
    });
    expect(init.status).toBe(200);

    ownerCookie = await addUser('owner-2', ALL_PERMISSIONS, 'super_admin');
    adminCookie = await addUser('admin-1', ADMIN_PERMISSIONS, 'admin');
  });

  afterAll(async () => {
    await handle?.close?.();
  });

  async function get(cookie?: string, query = '') {
    const response = await app.request(`${ORIGIN}/api/admin/update-check${query}`, {
      method: 'GET',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': '203.0.113.88',
        ...(cookie ? { Cookie: cookie } : {}),
      },
    });
    return { status: response.status, body: (await response.json()) as any };
  }

  it('未登录返回 401', async () => {
    const res = await get();
    expect(res.status).toBe(401);
  });

  it('普通管理员返回 403（站长专属）', async () => {
    const res = await get(adminCookie);
    expect(res.status).toBe(403);
  });

  it('站长返回版本比对结果', async () => {
    const res = await get(ownerCookie);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.reachable).toBe(true);
    expect(res.body.data.latestVersion).toBe('9.9.9');
    expect(typeof res.body.data.currentVersion).toBe('string');
  });

  it('仅允许站长检查已安装的 Game', async () => {
    expect((await get(adminCookie, '?component=game')).status).toBe(403);
    const res = await get(ownerCookie, '?component=game');
    expect(res.status).toBe(GAME_INSTALLED ? 200 : 400);
    if (GAME_INSTALLED) {
      expect(res.body.data).toMatchObject({
        component: 'game', repo: 'QiReal2134/Game-plugin', currentVersion: await readCurrentVersion('game'),
      });
    }
  });
});
